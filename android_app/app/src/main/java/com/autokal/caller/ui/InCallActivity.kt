package com.autokal.caller.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BluetoothAudio
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Dialpad
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.VolumeUp
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.autokal.caller.telecom.AutoKalInCallService
import com.autokal.caller.telecom.CallStateHolder
import com.autokal.caller.telecom.SimManager
import com.autokal.caller.ui.theme.AmberWarn
import com.autokal.caller.ui.theme.AutoKalTheme
import com.autokal.caller.ui.theme.BgDark
import com.autokal.caller.ui.theme.CardDark
import com.autokal.caller.ui.theme.CrimsonRed
import com.autokal.caller.ui.theme.EmeraldGreen
import com.autokal.caller.ui.theme.IndigoAccent
import com.autokal.caller.ui.theme.TextMuted
import com.autokal.caller.ui.theme.TextPrimary
import kotlinx.coroutines.delay

class InCallActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            AutoKalTheme {
                val callState by CallStateHolder.call.collectAsState()

                LaunchedEffect(callState.state) {
                    if (callState.state == "disconnected" || callState.state == "idle") {
                        delay(900)
                        finish()
                    }
                }

                InCallScreen(
                    leadName = callState.leadName.ifBlank { callState.phoneNumber },
                    leadMeta = callState.leadMeta,
                    phoneNumber = callState.phoneNumber,
                    simSlot = callState.simSlot,
                    direction = callState.direction,
                    isCallbackMatch = callState.isCallbackMatch,
                    callState = callState.state,
                    answeredAtMs = callState.answeredAtMs,
                    muted = callState.muted,
                    speaker = callState.speaker,
                    bluetoothAvailable = callState.bluetoothAvailable,
                    bluetoothActive = callState.bluetoothActive,
                    audioRouteLabel = callState.audioRouteLabel,
                    onToggleMute = {
                        val next = !callState.muted
                        SimManager.toggleMuteFallback(this, next)
                        CallStateHolder.setAudioFlags(muted = next)
                    },
                    onToggleSpeaker = {
                        val next = !callState.speaker
                        SimManager.toggleSpeakerFallback(this, next)
                        CallStateHolder.setAudioFlags(speaker = next)
                    },
                    onToggleBluetooth = {
                        AutoKalInCallService.setBluetoothEnabled(!callState.bluetoothActive)
                    },
                    onAnswer = { SimManager.answerCall(this) },
                    onEndCall = {
                        if (callState.state == "ringing" && callState.direction == "inbound") {
                            SimManager.rejectCall(this)
                        } else {
                            SimManager.endCall(this)
                        }
                    },
                    onDtmf = { digit -> AutoKalInCallService.playDtmf(digit) },
                )
            }
        }
    }
}

