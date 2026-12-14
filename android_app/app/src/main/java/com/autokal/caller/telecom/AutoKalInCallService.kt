package com.autokal.caller.telecom

import android.content.Intent
import android.os.Build
import android.telecom.Call
import android.telecom.CallAudioState
import android.telecom.InCallService
import android.telecom.VideoProfile
import com.autokal.caller.data.SessionStore
import com.autokal.caller.data.SupabaseClient
import com.autokal.caller.ui.InCallActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.time.Instant

/**
 * Full Android InCallService giving AutoKal guaranteed Outbound Call, Incoming Call-Back Detection,
 * Remote Answer/Decline, End Call, Mute, Speaker, DTMF, and live state sync on Android 8–16+.
 */
class AutoKalInCallService : InCallService() {

    private lateinit var store: SessionStore
    private lateinit var supabase: SupabaseClient

    private var activeCall: Call? = null
    private var answeredAtIso: String? = null
    private var answeredAtMs: Long? = null
    private var pendingSpeakerOnAnswer: Boolean = false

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
        pendingSpeakerOnAnswer = false
        call.registerCallback(callCallback)

        val currentStateInt = getCallStateCompat(call)
        val rawNumber = runCatching { call.details?.handle?.schemeSpecificPart.orEmpty() }.getOrDefault("")
        val normalizedNumber = SimManager.normalizePhoneBD(rawNumber)
        val isInbound = isIncomingCallCompat(call, currentStateInt)

        val cur = CallStateHolder.call.value
        val curDigits = cur.phoneNumber.filter { it.isDigit() }
        val numDigits = normalizedNumber.filter { it.isDigit() }
        val matchedOutbound = !isInbound && curDigits.isNotBlank() && numDigits.isNotBlank() &&
            (numDigits.endsWith(curDigits.takeLast(8)) || curDigits.endsWith(numDigits.takeLast(8)))

        if (isInbound) {
            val displayName = runCatching { call.details?.callerDisplayName.orEmpty() }.getOrDefault("")
            CallStateHolder.setPendingOutboundContext(
                callLogId = null,
                leadId = null,
                leadName = displayName.ifBlank { normalizedNumber.ifBlank { "Incoming Call" } },
                leadMeta = "Incoming Call…",
                phoneNumber = normalizedNumber.ifBlank { rawNumber },
                simSlot = store.selectedSimSlot,
                direction = "inbound",
                isCallbackMatch = false,
            )
            CallStateHolder.logEvent("Incoming call from ${normalizedNumber.ifBlank { rawNumber }}")

            if (store.isLoggedIn) {
                appScope.launch {
                    val matchedLead = supabase.lookupLeadByPhone(normalizedNumber)
                    val resolvedName = matchedLead?.name ?: displayName.ifBlank { normalizedNumber }
                    val resolvedMeta = if (matchedLead != null) {
                        val extra = if (matchedLead.attempts > 0) "Call Back • ${matchedLead.callStatus}" else matchedLead.callStatus
                        listOf(matchedLead.meta, extra).filter { it.isNotBlank() }.joinToString(" • ")
                    } else {
                        "Incoming SIM Call"
                    }
                    CallStateHolder.attachCallContext(
                        leadId = matchedLead?.id,
                        leadName = resolvedName,
                        leadMeta = resolvedMeta,
                        isCallbackMatch = matchedLead != null,
                    )
                    val latestState = mapTelecomState(getCallStateCompat(call))
                    val logId = supabase.createLocalCallLog(
                        phoneNumber = normalizedNumber.ifBlank { rawNumber },
                        leadName = resolvedName,
                        simSlot = store.selectedSimSlot,
                        state = latestState,
                        leadId = matchedLead?.id,
                        direction = "inbound",
                    )
                    if (logId != null) {
                        CallStateHolder.attachCallContext(callLogId = logId)
                    }
                }
            }
        } else if (!matchedOutbound) {
            val displayName = runCatching { call.details?.callerDisplayName.orEmpty() }.getOrDefault("")
            CallStateHolder.setPendingOutboundContext(
                callLogId = null,
                leadId = null,
                leadName = displayName.ifBlank { normalizedNumber },
                leadMeta = "SIM Call",
                phoneNumber = normalizedNumber.ifBlank { rawNumber },
                simSlot = store.selectedSimSlot,
                direction = "outbound",
            )
            if (store.isLoggedIn) {
                appScope.launch {
                    val logId = supabase.createLocalCallLog(
                        phoneNumber = normalizedNumber.ifBlank { rawNumber },
                        leadName = displayName,
                        simSlot = store.selectedSimSlot,
                        state = mapTelecomState(currentStateInt),
                        direction = "outbound",
                    )
                    if (logId != null) {
                        CallStateHolder.attachCallContext(callLogId = logId)
                    }
                }
            }
        }

        handleState(call, currentStateInt)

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
        pendingSpeakerOnAnswer = false
        val stateSnapshot = CallStateHolder.call.value
        val endIso = Instant.now().toString()
        val dur = answeredAtMs?.let { ((System.currentTimeMillis() - it) / 1000L).toInt().coerceAtLeast(0) } ?: 0
        CallStateHolder.updateCallState("disconnected")
        CallStateHolder.logEvent("Call ended (${dur}s)")

        val logId = stateSnapshot.callLogId
        val devId = store.deviceId
        if (store.isLoggedIn) {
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
            if (pendingSpeakerOnAnswer) {
                pendingSpeakerOnAnswer = false
                setSpeakerEnabled(true)
            }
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

    private fun isIncomingCallCompat(call: Call, state: Int): Boolean {
        if (state == Call.STATE_RINGING) return true
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runCatching { call.details.callDirection == Call.Details.DIRECTION_INCOMING }.getOrDefault(false)
        } else {
            false
        }
    }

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

        fun answerIncomingCall(enableSpeaker: Boolean = false): Boolean {
            val svc = instance ?: return false
            val call = svc.activeCall ?: return false
            return runCatching {
                svc.pendingSpeakerOnAnswer = enableSpeaker
                call.answer(VideoProfile.STATE_AUDIO_ONLY)
                true
            }.getOrDefault(false)
        }

        fun rejectIncomingCall(): Boolean {
            val call = instance?.activeCall ?: return false
            return runCatching {
                call.reject(false, null)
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
