package com.autokal.caller.telecom

import android.content.Intent
import android.os.Build
import android.os.OutcomeReceiver
import android.telecom.Call
import android.telecom.CallAudioState
import android.telecom.CallEndpoint
import android.telecom.CallEndpointException
import android.telecom.InCallService
import android.telecom.VideoProfile
import com.autokal.caller.data.SessionStore
import com.autokal.caller.data.SupabaseClient
import com.autokal.caller.ui.InCallActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant

/**
 * Full Android InCallService giving AutoKal guaranteed Outbound Call, Incoming Call-Back Detection,
 * Remote Answer/Decline, End Call, Mute, Speaker, Smart Bluetooth/PC Audio Routing, DTMF, and live
 * state sync on Android 8–16+.
 */
class AutoKalInCallService : InCallService() {

    private lateinit var store: SessionStore
    private lateinit var supabase: SupabaseClient

    private var activeCall: Call? = null
    private var answeredAtIso: String? = null
    private var answeredAtMs: Long? = null
    private var pendingSpeakerOnAnswer: Boolean = false
    private var userOverrodeAudioRoute: Boolean = false
    private var autoBtAttempts: Int = 0
    private var lastAutoBtAttemptMs: Long = 0L
    private var latestAudioState: CallAudioState? = null
    private var latestEndpoint: Any? = null
    private var availableEndpoints: List<Any> = emptyList()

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
        userOverrodeAudioRoute = false
        autoBtAttempts = 0
        lastAutoBtAttemptMs = 0L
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
        maybeAutoRouteToBluetooth(reason = "call_added")

