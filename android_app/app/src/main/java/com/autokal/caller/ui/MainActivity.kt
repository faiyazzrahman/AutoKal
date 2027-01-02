package com.autokal.caller.ui

import android.Manifest
import android.app.role.RoleManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.telecom.TelecomManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Backspace
import androidx.compose.material.icons.filled.BluetoothAudio
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Dialpad
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.Logout
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Security
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.autokal.caller.data.CallLogDto
import com.autokal.caller.data.SessionStore
import com.autokal.caller.data.SimSlotDto
import com.autokal.caller.data.SupabaseClient
import com.autokal.caller.service.AutoKalBridgeService
import com.autokal.caller.telecom.CallStateHolder
import com.autokal.caller.telecom.SimManager
import com.autokal.caller.ui.theme.AmberWarn
import com.autokal.caller.ui.theme.AutoKalTheme
import com.autokal.caller.ui.theme.BgDark
import com.autokal.caller.ui.theme.CardDark
import com.autokal.caller.ui.theme.CrimsonRed
import com.autokal.caller.ui.theme.EmeraldGreen
import com.autokal.caller.ui.theme.IndigoAccent
import com.autokal.caller.ui.theme.SurfaceDark
import com.autokal.caller.ui.theme.TextMuted
import com.autokal.caller.ui.theme.TextPrimary
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val initialDialNumber = intent?.data?.schemeSpecificPart.orEmpty()

        setContent {
            AutoKalTheme {
                AutoKalRoot(initialDialNumber = initialDialNumber)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AutoKalRoot(initialDialNumber: String) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val store = remember { SessionStore(context) }
    val supabase = remember { SupabaseClient(store) }

    var loggedIn by remember { mutableStateOf(store.isLoggedIn) }
    var selectedTab by remember { mutableIntStateOf(if (initialDialNumber.isNotBlank()) 1 else 0) }
    var isDefaultDialer by remember { mutableStateOf(SimManager.isDefaultDialer(context)) }
    var simSlots by remember { mutableStateOf(SimManager.getActiveSimSlots(context)) }
    var selectedSim by remember { mutableIntStateOf(store.selectedSimSlot) }
    var autoRouteBluetooth by remember { mutableStateOf(store.autoRouteBluetooth) }
    var recentLogs by remember { mutableStateOf<List<CallLogDto>>(emptyList()) }
    var dialInput by remember { mutableStateOf(initialDialNumber) }
    var feedbackMsg by remember { mutableStateOf<String?>(null) }

    val requiredPerms = remember {
        buildList {
            add(Manifest.permission.CALL_PHONE)
            add(Manifest.permission.READ_PHONE_STATE)
            add(Manifest.permission.ANSWER_PHONE_CALLS)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                add(Manifest.permission.READ_PHONE_NUMBERS)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                add(Manifest.permission.BLUETOOTH_CONNECT)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }.toTypedArray()
    }

    var permsGranted by remember {
        mutableStateOf(
            requiredPerms.all {
                ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED
            }
        )
    }

    val permLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { result ->
        permsGranted = result.values.all { it }
        simSlots = SimManager.getActiveSimSlots(context)
    }

    val dialerRoleLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        isDefaultDialer = SimManager.isDefaultDialer(context)
    }

    fun requestDefaultDialer() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val rm = context.getSystemService(RoleManager::class.java)
            if (rm != null && rm.isRoleAvailable(RoleManager.ROLE_DIALER) && !rm.isRoleHeld(RoleManager.ROLE_DIALER)) {
                dialerRoleLauncher.launch(rm.createRequestRoleIntent(RoleManager.ROLE_DIALER))
            }
        } else {
            @Suppress("DEPRECATION")
            val intent = Intent(TelecomManager.ACTION_CHANGE_DEFAULT_DIALER).apply {
                putExtra(TelecomManager.EXTRA_CHANGE_DEFAULT_DIALER_PACKAGE_NAME, context.packageName)
            }
            dialerRoleLauncher.launch(intent)
        }
    }

    LaunchedEffect(loggedIn) {
        if (loggedIn) {
            AutoKalBridgeService.start(context)
            simSlots = SimManager.getActiveSimSlots(context)
            recentLogs = supabase.fetchRecentCallLogs()
        }
    }

    if (!loggedIn) {
        LoginScreen(
            store = store,
            onLogin = { email, pass, onDone ->
                scope.launch {
                    val res = supabase.login(email, pass)
                    res.onSuccess {
                        loggedIn = true
                        onDone(null)
                    }.onFailure { err ->
                        onDone(err.message ?: "Sign in failed")
                    }
                }
            }
        )
        return
    }

    val bridge by CallStateHolder.bridge.collectAsState()
    val callState by CallStateHolder.call.collectAsState()

    Scaffold(
        containerColor = BgDark,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = SurfaceDark,
                    titleContentColor = TextPrimary,
                ),
                title = {
                    Column {
                        Text("AutoKal Caller", fontWeight = FontWeight.Bold, fontSize = 18.sp)
                        Text(
                            text = "${store.userEmail.orEmpty()} • ${bridge.statusText}",
                            color = if (bridge.realtimeConnected) EmeraldGreen else AmberWarn,
                            fontSize = 11.sp,
                        )
                    }
                },
                actions = {
                    if (callState.inCall) {
                        OutlinedButton(
                            onClick = {
                                context.startActivity(Intent(context, InCallActivity::class.java))
                            },
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Text("In Call", color = EmeraldGreen, fontSize = 12.sp)
                        }
                    }
                    IconButton(onClick = {
                        AutoKalBridgeService.stop(context)
                        store.clearSession()
                        loggedIn = false
                    }) {
                        Icon(Icons.Default.Logout, contentDescription = "Sign Out", tint = TextMuted)
                    }
                }
            )
        },
        bottomBar = {
            NavigationBar(containerColor = SurfaceDark) {
                NavigationBarItem(
                    selected = selectedTab == 0,
                    onClick = {
                        selectedTab = 0
                        isDefaultDialer = SimManager.isDefaultDialer(context)
                        simSlots = SimManager.getActiveSimSlots(context)
                    },
                    icon = { Icon(Icons.Default.Link, contentDescription = "Bridge") },
                    label = { Text("Bridge") },
                )
                NavigationBarItem(
                    selected = selectedTab == 1,
                    onClick = { selectedTab = 1 },
                    icon = { Icon(Icons.Default.Dialpad, contentDescription = "Dialpad") },
                    label = { Text("Dialpad") },
                )
                NavigationBarItem(
                    selected = selectedTab == 2,
                    onClick = {
                        selectedTab = 2
                        scope.launch { recentLogs = supabase.fetchRecentCallLogs() }
                    },
                    icon = { Icon(Icons.Default.History, contentDescription = "Recents") },
                    label = { Text("Recents") },
                )
            }
        }
    ) { padding ->
        Box(modifier = Modifier.fillMaxSize().padding(padding)) {
            when (selectedTab) {
                0 -> BridgeTab(
                    deviceName = store.deviceName,
                    isDefaultDialer = isDefaultDialer,
                    permsGranted = permsGranted,
                    simSlots = simSlots,
                    selectedSim = selectedSim,
                    autoRouteBluetooth = autoRouteBluetooth,
                    bridgeRunning = bridge.serviceRunning,
                    realtimeConnected = bridge.realtimeConnected,
                    lastHeartbeat = bridge.lastHeartbeatText,
                    events = bridge.recentEvents,
                    onRequestPerms = { permLauncher.launch(requiredPerms) },
                    onRequestDefaultDialer = { requestDefaultDialer() },
                    onSelectSim = { slot ->
                        selectedSim = slot
                        store.selectedSimSlot = slot
                    },
                    onToggleAutoRouteBluetooth = { enabled ->
                        autoRouteBluetooth = enabled
                        store.autoRouteBluetooth = enabled
                    },
                    onToggleBridge = {
                        if (bridge.serviceRunning) AutoKalBridgeService.stop(context)
                        else AutoKalBridgeService.start(context)
                    },
                )

                1 -> DialpadTab(
                    input = dialInput,
                    onInputChange = { dialInput = it },
                    simSlots = simSlots,
                    selectedSim = selectedSim,
                    onSelectSim = { slot ->
                        selectedSim = slot
                        store.selectedSimSlot = slot
                    },
                    feedback = feedbackMsg,
                    onCall = {
                        if (dialInput.isNotBlank()) {
                            CallStateHolder.setPendingOutboundContext(
                                callLogId = null,
                                leadId = null,
                                leadName = dialInput,
                                leadMeta = "Direct Dial",
                                phoneNumber = dialInput,
                                simSlot = selectedSim,
                            )
                            val res = SimManager.placeCall(context, dialInput, selectedSim)
                            feedbackMsg = res.exceptionOrNull()?.message
                        }
                    },
                )

                2 -> RecentsTab(
                    logs = recentLogs,
                    onRefresh = { scope.launch { recentLogs = supabase.fetchRecentCallLogs() } },
                    onDialNumber = { num ->
                        dialInput = num
                        selectedTab = 1
                    },
                )
            }
        }
    }
}

