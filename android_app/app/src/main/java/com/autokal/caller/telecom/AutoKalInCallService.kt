package com.autokal.caller.telecom

import android.content.Intent
import android.os.Build
import android.telecom.Call
import android.telecom.CallAudioState
import android.telecom.InCallService
import com.autokal.caller.data.SessionStore
import com.autokal.caller.data.SupabaseClient
import com.autokal.caller.ui.InCallActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.time.Instant

/**
 * Full Android InCallService giving AutoKal guaranteed Call, End Call, Mute, Speaker,
 * DTMF, and real-time call state sync across Android 8 (API 26) through Android 16+.
 */
class AutoKalInCallService : InCallService() {

    private lateinit var store: SessionStore
    private lateinit var supabase: SupabaseClient

    private var activeCall: Call? = null
    private var answeredAtIso: String? = null
    private var answeredAtMs: Long? = null

    private val callCallback = object : Call.Callback() {
        override fun onStateChanged(call: Call, state: Int) {
            handleState(call, state)
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        store = SessionStore(applicationContext)
        supabase = SupabaseClient(store)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        runCatching { activeCall?.unregisterCallback(callCallback) }
        activeCall = null
        super.onDestroy()
    }

    override fun onCallAdded(call: Call) {
        super.onCallAdded(call)
        runCatching { activeCall?.unregisterCallback(callCallback) }
        activeCall = call
        answeredAtIso = null
        answeredAtMs = null
        call.registerCallback(callCallback)

        val currentStateInt = getCallStateCompat(call)
        val number = runCatching { call.details?.handle?.schemeSpecificPart.orEmpty() }.getOrDefault("")
        val cur = CallStateHolder.call.value
        val curDigits = cur.phoneNumber.filter { it.isDigit() }
        val numDigits = number.filter { it.isDigit() }
        val matched = curDigits.isNotBlank() && numDigits.isNotBlank() &&
            (numDigits.endsWith(curDigits.takeLast(8)) || curDigits.endsWith(numDigits.takeLast(8)))

        if (!matched) {
            val displayName = runCatching { call.details?.callerDisplayName.orEmpty() }.getOrDefault("")
            CallStateHolder.setPendingOutboundContext(
                callLogId = null,
                leadId = null,
                leadName = displayName.ifBlank { number },
                leadMeta = "SIM Call",
                phoneNumber = number,
                simSlot = store.selectedSimSlot,
            )
            if (store.isLoggedIn) {
                appScope.launch {
                    val logId = supabase.createLocalCallLog(
                        phoneNumber = number,
                        leadName = displayName,
                        simSlot = store.selectedSimSlot,
                        state = mapTelecomState(currentStateInt),
                    )
                    if (logId != null) {
                        val latest = CallStateHolder.call.value
                        CallStateHolder.setPendingOutboundContext(
                            callLogId = logId,
                            leadId = latest.leadId,
                            leadName = latest.leadName,
                            leadMeta = latest.leadMeta,
                            phoneNumber = latest.phoneNumber,
                            simSlot = latest.simSlot,
                        )
                    }
                }
            }
        }

        handleState(call, currentStateInt)

        // Open native AutoKal In-Call UI
        runCatching {
            val intent = Intent(this, InCallActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            startActivity(intent)
        }
    }

    override fun onCallRemoved(call: Call) {
        super.onCallRemoved(call)
        runCatching { call.unregisterCallback(callCallback) }
        if (activeCall === call) {
            activeCall = null
        }
        val stateSnapshot = CallStateHolder.call.value
        val endIso = Instant.now().toString()
        val dur = answeredAtMs?.let { ((System.currentTimeMillis() - it) / 1000L).toInt().coerceAtLeast(0) } ?: 0
        CallStateHolder.updateCallState("disconnected")
        CallStateHolder.logEvent("Call ended (${dur}s)")

        val logId = stateSnapshot.callLogId
        val devId = store.deviceId
        if (store.isLoggedIn) {
            // Use process-level appScope so sync finishes even if InCallService unbinds immediately
            appScope.launch {
                if (logId != null) {
                    supabase.updateCallLogState(
                        logId = logId,
                        state = "disconnected",
                        answeredAtIso = answeredAtIso,
                        endedAtIso = endIso,
                        durationSeconds = dur,
                    )
                } else if (!devId.isNullOrBlank()) {
                    supabase.closeStaleOpenCallLogs(devId)
                }
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onCallAudioStateChanged(audioState: CallAudioState?) {
        @Suppress("DEPRECATION")
        super.onCallAudioStateChanged(audioState)
        if (audioState != null) {
            CallStateHolder.setAudioFlags(
                muted = audioState.isMuted,
                speaker = audioState.route == CallAudioState.ROUTE_SPEAKER,
            )
        }
    }

    private fun handleState(call: Call, state: Int) {
        val mapped = mapTelecomState(state)
        val number = runCatching { call.details?.handle?.schemeSpecificPart.orEmpty() }.getOrDefault("")
        if (mapped == "active" && answeredAtMs == null) {
            answeredAtMs = System.currentTimeMillis()
            answeredAtIso = Instant.now().toString()
        }
        CallStateHolder.updateCallState(mapped, numberFallback = number)
        CallStateHolder.logEvent("Call state → ${mapped.uppercase()}")

        val logId = CallStateHolder.call.value.callLogId
        val devId = store.deviceId
        if (store.isLoggedIn) {
            val endedIso = if (mapped == "disconnected") Instant.now().toString() else null
            val dur = if (mapped == "disconnected" && answeredAtMs != null) {
                ((System.currentTimeMillis() - answeredAtMs!!) / 1000L).toInt().coerceAtLeast(0)
            } else null
            appScope.launch {
                if (logId != null) {
                    supabase.updateCallLogState(
                        logId = logId,
                        state = mapped,
                        answeredAtIso = answeredAtIso,
                        endedAtIso = endedIso,
                        durationSeconds = dur,
                    )
                } else if (mapped == "disconnected" && !devId.isNullOrBlank()) {
                    supabase.closeStaleOpenCallLogs(devId)
                }
            }
        }
    }

    /**
     * API-safe Call state getter: Call.Details.getState() was introduced in API 31 (Android 12).
     * On Android 8–11 (API 26–30), Call.getState() must be used to avoid NoSuchMethodError.
     */
    private fun getCallStateCompat(call: Call): Int {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            call.details.state
        } else {
            @Suppress("DEPRECATION")
            call.state
        }
    }

    private fun mapTelecomState(state: Int): String = when (state) {
        Call.STATE_NEW, Call.STATE_CONNECTING, Call.STATE_DIALING -> "dialing"
        Call.STATE_RINGING -> "ringing"
        Call.STATE_ACTIVE, Call.STATE_HOLDING -> "active"
        Call.STATE_DISCONNECTING, Call.STATE_DISCONNECTED -> "disconnected"
        else -> "dialing"
    }

    companion object {
        private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        @Volatile
        private var instance: AutoKalInCallService? = null

        fun hasActiveCall(): Boolean = instance?.activeCall != null

        fun endCurrentCall(): Boolean {
            val call = instance?.activeCall ?: return false
            return runCatching {
                call.disconnect()
                true
            }.getOrDefault(false)
        }

        fun answerIncomingCall(): Boolean {
            val call = instance?.activeCall ?: return false
            return runCatching {
                call.answer(0)
                true
            }.getOrDefault(false)
        }

        fun setCallMuted(muted: Boolean): Boolean {
            val svc = instance ?: return false
            return runCatching {
                svc.setMuted(muted)
                CallStateHolder.setAudioFlags(muted = muted)
                true
            }.getOrDefault(false)
        }

        fun setSpeakerEnabled(enabled: Boolean): Boolean {
            val svc = instance ?: return false
            return runCatching {
                @Suppress("DEPRECATION")
                svc.setAudioRoute(
                    if (enabled) CallAudioState.ROUTE_SPEAKER else CallAudioState.ROUTE_EARPIECE
                )
                CallStateHolder.setAudioFlags(speaker = enabled)
                true
            }.getOrDefault(false)
        }

        fun playDtmf(digit: Char) {
            val call = instance?.activeCall ?: return
            runCatching {
                call.playDtmfTone(digit)
                call.stopDtmfTone()
            }
        }
    }
}
