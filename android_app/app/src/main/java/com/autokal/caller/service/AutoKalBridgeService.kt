package com.autokal.caller.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.autokal.caller.R
import com.autokal.caller.data.CallCommandDto
import com.autokal.caller.data.SessionStore
import com.autokal.caller.data.SupabaseClient
import com.autokal.caller.telecom.AutoKalInCallService
import com.autokal.caller.telecom.CallStateHolder
import com.autokal.caller.telecom.SimManager
import com.autokal.caller.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.WebSocket
import java.time.Instant
import java.util.Collections

/**
 * Always-on Foreground Service that keeps the Android SIM phone connected to Supabase Realtime
 * over the internet (Wi-Fi or Mobile Data) and executes DIAL / END_CALL / MUTE / SPEAKER / PING
 * commands sent from the Windows AutoKal desktop interface.
 */
class AutoKalBridgeService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var store: SessionStore
    private lateinit var supabase: SupabaseClient

    private var webSocket: WebSocket? = null
    private var heartbeatJob: Job? = null
    private var pollJob: Job? = null
    private var wsPingJob: Job? = null
    private val handledCommandIds = Collections.synchronizedSet(HashSet<Long>())
    private var wsRefCounter = 2

    override fun onCreate() {
        super.onCreate()
        store = SessionStore(applicationContext)
        supabase = SupabaseClient(store)
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }

        startForeground(NOTIF_ID, buildNotification("Connecting to AutoKal Cloud…"))
        CallStateHolder.updateBridge {
            it.copy(serviceRunning = true, statusText = "Connecting…")
        }

        if (!store.isLoggedIn) {
            CallStateHolder.logEvent("Not signed in — stopping bridge")
            stopSelf()
            return START_NOT_STICKY
        }

        startBridgeLoops()
        return START_STICKY
    }

    override fun onDestroy() {
        wsPingJob?.cancel()
        heartbeatJob?.cancel()
        pollJob?.cancel()
        webSocket?.close(1000, "Service stopped")
        webSocket = null
        scope.cancel()
        CallStateHolder.updateBridge {
            it.copy(
                serviceRunning = false,
                realtimeConnected = false,
                statusText = "Stopped",
            )
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startBridgeLoops() {
        heartbeatJob?.cancel()
        pollJob?.cancel()
        wsPingJob?.cancel()

        heartbeatJob = scope.launch {
            while (isActive) {
                val hasRealCall = AutoKalInCallService.hasActiveCall()
                val curCall = CallStateHolder.call.value
                // Reconcile orphaned call state if call already ended on phone
                val callAgeMs = if (curCall.startedAtMs > 0L) System.currentTimeMillis() - curCall.startedAtMs else 0L
                val busy = hasRealCall || (curCall.inCall && callAgeMs < 10_000L)
                if (!busy && curCall.inCall) {
                    CallStateHolder.updateCallState("disconnected")
                }

                val status = if (busy) "busy" else "online"
                val result = supabase.upsertDeviceHeartbeat(
                    status = status,
                    batteryLevel = SimManager.getBatteryLevel(applicationContext),
                    isDefaultDialer = SimManager.isDefaultDialer(applicationContext),
                    simSlots = SimManager.getActiveSimSlots(applicationContext),
                )
                result.onSuccess { devId ->
                    if (!busy) {
                        supabase.closeStaleOpenCallLogs(devId)
                    }
                    val ts = Instant.now().toString().substring(11, 19)
                    CallStateHolder.updateBridge {
                        it.copy(
                            deviceId = devId,
                            lastHeartbeatText = ts,
                            statusText = if (it.realtimeConnected) "Online • Realtime" else "Online • Syncing",
                        )
                    }
                    if (webSocket == null) {
                        connectRealtime(devId)
                    }
                }.onFailure { err ->
                    CallStateHolder.logEvent("Heartbeat failed: ${err.message}")
                    CallStateHolder.updateBridge {
                        it.copy(statusText = "Retrying connection…")
                    }
                }
                delay(15_000L)
            }
        }

        // Fast safety-net command poll every 1.5s (guarantees instant End Call even during WS reconnects)
        pollJob = scope.launch {
            while (isActive) {
                val devId = store.deviceId
                if (!devId.isNullOrBlank()) {
                    val pending = supabase.fetchPendingCommands(devId)
                    for (cmd in pending) {
                        handleCommand(cmd)
                    }
                }
                delay(1_500L)
            }
        }
    }

    private fun connectRealtime(deviceId: String) {
        webSocket?.close(1000, "Reconnecting")
        webSocket = supabase.openCommandsRealtime(
            deviceId = deviceId,
            onConnected = {
                CallStateHolder.updateBridge {
                    it.copy(realtimeConnected = true, statusText = "Online • Realtime")
                }
                CallStateHolder.logEvent("Connected to Supabase Realtime")
                updateNotification("AutoKal Connected • Ready for Calls")
                wsPingJob?.cancel()
                wsPingJob = scope.launch {
                    while (isActive) {
                        delay(25_000L)
                        supabase.sendPhoenixHeartbeat(webSocket, wsRefCounter++)
                    }
                }
            },
            onCommandInsert = { cmd ->
                scope.launch { handleCommand(cmd) }
            },
            onDisconnected = { reason ->
                webSocket = null
                CallStateHolder.updateBridge {
                    it.copy(realtimeConnected = false, statusText = "Reconnecting…")
                }
                CallStateHolder.logEvent("Realtime disconnected: $reason")
                updateNotification("AutoKal Reconnecting…")
                scope.launch {
                    delay(4_000L)
                    val id = store.deviceId
                    if (isActive && !id.isNullOrBlank() && webSocket == null) {
                        connectRealtime(id)
                    }
                }
            }
        )
    }

    private suspend fun handleCommand(cmd: CallCommandDto) {
        if (!handledCommandIds.add(cmd.id)) return
        if (handledCommandIds.size > 300) handledCommandIds.clear()

        // Expire stale pending commands older than 60 seconds so old clicks never replay
        if (cmd.createdAt.isNotBlank()) {
            val ageSec = runCatching {
                Instant.now().epochSecond - Instant.parse(cmd.createdAt).epochSecond
            }.getOrDefault(0L)
            if (ageSec > 60L) {
                supabase.updateCommandStatus(cmd.id, "expired", "Command expired (${ageSec}s old)")
                return
            }
        }

        CallStateHolder.logEvent("CMD #${cmd.id}: ${cmd.command} ${cmd.phoneNumber}")
        supabase.updateCommandStatus(cmd.id, "acked")

        when (cmd.command) {
            "DIAL" -> {
                val logId = cmd.callLogId ?: supabase.findLatestCallLogForCommand(cmd.id)
                CallStateHolder.setPendingOutboundContext(
                    callLogId = logId,
                    leadId = cmd.leadId,
                    leadName = cmd.leadName,
                    leadMeta = cmd.leadMeta,
                    phoneNumber = cmd.phoneNumber,
                    simSlot = cmd.simSlot,
                )
                val res = SimManager.placeCall(applicationContext, cmd.phoneNumber, cmd.simSlot)
                res.onSuccess {
                    supabase.updateCommandStatus(cmd.id, "executed")
                    if (logId != null && !SimManager.isDefaultDialer(applicationContext)) {
                        supabase.updateCallLogState(logId, "dialing")
                    }
                    CallStateHolder.logEvent("Dialed ${cmd.phoneNumber} on SIM ${cmd.simSlot + 1}")
                }.onFailure { err ->
                    CallStateHolder.clearCall()
                    supabase.updateCommandStatus(cmd.id, "failed", err.message)
                    if (logId != null) {
                        supabase.updateCallLogState(logId, "failed", endedAtIso = Instant.now().toString())
                    }
                    CallStateHolder.logEvent("Dial failed: ${err.message}")
                }
            }

            "END_CALL" -> {
                val res = SimManager.endCall(applicationContext)
                val devId = store.deviceId
                res.onSuccess {
                    supabase.updateCommandStatus(cmd.id, "executed")
                    CallStateHolder.logEvent("Call ended remotely")
                }.onFailure { err ->
                    // Even if call was already cut manually on phone, mark executed & clean up open call_logs
                    supabase.updateCommandStatus(cmd.id, "executed", err.message)
                    CallStateHolder.logEvent("End call reconciled: ${err.message}")
                }
                if (!AutoKalInCallService.hasActiveCall()) {
                    CallStateHolder.updateCallState("disconnected")
                    if (!devId.isNullOrBlank()) {
                        supabase.closeStaleOpenCallLogs(devId)
                    }
                }
            }

            "ANSWER_CALL" -> {
                val res = SimManager.answerCall(applicationContext, enableSpeaker = cmd.speakerOn)
                res.onSuccess {
                    supabase.updateCommandStatus(cmd.id, "executed")
                    CallStateHolder.logEvent("Answered incoming call remotely${if (cmd.speakerOn) " (Speaker)" else ""}")
                }.onFailure { err ->
                    supabase.updateCommandStatus(cmd.id, "failed", err.message)
                    CallStateHolder.logEvent("Answer call failed: ${err.message}")
                }
            }

            "REJECT_CALL" -> {
                val res = SimManager.rejectCall(applicationContext)
                val devId = store.deviceId
                res.onSuccess {
                    supabase.updateCommandStatus(cmd.id, "executed")
                    CallStateHolder.logEvent("Declined incoming call remotely")
                }.onFailure { err ->
                    supabase.updateCommandStatus(cmd.id, "executed", err.message)
                    CallStateHolder.logEvent("Decline reconciled: ${err.message}")
                }
                if (!AutoKalInCallService.hasActiveCall()) {
                    CallStateHolder.updateCallState("disconnected")
                    if (!devId.isNullOrBlank()) {
                        supabase.closeStaleOpenCallLogs(devId)
                    }
                }
            }

            "TOGGLE_MUTE" -> {
                val nextMute = !CallStateHolder.call.value.muted
                SimManager.toggleMuteFallback(applicationContext, nextMute)
                CallStateHolder.setAudioFlags(muted = nextMute)
                supabase.updateCommandStatus(cmd.id, "executed")
            }

            "TOGGLE_SPEAKER" -> {
                val nextSpeaker = !CallStateHolder.call.value.speaker
                SimManager.toggleSpeakerFallback(applicationContext, nextSpeaker)
                CallStateHolder.setAudioFlags(speaker = nextSpeaker)
                supabase.updateCommandStatus(cmd.id, "executed")
            }

            "PING" -> {
                supabase.upsertDeviceHeartbeat(
                    status = if (CallStateHolder.call.value.inCall) "busy" else "online",
                    batteryLevel = SimManager.getBatteryLevel(applicationContext),
                    isDefaultDialer = SimManager.isDefaultDialer(applicationContext),
                    simSlots = SimManager.getActiveSimSlots(applicationContext),
                )
                supabase.updateCommandStatus(cmd.id, "executed")
                CallStateHolder.logEvent("Replied to Ping from Windows")
            }

            else -> {
                supabase.updateCommandStatus(cmd.id, "failed", "Unknown command: ${cmd.command}")
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "AutoKal Live Caller Bridge",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Keeps your Android SIM phone paired with AutoKal Windows over the internet"
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("AutoKal Caller")
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_autokal)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .build()
    }

    private fun updateNotification(text: String) {
        val nm = getSystemService(NotificationManager::class.java)
        nm?.notify(NOTIF_ID, buildNotification(text))
    }

    companion object {
        private const val CHANNEL_ID = "autokal_bridge_channel"
        private const val NOTIF_ID = 4201
        const val ACTION_START = "com.autokal.caller.START_BRIDGE"
        const val ACTION_STOP = "com.autokal.caller.STOP_BRIDGE"

        fun start(context: Context) {
            val intent = Intent(context, AutoKalBridgeService::class.java).apply {
                action = ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, AutoKalBridgeService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }
}
