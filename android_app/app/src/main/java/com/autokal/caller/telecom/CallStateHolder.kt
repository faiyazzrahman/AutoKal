package com.autokal.caller.telecom

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.time.Instant

data class ActiveCallUiState(
    val inCall: Boolean = false,
    val callLogId: Long? = null,
    val leadId: Long? = null,
    val leadName: String = "",
    val leadMeta: String = "",
    val phoneNumber: String = "",
    val simSlot: Int = 0,
    val direction: String = "outbound", // outbound, inbound
    val isCallbackMatch: Boolean = false,
    val state: String = "idle", // idle, initiating, dialing, ringing, active, disconnected
    val startedAtMs: Long = 0L,
    val answeredAtMs: Long? = null,
    val muted: Boolean = false,
    val speaker: Boolean = false,
    val bluetoothAvailable: Boolean = false,
    val bluetoothActive: Boolean = false,
    val audioRouteLabel: String = "Phone",
)

data class BridgeUiState(
    val serviceRunning: Boolean = false,
    val realtimeConnected: Boolean = false,
    val statusText: String = "Disconnected",
    val lastHeartbeatText: String = "Never",
    val deviceId: String? = null,
    val recentEvents: List<String> = emptyList(),
)

object CallStateHolder {
    private val _call = MutableStateFlow(ActiveCallUiState())
    val call: StateFlow<ActiveCallUiState> = _call.asStateFlow()

    private val _bridge = MutableStateFlow(BridgeUiState())
    val bridge: StateFlow<BridgeUiState> = _bridge.asStateFlow()

    fun setPendingOutboundContext(
        callLogId: Long?,
        leadId: Long?,
        leadName: String,
        leadMeta: String,
        phoneNumber: String,
        simSlot: Int,
        direction: String = "outbound",
        isCallbackMatch: Boolean = false,
    ) {
        _call.value = ActiveCallUiState(
            inCall = true,
            callLogId = callLogId,
            leadId = leadId,
            leadName = leadName.ifBlank { phoneNumber },
            leadMeta = leadMeta,
            phoneNumber = phoneNumber,
            simSlot = simSlot,
            direction = direction,
            isCallbackMatch = isCallbackMatch,
            state = if (direction == "inbound") "ringing" else "initiating",
            startedAtMs = System.currentTimeMillis(),
            answeredAtMs = null,
            muted = false,
            speaker = false,
        )
    }

    fun attachCallContext(
        callLogId: Long? = null,
        leadId: Long? = null,
        leadName: String? = null,
        leadMeta: String? = null,
        isCallbackMatch: Boolean? = null,
    ) {
        _call.update { cur ->
            cur.copy(
                callLogId = callLogId ?: cur.callLogId,
                leadId = leadId ?: cur.leadId,
                leadName = if (!leadName.isNullOrBlank()) leadName else cur.leadName,
                leadMeta = if (!leadMeta.isNullOrBlank()) leadMeta else cur.leadMeta,
                isCallbackMatch = isCallbackMatch ?: cur.isCallbackMatch,
            )
        }
    }

    fun updateCallState(newState: String, numberFallback: String? = null) {
        _call.update { cur ->
            val now = System.currentTimeMillis()
            val answered = if (newState == "active" && cur.answeredAtMs == null) now else cur.answeredAtMs
            val isLive = newState in setOf("initiating", "dialing", "ringing", "active")
            cur.copy(
                inCall = isLive,
                phoneNumber = cur.phoneNumber.ifBlank { numberFallback.orEmpty() },
                leadName = cur.leadName.ifBlank { numberFallback.orEmpty() },
                state = newState,
                startedAtMs = if (cur.startedAtMs == 0L) now else cur.startedAtMs,
                answeredAtMs = answered,
            )
        }
    }

    fun setAudioFlags(
        muted: Boolean? = null,
        speaker: Boolean? = null,
        bluetoothAvailable: Boolean? = null,
        bluetoothActive: Boolean? = null,
        audioRouteLabel: String? = null,
    ) {
        _call.update { cur ->
            cur.copy(
                muted = muted ?: cur.muted,
                speaker = speaker ?: cur.speaker,
                bluetoothAvailable = bluetoothAvailable ?: cur.bluetoothAvailable,
                bluetoothActive = bluetoothActive ?: cur.bluetoothActive,
                audioRouteLabel = audioRouteLabel ?: cur.audioRouteLabel,
            )
        }
    }

    fun clearCall() {
        _call.value = ActiveCallUiState()
    }

    fun updateBridge(transform: (BridgeUiState) -> BridgeUiState) {
        _bridge.update(transform)
    }

    fun logEvent(msg: String) {
        val ts = Instant.now().toString().substring(11, 19)
        _bridge.update { cur ->
            cur.copy(recentEvents = (listOf("[$ts] $msg") + cur.recentEvents).take(25))
        }
    }
}