@Composable
private fun LoginScreen(
    store: SessionStore,
    onLogin: (String, String, (String?) -> Unit) -> Unit,
) {
    var email by remember { mutableStateOf(store.userEmail.orEmpty()) }
    var password by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(BgDark)
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .size(64.dp)
                .clip(RoundedCornerShape(18.dp))
                .background(IndigoAccent),
            contentAlignment = Alignment.Center,
        ) {
            Text("AK", color = Color.White, fontWeight = FontWeight.ExtraBold, fontSize = 24.sp)
        }
        Spacer(Modifier.height(14.dp))
        Text("AutoKal SIM Caller", color = TextPrimary, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        Text(
            "Sign in with your AutoKal account to pair this phone with your Windows interface over the internet.",
            color = TextMuted,
            fontSize = 13.sp,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(top = 6.dp, bottom = 22.dp),
        )

        Card(
            colors = CardDefaults.cardColors(containerColor = SurfaceDark),
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                OutlinedTextField(
                    value = email,
                    onValueChange = { email = it },
                    label = { Text("Email") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("Password") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (!error.isNullOrBlank()) {
                    Text(error!!, color = CrimsonRed, fontSize = 12.sp)
                }
                Button(
                    onClick = {
                        busy = true
                        error = null
                        onLogin(email, password) { err ->
                            busy = false
                            error = err
                        }
                    },
                    enabled = !busy && email.isNotBlank() && password.length >= 6,
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                ) {
                    Text(if (busy) "Signing in…" else "Sign In & Pair Phone")
                }
            }
        }
    }
}

