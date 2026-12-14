package com.autokal.caller.telecom

import android.Manifest
import android.annotation.SuppressLint
import android.app.role.RoleManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.telecom.PhoneAccountHandle
import android.telecom.TelecomManager
import android.telephony.SubscriptionManager
import androidx.core.content.ContextCompat
import com.autokal.caller.data.SimSlotDto

object SimManager {

    fun isDefaultDialer(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val rm = context.getSystemService(RoleManager::class.java)
            rm?.isRoleHeld(RoleManager.ROLE_DIALER) == true
        } else {
            val tm = context.getSystemService(TelecomManager::class.java)
            tm?.defaultDialerPackage == context.packageName
        }
    }

    fun getBatteryLevel(context: Context): Int? {
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            ?: return null
        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (level < 0 || scale <= 0) return null
        return ((level * 100f) / scale).toInt().coerceIn(0, 100)
    }

    @SuppressLint("MissingPermission")
    fun getActiveSimSlots(context: Context): List<SimSlotDto> {
        val hasPhoneState = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasPhoneState) {
            return listOf(SimSlotDto(slot = 0, subscriptionId = -1, carrier = "SIM 1"))
        }
        return try {
            val sm = context.getSystemService(SubscriptionManager::class.java)
            val list = sm?.activeSubscriptionInfoList.orEmpty()
            if (list.isEmpty()) {
                listOf(SimSlotDto(slot = 0, subscriptionId = -1, carrier = "SIM 1"))
            } else {
                list.sortedBy { it.simSlotIndex }.map { info ->
                    SimSlotDto(
                        slot = info.simSlotIndex.coerceAtLeast(0),
                        subscriptionId = info.subscriptionId,
                        carrier = info.carrierName?.toString()?.ifBlank { "SIM ${info.simSlotIndex + 1}" }
                            ?: "SIM ${info.simSlotIndex + 1}",
                        number = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            runCatching { sm.getPhoneNumber(info.subscriptionId) }.getOrDefault("")
                        } else {
                            @Suppress("DEPRECATION")
                            info.number.orEmpty()
                        }
                    )
                }
            }
        } catch (_: Exception) {
            listOf(SimSlotDto(slot = 0, subscriptionId = -1, carrier = "SIM 1"))
        }
    }

    @SuppressLint("MissingPermission")
    fun getPhoneAccountForSlot(context: Context, simSlot: Int): PhoneAccountHandle? {
        val hasPhoneState = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.READ_PHONE_STATE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasPhoneState) return null
        return try {
            val tm = context.getSystemService(TelecomManager::class.java) ?: return null
            val accounts = tm.callCapablePhoneAccounts
            if (accounts.isEmpty()) return null

            // Match by SubscriptionInfo (iccId / subscriptionId) for reliable Dual-SIM routing on MIUI/Samsung
            val sm = context.getSystemService(SubscriptionManager::class.java)
            val targetSub = sm?.activeSubscriptionInfoList?.firstOrNull { it.simSlotIndex == simSlot }
            if (targetSub != null) {
                val subIdStr = targetSub.subscriptionId.toString()
                val iccId = targetSub.iccId.orEmpty()
                val matched = accounts.firstOrNull { handle ->
                    val hid = handle.id.orEmpty()
                    hid == subIdStr || (iccId.isNotBlank() && hid.contains(iccId, ignoreCase = true))
                }
                if (matched != null) return matched
            }
            if (simSlot in accounts.indices) accounts[simSlot] else accounts.first()
        } catch (_: Exception) {
            null
        }
    }

    @SuppressLint("MissingPermission")
    fun placeCall(context: Context, phoneNumber: String, simSlot: Int): Result<Unit> {
        val hasCall = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.CALL_PHONE
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasCall) {
            return Result.failure(SecurityException("CALL_PHONE permission not granted"))
        }
        val clean = phoneNumber.trim()
        if (clean.isEmpty()) {
            return Result.failure(IllegalArgumentException("Empty phone number"))
        }
        return try {
            val uri = Uri.fromParts("tel", clean, null)
            val tm = context.getSystemService(TelecomManager::class.java)
            val handle = getPhoneAccountForSlot(context, simSlot)
            if (tm != null) {
                val extras = Bundle()
                if (handle != null) {
                    extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
                }
                tm.placeCall(uri, extras)
            } else {
                val intent = Intent(Intent.ACTION_CALL, uri).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    if (handle != null) {
                        putExtra(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, handle)
                    }
                }
                context.startActivity(intent)
            }
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    @SuppressLint("MissingPermission")
    fun endCall(context: Context): Result<Unit> {
        // 1. Guaranteed path via active InCallService (Default Dialer)
        if (AutoKalInCallService.endCurrentCall()) {
            return Result.success(Unit)
        }
        // 2. Fallback path via TelecomManager.endCall() (Android 9+ with ANSWER_PHONE_CALLS)
        val hasAnswer = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ANSWER_PHONE_CALLS
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasAnswer) {
            return Result.failure(
                SecurityException("Set AutoKal as Default Caller App or grant Answer Phone Calls permission")
            )
        }
        return try {
            val tm = context.getSystemService(TelecomManager::class.java)
            @Suppress("DEPRECATION")
            val ended = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                tm?.endCall() == true
            } else {
                false
            }
            if (ended) Result.success(Unit)
            else Result.failure(IllegalStateException("No active call to end (or OEM requires Default Caller role)"))
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    fun normalizePhoneBD(raw: String): String {
        val cleaned = raw.replace(Regex("[\\s\\-().]"), "")
        return when {
            cleaned.startsWith("+880") && cleaned.length >= 14 -> "0" + cleaned.substring(4)
            cleaned.startsWith("880") && cleaned.length == 13 -> "0" + cleaned.substring(3)
            cleaned.startsWith("1") && cleaned.length == 10 && cleaned.all { it.isDigit() } -> "0$cleaned"
            else -> cleaned
        }
    }

    @SuppressLint("MissingPermission")
    fun answerCall(context: Context, enableSpeaker: Boolean = false): Result<Unit> {
        if (AutoKalInCallService.answerIncomingCall(enableSpeaker)) {
            return Result.success(Unit)
        }
        val hasAnswer = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ANSWER_PHONE_CALLS
        ) == PackageManager.PERMISSION_GRANTED
        if (!hasAnswer) {
            return Result.failure(SecurityException("ANSWER_PHONE_CALLS permission not granted"))
        }
        return try {
            val tm = context.getSystemService(TelecomManager::class.java)
            @Suppress("DEPRECATION")
            tm?.acceptRingingCall()
            if (enableSpeaker) toggleSpeakerFallback(context, true)
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    @SuppressLint("MissingPermission")
    fun rejectCall(context: Context): Result<Unit> {
        if (AutoKalInCallService.rejectIncomingCall()) {
            return Result.success(Unit)
        }
        return endCall(context)
    }

    fun toggleSpeakerFallback(context: Context, enable: Boolean) {
        if (!AutoKalInCallService.setSpeakerEnabled(enable)) {
            runCatching {
                val am = context.getSystemService(AudioManager::class.java)
                @Suppress("DEPRECATION")
                am?.isSpeakerphoneOn = enable
            }
        }
    }

    fun toggleMuteFallback(context: Context, mute: Boolean) {
        if (!AutoKalInCallService.setCallMuted(mute)) {
            runCatching {
                val am = context.getSystemService(AudioManager::class.java)
                am?.isMicrophoneMute = mute
            }
        }
    }
}