@Composable
private fun InCallScreen(
    leadName: String,
    leadMeta: String,
    phoneNumber: String,
    simSlot: Int,
    direction: String,
    isCallbackMatch: Boolean,
    callState: String,
    answeredAtMs: Long?,
    muted: Boolean,
    speaker: Boolean,
    bluetoothAvailable: Boolean,
    bluetoothActive: Boolean,
    audioRouteLabel: String,
    onToggleMute: () -> Unit,
    onToggleSpeaker: () -> Unit,
    onToggleBluetooth: () -> Unit,
    onAnswer: () -> Unit,
    onEndCall: () -> Unit,
    onDtmf: (Char) -> Unit,
) {
    var showKeypad by remember { mutableStateOf(false) }
    var elapsedSec by remember { mutableIntStateOf(0) }

    LaunchedEffect(callState, answeredAtMs) {
        while (callState == "active" && answeredAtMs != null) {
            elapsedSec = ((System.currentTimeMillis() - answeredAtMs) / 1000L).toInt().coerceAtLeast(0)
            delay(1000)
        }
    }

    val badgeColor = when (callState) {
        "active" -> EmeraldGreen
        "ringing", "dialing", "initiating" -> AmberWarn
        else -> CrimsonRed
    }

    val timerText = if (callState == "active") {
        "%02d:%02d".format(elapsedSec / 60, elapsedSec % 60)
    } else {
        callState.uppercase()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(listOf(Color(0xFF0F172A), BgDark, Color(0xFF070B14)))
            )
            .padding(horizontal = 24.dp, vertical = 44.dp)
    ) {
        Column(
            modifier = Modifier.fillMaxSize(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            // Top Identity Block
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                val headerPrefix = when {
                    direction == "inbound" && isCallbackMatch -> "CALL BACK"
                    direction == "inbound" -> "INCOMING"
                    else -> "AUTOKAL • SIM ${simSlot + 1}"
                }
                Surface(
                    color = badgeColor.copy(alpha = 0.18f),
                    shape = RoundedCornerShape(999.dp),
                ) {
                    Text(
                        text = "$headerPrefix • $timerText",
                        color = badgeColor,
                        fontWeight = FontWeight.Bold,
                        fontSize = 12.sp,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                    )
                }
                Spacer(Modifier.height(24.dp))
                Box(
                    modifier = Modifier
                        .size(86.dp)
                        .clip(CircleShape)
                        .background(IndigoAccent.copy(alpha = 0.25f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = leadName.trim().take(2).uppercase().ifBlank { "AK" },
                        color = TextPrimary,
                        fontWeight = FontWeight.Bold,
                        fontSize = 30.sp,
                    )
                }
                Spacer(Modifier.height(18.dp))
                Text(
                    text = leadName.ifBlank { "AutoKal Call" },
                    color = TextPrimary,
                    fontSize = 26.sp,
                    fontWeight = FontWeight.Bold,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    text = phoneNumber,
                    color = Color(0xFF93C5FD),
                    fontSize = 17.sp,
                )
                if (leadMeta.isNotBlank()) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = leadMeta,
                        color = TextMuted,
                        fontSize = 13.sp,
                        textAlign = TextAlign.Center,
                    )
                }
                if (bluetoothActive || speaker) {
                    Spacer(Modifier.height(10.dp))
                    Surface(
                        color = if (bluetoothActive) IndigoAccent.copy(alpha = 0.22f) else AmberWarn.copy(alpha = 0.2f),
                        shape = RoundedCornerShape(999.dp),
                    ) {
                        Text(
                            text = if (bluetoothActive) "Audio: $audioRouteLabel" else "Audio: Speaker",
                            color = if (bluetoothActive) Color(0xFFA5B4FC) else AmberWarn,
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 11.5.sp,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                }
            }

            // Optional DTMF Keypad
            if (showKeypad) {
                val rows = listOf(
                    listOf('1', '2', '3'),
                    listOf('4', '5', '6'),
                    listOf('7', '8', '9'),
                    listOf('*', '0', '#'),
                )
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    rows.forEach { row ->
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(20.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            row.forEach { ch ->
                                Box(
                                    modifier = Modifier
                                        .size(62.dp)
                                        .clip(CircleShape)
                                        .background(CardDark)
                                        .clickable { onDtmf(ch) },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(ch.toString(), color = TextPrimary, fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
                                }
                            }
                        }
                    }
                }
            }

            // Bottom Controls
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceEvenly,
                ) {
                    CallActionButton(
                        icon = if (muted) Icons.Default.MicOff else Icons.Default.Mic,
                        label = if (muted) "Unmute" else "Mute",
                        active = muted,
                        onClick = onToggleMute,
                    )
                    CallActionButton(
                        icon = Icons.Default.Dialpad,
                        label = "Keypad",
                        active = showKeypad,
                        onClick = { showKeypad = !showKeypad },
                    )
                    CallActionButton(
                        icon = Icons.Default.VolumeUp,
                        label = "Speaker",
                        active = speaker,
                        onClick = onToggleSpeaker,
                    )
                    if (bluetoothAvailable) {
                        CallActionButton(
                            icon = Icons.Default.BluetoothAudio,
                            label = if (bluetoothActive) "PC / BT" else "To PC",
                            active = bluetoothActive,
                            onClick = onToggleBluetooth,
                        )
                    }
                }

                Spacer(Modifier.height(34.dp))

                Row(
                    horizontalArrangement = Arrangement.spacedBy(42.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (callState == "ringing") {
                        Box(
                            modifier = Modifier
                                .size(74.dp)
                                .clip(CircleShape)
                                .background(EmeraldGreen)
                                .clickable { onAnswer() },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Default.Call,
                                contentDescription = "Answer",
                                tint = Color.White,
                                modifier = Modifier.size(34.dp),
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .size(74.dp)
                            .clip(CircleShape)
                            .background(CrimsonRed)
                            .clickable { onEndCall() },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Default.CallEnd,
                            contentDescription = "End Call",
                            tint = Color.White,
                            modifier = Modifier.size(34.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CallActionButton(
    icon: ImageVector,
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Box(
            modifier = Modifier
                .size(58.dp)
                .clip(CircleShape)
                .background(if (active) IndigoAccent else CardDark)
                .clickable { onClick() },
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = label, tint = Color.White, modifier = Modifier.size(26.dp))
        }
        Spacer(Modifier.height(6.dp))
        Text(label, color = TextMuted, fontSize = 12.sp)
    }
}