        // Retry once shortly after dial starts in case Bluetooth HFP / Phone Link endpoint attaches slightly later
        appScope.launch(Dispatchers.Main) {
            delay(450)
            if (activeCall === call) {
                maybeAutoRouteToBluetooth(reason = "post_dial_check")
            }
        }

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
        userOverrodeAudioRoute = false
        autoBtAttempts = 0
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
            latestAudioState = audioState
            val btSupported = (audioState.supportedRouteMask and CallAudioState.ROUTE_BLUETOOTH) != 0
            val btActive = audioState.route == CallAudioState.ROUTE_BLUETOOTH
            val btName = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                runCatching {
                    @Suppress("DEPRECATION")
                    audioState.activeBluetoothDevice?.name
                        ?: audioState.supportedBluetoothDevices?.firstOrNull()?.name
                }.getOrNull()
            } else {
                null
            }
            val label = when (audioState.route) {
                CallAudioState.ROUTE_BLUETOOTH -> btName?.takeIf { it.isNotBlank() } ?: "PC / Bluetooth"
                CallAudioState.ROUTE_SPEAKER -> "Speaker"
                CallAudioState.ROUTE_WIRED_HEADSET -> "Headset"
                else -> "Phone"
            }
            CallStateHolder.setAudioFlags(
                muted = audioState.isMuted,
                speaker = audioState.route == CallAudioState.ROUTE_SPEAKER,
                bluetoothAvailable = btSupported,
                bluetoothActive = btActive,
                audioRouteLabel = label,
            )
            if (btSupported && !btActive) {
                maybeAutoRouteToBluetooth(reason = "audio_state_changed")
            }
        }
    }

    override fun onCallEndpointChanged(callEndpoint: CallEndpoint) {
        super.onCallEndpointChanged(callEndpoint)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            latestEndpoint = callEndpoint
            val btActive = callEndpoint.endpointType == CallEndpoint.TYPE_BLUETOOTH
            val btAvail = availableEndpoints.filterIsInstance<CallEndpoint>()
                .any { it.endpointType == CallEndpoint.TYPE_BLUETOOTH } || btActive
            val label = when (callEndpoint.endpointType) {
                CallEndpoint.TYPE_BLUETOOTH -> callEndpoint.endpointName.toString().ifBlank { "PC / Bluetooth" }
                CallEndpoint.TYPE_SPEAKER -> "Speaker"
                CallEndpoint.TYPE_WIRED_HEADSET -> "Headset"
                else -> "Phone"
            }
            CallStateHolder.setAudioFlags(
                speaker = callEndpoint.endpointType == CallEndpoint.TYPE_SPEAKER,
                bluetoothAvailable = btAvail,
                bluetoothActive = btActive,
                audioRouteLabel = label,
            )
            if (btAvail && !btActive) {
                maybeAutoRouteToBluetooth(reason = "endpoint_changed")
            }
        }
    }

    override fun onAvailableCallEndpointsChanged(availableEndpoints: MutableList<CallEndpoint>) {
        super.onAvailableCallEndpointsChanged(availableEndpoints)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            this.availableEndpoints = availableEndpoints.toList()
            val btAvail = availableEndpoints.any { it.endpointType == CallEndpoint.TYPE_BLUETOOTH }
            CallStateHolder.setAudioFlags(bluetoothAvailable = btAvail)
            if (btAvail) {
                maybeAutoRouteToBluetooth(reason = "endpoints_available")
            }
        }
    }

    private fun isBluetoothRouteActive(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val ep = latestEndpoint as? CallEndpoint
            if (ep != null) return ep.endpointType == CallEndpoint.TYPE_BLUETOOTH
        }
        return latestAudioState?.route == CallAudioState.ROUTE_BLUETOOTH
    }

    private fun hasBluetoothRouteAvailable(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            if (availableEndpoints.filterIsInstance<CallEndpoint>().any { it.endpointType == CallEndpoint.TYPE_BLUETOOTH }) {
                return true
            }
        }
        val state = latestAudioState ?: runCatching { @Suppress("DEPRECATION") callAudioState }.getOrNull()
        return state != null && (state.supportedRouteMask and CallAudioState.ROUTE_BLUETOOTH) != 0
    }

    /**
     * Automatically routes call audio to connected Bluetooth HFP (e.g., Windows Phone Link PC or BT headset)
     * when enabled and available. Does nothing when no Bluetooth audio device is connected so normal phone
     * calling works seamlessly without Phone Link.
     */
    private fun maybeAutoRouteToBluetooth(reason: String) {
        if (activeCall == null) return
        if (!store.autoRouteBluetooth) return
        if (userOverrodeAudioRoute || pendingSpeakerOnAnswer) return
        if (isBluetoothRouteActive()) return
        if (!hasBluetoothRouteAvailable()) return

        val now = System.currentTimeMillis()
        if (autoBtAttempts >= 3 || (now - lastAutoBtAttemptMs) < 350L) return
        autoBtAttempts += 1
        lastAutoBtAttemptMs = now

        routeToBluetoothInternal(isAuto = true, reason = reason)
    }

    private fun routeToBluetoothInternal(isAuto: Boolean, reason: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val btEndpoints = availableEndpoints.filterIsInstance<CallEndpoint>()
                .filter { it.endpointType == CallEndpoint.TYPE_BLUETOOTH }
            if (btEndpoints.isNotEmpty()) {
                // Prefer PC/Windows/Desktop device if multiple BT endpoints exist, otherwise first connected BT endpoint
                val preferred = btEndpoints.firstOrNull { ep ->
                    val n = ep.endpointName.toString().lowercase()
                    n.contains("pc") || n.contains("desktop") || n.contains("laptop") || n.contains("windows")
                } ?: btEndpoints.first()
                return runCatching {
                    requestCallEndpointChange(
                        preferred,
                        mainExecutor,
                        object : OutcomeReceiver<Void, CallEndpointException> {
                            override fun onResult(result: Void?) {
                                val label = preferred.endpointName.toString().ifBlank { "PC / Bluetooth" }
                                CallStateHolder.setAudioFlags(
                                    speaker = false,
                                    bluetoothAvailable = true,
                                    bluetoothActive = true,
                                    audioRouteLabel = label,
                                )
                                CallStateHolder.logEvent(
                                    if (isAuto) "Auto-routed audio → $label" else "Audio → $label"
                                )
                            }

                            override fun onError(error: CallEndpointException) {
                                CallStateHolder.logEvent("BT route ($reason) fallback: ${error.message}")
                                routeToBluetoothLegacy(isAuto)
                            }
                        }
                    )
                    true
                }.getOrElse { routeToBluetoothLegacy(isAuto) }
            }
        }
        return routeToBluetoothLegacy(isAuto)
    }

    private fun routeToBluetoothLegacy(isAuto: Boolean): Boolean {
        return runCatching {
            val state = latestAudioState ?: @Suppress("DEPRECATION") callAudioState
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && state != null) {
                @Suppress("DEPRECATION")
                val devices = state.supportedBluetoothDevices?.toList().orEmpty()
                if (devices.isNotEmpty()) {
                    val preferred = devices.firstOrNull { dev ->
                        val n = runCatching { dev.name.orEmpty().lowercase() }.getOrDefault("")
                        n.contains("pc") || n.contains("desktop") || n.contains("laptop") || n.contains("windows")
                    } ?: devices.first()
                    runCatching {
                        @Suppress("DEPRECATION")
                        requestBluetoothAudio(preferred)
                    }
                }
            }
            @Suppress("DEPRECATION")
            setAudioRoute(CallAudioState.ROUTE_BLUETOOTH)
            CallStateHolder.logEvent(if (isAuto) "Auto-routed audio → PC / Bluetooth" else "Audio → PC / Bluetooth")
            true
        }.getOrDefault(false)
    }

    private fun routeToEndpointType(targetType: Int, legacyRoute: Int): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val match = availableEndpoints.filterIsInstance<CallEndpoint>()
                .firstOrNull { it.endpointType == targetType }
            if (match != null) {
                return runCatching {
                    requestCallEndpointChange(
                        match,
                        mainExecutor,
                        object : OutcomeReceiver<Void, CallEndpointException> {
                            override fun onResult(result: Void?) {}
                            override fun onError(error: CallEndpointException) {
                                runCatching {
                                    @Suppress("DEPRECATION")
                                    setAudioRoute(legacyRoute)
                                }
                            }
                        }
                    )
                    true
                }.getOrElse {
                    runCatching {
                        @Suppress("DEPRECATION")
                        setAudioRoute(legacyRoute)
                        true
                    }.getOrDefault(false)
                }
            }
        }
        return runCatching {
            @Suppress("DEPRECATION")
            setAudioRoute(legacyRoute)
            true
        }.getOrDefault(false)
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
            } else {
                maybeAutoRouteToBluetooth(reason = "call_active")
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
            svc.userOverrodeAudioRoute = enabled
            if (enabled) {
                val ok = svc.routeToEndpointType(
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) CallEndpoint.TYPE_SPEAKER else 0,
                    CallAudioState.ROUTE_SPEAKER,
                )
                CallStateHolder.setAudioFlags(speaker = true, bluetoothActive = false, audioRouteLabel = "Speaker")
                return ok
            }
            // When turning speaker OFF: return to Bluetooth/PC if auto-route is on & BT is connected, else Earpiece
            if (svc.store.autoRouteBluetooth && svc.hasBluetoothRouteAvailable()) {
                return svc.routeToBluetoothInternal(isAuto = false, reason = "speaker_off")
            }
            val ok = svc.routeToEndpointType(
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) CallEndpoint.TYPE_EARPIECE else 0,
                CallAudioState.ROUTE_EARPIECE,
            )
            CallStateHolder.setAudioFlags(speaker = false, bluetoothActive = false, audioRouteLabel = "Phone")
            return ok
        }

        fun setBluetoothEnabled(enabled: Boolean): Boolean {
            val svc = instance ?: return false
            svc.userOverrodeAudioRoute = !enabled
            if (enabled && svc.hasBluetoothRouteAvailable()) {
                return svc.routeToBluetoothInternal(isAuto = false, reason = "manual_toggle")
            }
            val ok = svc.routeToEndpointType(
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) CallEndpoint.TYPE_EARPIECE else 0,
                CallAudioState.ROUTE_EARPIECE,
            )
            CallStateHolder.setAudioFlags(speaker = false, bluetoothActive = false, audioRouteLabel = "Phone")
            return ok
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
