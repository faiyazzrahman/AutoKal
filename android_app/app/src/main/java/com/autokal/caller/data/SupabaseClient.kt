package com.autokal.caller.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.concurrent.TimeUnit

data class CallCommandDto(
    val id: Long,
    val command: String,
    val phoneNumber: String,
    val leadId: Long?,
    val leadName: String,
    val leadMeta: String,
    val simSlot: Int,
    val status: String,
    val callLogId: Long? = null,
    val createdAt: String = "",
    val speakerOn: Boolean = false,
)

data class MatchedLeadDto(
    val id: Long,
    val name: String,
    val meta: String,
    val callStatus: String,
    val attempts: Int,
)

data class CallLogDto(
    val id: Long,
    val phoneNumber: String,
    val leadName: String,
    val simSlot: Int,
    val state: String,
    val durationSeconds: Int,
    val startedAt: String,
)

data class SimSlotDto(
    val slot: Int,
    val subscriptionId: Int,
    val carrier: String,
    val number: String = "",
)

class SupabaseClient(private val store: SessionStore) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    suspend fun login(email: String, password: String): Result<String> = withContext(Dispatchers.IO) {
        try {
            val payload = JSONObject()
                .put("email", email.trim())
                .put("password", password)
            val req = Request.Builder()
                .url("${store.supabaseUrl}/auth/v1/token?grant_type=password")
                .addHeader("apikey", store.supabaseKey)
                .post(payload.toString().toRequestBody(jsonMedia))
                .build()
            httpClient.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    return@withContext Result.failure(Exception(parseError(body, resp.code)))
                }
                val json = JSONObject(body)
                val token = json.getString("access_token")
                val refresh = json.optString("refresh_token", "")
                val userObj = json.getJSONObject("user")
                val uid = userObj.getString("id")
                val userEmail = userObj.optString("email", email.trim())
                store.saveLogin(token, refresh.ifBlank { null }, uid, userEmail)
                Result.success(userEmail)
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun refreshSession(): Boolean = withContext(Dispatchers.IO) {
        val refresh = store.refreshToken ?: return@withContext false
        try {
            val payload = JSONObject().put("refresh_token", refresh)
            val req = Request.Builder()
                .url("${store.supabaseUrl}/auth/v1/token?grant_type=refresh_token")
                .addHeader("apikey", store.supabaseKey)
                .post(payload.toString().toRequestBody(jsonMedia))
                .build()
            httpClient.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) return@withContext false
                val json = JSONObject(body)
                val token = json.getString("access_token")
                val newRefresh = json.optString("refresh_token", refresh)
                val userObj = json.getJSONObject("user")
                store.saveLogin(token, newRefresh, userObj.getString("id"), userObj.optString("email", store.userEmail.orEmpty()))
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    private suspend fun executeAuthed(buildRequest: (String) -> Request): Pair<Int, String> =
        withContext(Dispatchers.IO) {
            var token = store.accessToken ?: throw IllegalStateException("Not authenticated")
            httpClient.newCall(buildRequest(token)).execute().use { first ->
                val body = first.body?.string().orEmpty()
                if (first.code != 401) return@withContext first.code to body
            }
            if (!refreshSession()) {
                throw IllegalStateException("Session expired. Please sign in again.")
            }
            token = store.accessToken ?: throw IllegalStateException("Not authenticated")
            httpClient.newCall(buildRequest(token)).execute().use { second ->
                second.code to second.body?.string().orEmpty()
            }
        }

    suspend fun upsertDeviceHeartbeat(
        status: String,
        batteryLevel: Int?,
        isDefaultDialer: Boolean,
        simSlots: List<SimSlotDto>,
    ): Result<String> = withContext(Dispatchers.IO) {
        try {
            val uid = store.userId ?: return@withContext Result.failure(Exception("Not logged in"))
            val simsJson = JSONArray()
            simSlots.forEach { sim ->
                simsJson.put(
                    JSONObject()
                        .put("slot", sim.slot)
                        .put("subscription_id", sim.subscriptionId)
                        .put("carrier", sim.carrier)
                        .put("number", sim.number)
                )
            }
            val body = JSONObject()
                .put("user_id", uid)
                .put("device_key", store.deviceKey)
                .put("device_name", store.deviceName)
                .put("android_model", "${android.os.Build.MODEL} (Android ${android.os.Build.VERSION.RELEASE})")
                .put("app_version", "1.0.0")
                .put("is_default_dialer", isDefaultDialer)
                .put("sim_slots", simsJson)
                .put("status", status)
                .put("last_seen_at", Instant.now().toString())
            if (batteryLevel != null) body.put("battery_level", batteryLevel)

            val (code, text) = executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/devices?on_conflict=user_id,device_key")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .addHeader("Prefer", "resolution=merge-duplicates,return=representation")
                    .post(body.toString().toRequestBody(jsonMedia))
                    .build()
            }
            if (code !in 200..299) {
                return@withContext Result.failure(Exception(parseError(text, code)))
            }
            val arr = JSONArray(text)
            if (arr.length() > 0) {
                val obj = arr.getJSONObject(0)
                val id = obj.getString("id")
                store.deviceId = id
                store.selectedSimSlot = obj.optInt("selected_sim_slot", store.selectedSimSlot)
                Result.success(id)
            } else {
                Result.failure(Exception("Empty device response"))
            }
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    suspend fun fetchPendingCommands(deviceId: String): List<CallCommandDto> = withContext(Dispatchers.IO) {
        try {
            val (code, text) = executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_commands?device_id=eq.$deviceId&status=eq.pending&order=created_at.asc&limit=10")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .get()
                    .build()
            }
            if (code !in 200..299) return@withContext emptyList()
            val arr = JSONArray(text)
            buildList {
                for (i in 0 until arr.length()) {
                    add(parseCommand(arr.getJSONObject(i)))
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    suspend fun updateCommandStatus(commandId: Long, status: String, errorMessage: String? = null) {
        try {
            val payload = JSONObject().put("status", status)
            if (errorMessage != null) payload.put("error_message", errorMessage)
            executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_commands?id=eq.$commandId")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .patch(payload.toString().toRequestBody(jsonMedia))
                    .build()
            }
        } catch (_: Exception) {
        }
    }

    suspend fun findLatestCallLogForCommand(commandId: Long): Long? = withContext(Dispatchers.IO) {
        try {
            val (code, text) = executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_logs?command_id=eq.$commandId&select=id&limit=1")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .get()
                    .build()
            }
            if (code in 200..299) {
                val arr = JSONArray(text)
                if (arr.length() > 0) return@withContext arr.getJSONObject(0).getLong("id")
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    suspend fun lookupLeadByPhone(normalizedNumber: String): MatchedLeadDto? = withContext(Dispatchers.IO) {
        val clean = normalizedNumber.trim()
        if (clean.isBlank()) return@withContext null
        try {
            val encoded = java.net.URLEncoder.encode(clean, "UTF-8")
            val (code, text) = executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/leads?number=eq.$encoded&select=id,name,coaching_center,school,grade,group_name,call_status,attempts&order=attempts.desc,id.desc&limit=1")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .get()
                    .build()
            }
            if (code in 200..299) {
                val arr = JSONArray(text)
                if (arr.length() > 0) {
                    val o = arr.getJSONObject(0)
                    val meta = listOf(
                        o.optString("coaching_center", ""),
                        o.optString("school", ""),
                        o.optString("grade", ""),
                        o.optString("group_name", ""),
                    ).filter { it.isNotBlank() }.joinToString(" • ")
                    return@withContext MatchedLeadDto(
                        id = o.getLong("id"),
                        name = o.optString("name", "").ifBlank { clean },
                        meta = meta,
                        callStatus = o.optString("call_status", "Pending"),
                        attempts = o.optInt("attempts", 0),
                    )
                }
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    suspend fun createLocalCallLog(
        phoneNumber: String,
        leadName: String,
        simSlot: Int,
        state: String,
        leadId: Long? = null,
        direction: String = "outbound",
    ): Long? = withContext(Dispatchers.IO) {
        val uid = store.userId ?: return@withContext null
        try {
            val payload = JSONObject()
                .put("user_id", uid)
                .put("device_id", store.deviceId)
                .put("phone_number", phoneNumber)
                .put("lead_name", leadName)
                .put("sim_slot", simSlot)
                .put("state", state)
                .put("direction", direction)
            if (leadId != null) payload.put("lead_id", leadId)
            val (code, text) = executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_logs")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .addHeader("Prefer", "return=representation")
                    .post(payload.toString().toRequestBody(jsonMedia))
                    .build()
            }
            if (code in 200..299) {
                val arr = JSONArray(text)
                if (arr.length() > 0) return@withContext arr.getJSONObject(0).getLong("id")
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    suspend fun updateCallLogState(
        logId: Long,
        state: String,
        answeredAtIso: String? = null,
        endedAtIso: String? = null,
        durationSeconds: Int? = null,
    ) {
        try {
            val payload = JSONObject().put("state", state)
            if (answeredAtIso != null) payload.put("answered_at", answeredAtIso)
            if (endedAtIso != null) payload.put("ended_at", endedAtIso)
            if (durationSeconds != null) payload.put("duration_seconds", durationSeconds)
            executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_logs?id=eq.$logId")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .patch(payload.toString().toRequestBody(jsonMedia))
                    .build()
            }
        } catch (_: Exception) {
        }
    }

    suspend fun closeStaleOpenCallLogs(deviceId: String) {
        try {
            val nowIso = Instant.now().toString()
            val payload = JSONObject()
                .put("state", "disconnected")
                .put("ended_at", nowIso)
            executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_logs?device_id=eq.$deviceId&state=in.(initiating,dialing,ringing,active)")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .patch(payload.toString().toRequestBody(jsonMedia))
                    .build()
            }
        } catch (_: Exception) {
        }
    }

    suspend fun fetchRecentCallLogs(limit: Int = 30): List<CallLogDto> = withContext(Dispatchers.IO) {
        try {
            val (code, text) = executeAuthed { token ->
                Request.Builder()
                    .url("${store.supabaseUrl}/rest/v1/call_logs?select=id,phone_number,lead_name,sim_slot,state,duration_seconds,started_at&order=started_at.desc&limit=$limit")
                    .addHeader("apikey", store.supabaseKey)
                    .addHeader("Authorization", "Bearer $token")
                    .get()
                    .build()
            }
            if (code !in 200..299) return@withContext emptyList()
            val arr = JSONArray(text)
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.getJSONObject(i)
                    add(
                        CallLogDto(
                            id = o.getLong("id"),
                            phoneNumber = o.optString("phone_number", ""),
                            leadName = o.optString("lead_name", ""),
                            simSlot = o.optInt("sim_slot", 0),
                            state = o.optString("state", "disconnected"),
                            durationSeconds = o.optInt("duration_seconds", 0),
                            startedAt = o.optString("started_at", ""),
                        )
                    )
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Open a Phoenix Realtime WebSocket subscribed to public.call_commands inserts for this device.
     */
    fun openCommandsRealtime(
        deviceId: String,
        onConnected: () -> Unit,
        onCommandInsert: (CallCommandDto) -> Unit,
        onDisconnected: (String) -> Unit,
    ): WebSocket {
        val token = store.accessToken.orEmpty()
        val wsBase = store.supabaseUrl
            .replace("https://", "wss://")
            .replace("http://", "ws://")
        val url = "$wsBase/realtime/v1/websocket?apikey=${store.supabaseKey}&vsn=1.0.0"

        val req = Request.Builder().url(url).build()
        return httpClient.newWebSocket(
            req,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    val join = JSONObject()
                        .put("topic", "realtime:public:call_commands:device_$deviceId")
                        .put("event", "phx_join")
                        .put(
                            "payload",
                            JSONObject()
                                .put(
                                    "config",
                                    JSONObject().put(
                                        "postgres_changes",
                                        JSONArray().put(
                                            JSONObject()
                                                .put("event", "INSERT")
                                                .put("schema", "public")
                                                .put("table", "call_commands")
                                                .put("filter", "device_id=eq.$deviceId")
                                        )
                                    )
                                )
                                .put("access_token", token)
                        )
                        .put("ref", "1")
                    webSocket.send(join.toString())
                    onConnected()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    try {
                        val msg = JSONObject(text)
                        val event = msg.optString("event", "")
                        if (event == "postgres_changes") {
                            val data = msg.optJSONObject("payload")?.optJSONObject("data")
                            val record = data?.optJSONObject("record")
                            if (record != null) {
                                onCommandInsert(parseCommand(record))
                            }
                        }
                    } catch (_: Exception) {
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    onDisconnected(t.message ?: "WebSocket failure")
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    onDisconnected(reason.ifBlank { "Closed ($code)" })
                }
            }
        )
    }

    fun sendPhoenixHeartbeat(ws: WebSocket?, refCounter: Int) {
        ws ?: return
        val hb = JSONObject()
            .put("topic", "phoenix")
            .put("event", "heartbeat")
            .put("payload", JSONObject())
            .put("ref", refCounter.toString())
        ws.send(hb.toString())
    }

    private fun parseCommand(o: JSONObject): CallCommandDto {
        val payloadObj = o.optJSONObject("payload")
        val logIdFromPayload = if (payloadObj != null && !payloadObj.isNull("call_log_id")) {
            payloadObj.optLong("call_log_id").takeIf { it > 0L }
        } else null
        val speakerOn = payloadObj?.optBoolean("speaker", false) == true
        return CallCommandDto(
            id = o.getLong("id"),
            command = o.optString("command", ""),
            phoneNumber = o.optString("phone_number", ""),
            leadId = if (o.isNull("lead_id")) null else o.optLong("lead_id"),
            leadName = o.optString("lead_name", ""),
            leadMeta = o.optString("lead_meta", ""),
            simSlot = o.optInt("sim_slot", 0),
            status = o.optString("status", "pending"),
            callLogId = logIdFromPayload,
            createdAt = o.optString("created_at", ""),
            speakerOn = speakerOn,
        )
    }

    private fun parseError(body: String, code: Int): String {
        return try {
            val j = JSONObject(body)
            j.optString("msg")
                .ifBlank { j.optString("error_description") }
                .ifBlank { j.optString("message") }
                .ifBlank { "HTTP $code" }
        } catch (_: Exception) {
            body.ifBlank { "HTTP $code" }
        }
    }
}