@Composable
private fun BridgeTab(
    deviceName: String,
    isDefaultDialer: Boolean,
    permsGranted: Boolean,
    simSlots: List<SimSlotDto>,
    selectedSim: Int,
    autoRouteBluetooth: Boolean,
    bridgeRunning: Boolean,
    realtimeConnected: Boolean,
    lastHeartbeat: String,
    events: List<String>,
    onRequestPerms: () -> Unit,
    onRequestDefaultDialer: () -> Unit,
    onSelectSim: (Int) -> Unit,
    onToggleAutoRouteBluetooth: (Boolean) -> Unit,
    onToggleBridge: () -> Unit,
) {
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            Card(colors = CardDefaults.cardColors(containerColor = CardDark), shape = RoundedCornerShape(14.dp)) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                        Column {
                            Text(deviceName, color = TextPrimary, fontWeight = FontWeight.Bold, fontSize = 16.sp)
                            Text("Last sync: $lastHeartbeat", color = TextMuted, fontSize = 12.sp)
                        }
                        Surface(
                            color = if (realtimeConnected) EmeraldGreen.copy(alpha = 0.2f) else AmberWarn.copy(alpha = 0.2f),
                            shape = RoundedCornerShape(999.dp),
                        ) {
                            Text(
                                text = if (realtimeConnected) "LIVE" else if (bridgeRunning) "SYNCING" else "OFFLINE",
                                color = if (realtimeConnected) EmeraldGreen else AmberWarn,
                                fontWeight = FontWeight.Bold,
                                fontSize = 11.sp,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                            )
                        }
                    }
                    Button(
                        onClick = onToggleBridge,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (bridgeRunning) CrimsonRed else EmeraldGreen
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(if (bridgeRunning) "Stop Background Bridge" else "Start Background Bridge")
                    }
                }
            }
        }

        if (!isDefaultDialer) {
            item {
                Card(colors = CardDefaults.cardColors(containerColor = IndigoAccent.copy(alpha = 0.18f)), shape = RoundedCornerShape(14.dp)) {
                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Default.Security, contentDescription = null, tint = IndigoAccent)
                            Spacer(Modifier.width(8.dp))
                            Text("Set as Default Caller App", color = TextPrimary, fontWeight = FontWeight.Bold)
                        }
                        Text(
                            "Recommended for 100% reliable remote End Call, Mute, Speaker, Dual-SIM routing, and live call timer sync.",
                            color = TextMuted,
                            fontSize = 12.5.sp,
                        )
                        Button(onClick = onRequestDefaultDialer, modifier = Modifier.fillMaxWidth()) {
                            Text("Enable Default Caller Role")
                        }
                    }
                }
            }
        }

        if (!permsGranted) {
            item {
                Card(colors = CardDefaults.cardColors(containerColor = AmberWarn.copy(alpha = 0.14f)), shape = RoundedCornerShape(14.dp)) {
                    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Phone Permissions Required", color = AmberWarn, fontWeight = FontWeight.Bold)
                        Text("Grant Call Phone, Phone State, Answer Calls, and Notifications so Windows can dial via your SIM.", color = TextMuted, fontSize = 12.5.sp)
                        Button(onClick = onRequestPerms, modifier = Modifier.fillMaxWidth()) {
                            Text("Grant Permissions")
                        }
                    }
                }
            }
        }

        item {
            Card(colors = CardDefaults.cardColors(containerColor = CardDark), shape = RoundedCornerShape(14.dp)) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Detected SIM Cards", color = TextPrimary, fontWeight = FontWeight.Bold)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        simSlots.forEach { sim ->
                            FilterChip(
                                selected = selectedSim == sim.slot,
                                onClick = { onSelectSim(sim.slot) },
                                label = { Text("SIM ${sim.slot + 1}: ${sim.carrier}") },
                            )
                        }
                    }
                }
            }
        }

        item {
            Card(colors = CardDefaults.cardColors(containerColor = CardDark), shape = RoundedCornerShape(14.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.weight(1f).padding(end = 12.dp),
                    ) {
                        Icon(Icons.Default.BluetoothAudio, contentDescription = null, tint = IndigoAccent)
                        Spacer(Modifier.width(10.dp))
                        Column {
                            Text("Auto-Route Calls to PC / Bluetooth", color = TextPrimary, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                            Text(
                                "Routes calls straight to your linked PC (Phone Link) or BT headset when connected. Uses phone earpiece normally when not connected.",
                                color = TextMuted,
                                fontSize = 11.5.sp,
                            )
                        }
                    }
                    Switch(
                        checked = autoRouteBluetooth,
                        onCheckedChange = onToggleAutoRouteBluetooth,
                    )
                }
            }
        }

        item {
            Text("Live Activity Feed", color = TextMuted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
        }

        if (events.isEmpty()) {
            item {
                Text("Waiting for calls or commands from AutoKal Windows…", color = TextMuted, fontSize = 12.5.sp)
            }
        } else {
            items(events) { ev ->
                Text(ev, color = TextPrimary, fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun DialpadTab(
    input: String,
    onInputChange: (String) -> Unit,
    simSlots: List<SimSlotDto>,
    selectedSim: Int,
    onSelectSim: (Int) -> Unit,
    feedback: String?,
    onCall: () -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxSize().padding(20.dp),
        verticalArrangement = Arrangement.SpaceBetween,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                simSlots.forEach { sim ->
                    FilterChip(
                        selected = selectedSim == sim.slot,
                        onClick = { onSelectSim(sim.slot) },
                        label = { Text("SIM ${sim.slot + 1}: ${sim.carrier}") },
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
            Text(
                text = input.ifBlank { "Enter phone number" },
                color = if (input.isBlank()) TextMuted else TextPrimary,
                fontSize = 28.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
            )
            if (!feedback.isNullOrBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(feedback, color = CrimsonRed, fontSize = 12.sp)
            }
        }

        val rows = listOf(
            listOf("1", "2", "3"),
            listOf("4", "5", "6"),
            listOf("7", "8", "9"),
            listOf("*", "0", "#"),
        )
        Column(verticalArrangement = Arrangement.spacedBy(14.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            rows.forEach { row ->
                Row(horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                    row.forEach { digit ->
                        Box(
                            modifier = Modifier
                                .size(70.dp)
                                .clip(CircleShape)
                                .background(CardDark)
                                .clickable { onInputChange(input + digit) },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(digit, color = TextPrimary, fontSize = 24.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(28.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(52.dp)
                    .clip(CircleShape)
                    .background(CardDark)
                    .clickable { onInputChange(input + "+") },
                contentAlignment = Alignment.Center,
            ) {
                Text("+", color = TextPrimary, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            }
            Box(
                modifier = Modifier
                    .size(72.dp)
                    .clip(CircleShape)
                    .background(EmeraldGreen)
                    .clickable { onCall() },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Default.Call, contentDescription = "Call", tint = Color.White, modifier = Modifier.size(32.dp))
            }
            Box(
                modifier = Modifier
                    .size(52.dp)
                    .clip(CircleShape)
                    .background(CardDark)
                    .clickable { if (input.isNotEmpty()) onInputChange(input.dropLast(1)) },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Default.Backspace, contentDescription = "Delete", tint = TextPrimary)
            }
        }
    }
}

@Composable
private fun RecentsTab(
    logs: List<CallLogDto>,
    onRefresh: () -> Unit,
    onDialNumber: (String) -> Unit,
) {
    Column(modifier = Modifier.fillMaxSize().padding(16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Recent AutoKal Calls", color = TextPrimary, fontWeight = FontWeight.Bold, fontSize = 16.sp)
            IconButton(onClick = onRefresh) {
                Icon(Icons.Default.Refresh, contentDescription = "Refresh", tint = TextMuted)
            }
        }
        Spacer(Modifier.height(8.dp))
        if (logs.isEmpty()) {
            Text("No calls recorded yet.", color = TextMuted, fontSize = 13.sp)
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(logs) { log ->
                    Card(
                        colors = CardDefaults.cardColors(containerColor = CardDark),
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth().clickable { onDialNumber(log.phoneNumber) },
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column {
                                Text(log.leadName.ifBlank { log.phoneNumber }, color = TextPrimary, fontWeight = FontWeight.SemiBold)
                                Text(
                                    "${log.phoneNumber} • SIM ${log.simSlot + 1} • ${log.state.uppercase()}",
                                    color = TextMuted,
                                    fontSize = 12.sp,
                                )
                            }
                            Text(
                                text = "%02d:%02d".format(log.durationSeconds / 60, log.durationSeconds % 60),
                                color = EmeraldGreen,
                                fontWeight = FontWeight.Bold,
                            )
                        }
                    }
                }
            }
        }
    }
}
