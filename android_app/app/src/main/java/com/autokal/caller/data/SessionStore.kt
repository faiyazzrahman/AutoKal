package com.autokal.caller.data

import android.content.Context
import android.os.Build
import com.autokal.caller.BuildConfig
import java.util.UUID

class SessionStore(context: Context) {
    private val prefs = context.getSharedPreferences("autokal_session", Context.MODE_PRIVATE)

    var supabaseUrl: String
        get() = prefs.getString("supabase_url", BuildConfig.SUPABASE_URL)?.trim()?.trimEnd('/')
            ?: BuildConfig.SUPABASE_URL
        set(value) = prefs.edit().putString("supabase_url", value.trim().trimEnd('/')).apply()

    var supabaseKey: String
        get() = prefs.getString("supabase_key", BuildConfig.SUPABASE_PUBLISHABLE_KEY)?.trim()
            ?: BuildConfig.SUPABASE_PUBLISHABLE_KEY
        set(value) = prefs.edit().putString("supabase_key", value.trim()).apply()

    var accessToken: String?
        get() = prefs.getString("access_token", null)
        set(value) = prefs.edit().putString("access_token", value).apply()

    var refreshToken: String?
        get() = prefs.getString("refresh_token", null)
        set(value) = prefs.edit().putString("refresh_token", value).apply()

    var userId: String?
        get() = prefs.getString("user_id", null)
        set(value) = prefs.edit().putString("user_id", value).apply()

    var userEmail: String?
        get() = prefs.getString("user_email", null)
        set(value) = prefs.edit().putString("user_email", value).apply()

    var deviceId: String?
        get() = prefs.getString("device_id", null)
        set(value) = prefs.edit().putString("device_id", value).apply()

    var selectedSimSlot: Int
        get() = prefs.getInt("selected_sim_slot", 0)
        set(value) = prefs.edit().putInt("selected_sim_slot", value).apply()

    /** Auto-route active calls to connected Bluetooth HFP (Windows Phone Link / PC / Headset) when available. */
    var autoRouteBluetooth: Boolean
        get() = prefs.getBoolean("auto_route_bluetooth", true)
        set(value) = prefs.edit().putBoolean("auto_route_bluetooth", value).apply()

    val deviceKey: String
        get() {
            var key = prefs.getString("device_key", null)
            if (key.isNullOrBlank()) {
                key = UUID.randomUUID().toString()
                prefs.edit().putString("device_key", key).apply()
            }
            return key
        }

    val deviceName: String
        get() = "${Build.MANUFACTURER.replaceFirstChar { it.uppercase() }} ${Build.MODEL}"

    val isLoggedIn: Boolean
        get() = !accessToken.isNullOrBlank() && !userId.isNullOrBlank()

    fun saveLogin(token: String, refresh: String?, uid: String, email: String) {
        prefs.edit()
            .putString("access_token", token)
            .putString("refresh_token", refresh)
            .putString("user_id", uid)
            .putString("user_email", email)
            .apply()
    }

    fun clearSession() {
        prefs.edit()
            .remove("access_token")
            .remove("refresh_token")
            .remove("user_id")
            .remove("user_email")
            .remove("device_id")
            .apply()
    }
}
