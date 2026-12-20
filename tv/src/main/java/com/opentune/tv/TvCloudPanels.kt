package com.opentune.tv

import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.opentune.data.cloud.CloudConnect
import com.opentune.data.cloud.CloudConnectStatus
import com.opentune.data.cloud.CloudDeviceCodeStart
import com.opentune.data.cloud.CloudProxy
import com.opentune.data.cloud.CloudProxyMode
import com.opentune.data.cloud.CloudStore
import com.opentune.data.cloud.CloudSync
import com.opentune.data.cloud.HeosPlayerInfo
import com.opentune.data.cloud.HeosVolumeController
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
private fun tvFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = TvColors.Text,
    unfocusedTextColor = TvColors.Text,
    focusedBorderColor = Color.White,
    unfocusedBorderColor = TvColors.TextDim.copy(alpha = 0.45f),
    focusedLabelColor = Color.White,
    unfocusedLabelColor = TvColors.TextDim,
    cursorColor = TvColors.Accent,
    focusedContainerColor = TvColors.Surface,
    unfocusedContainerColor = TvColors.Surface,
)

/**
 * D-pad friendly NepTune Cloud panel for Android TV:
 * supports passwordless 6-digit TV code sign-in, username/password login, Zero-Knowledge Vault
 * unlock/hydration, real-time sync, and Connect status.
 */
@Composable
fun TvCloudPanel(onClose: () -> Unit) {
    val cloud by CloudStore.state.collectAsState()
    val sync by CloudSync.state.collectAsState()
    val connect by CloudConnect.state.collectAsState()
    val proxyRoutingActive by CloudProxy.routingActive.collectAsState()
    val scope = rememberCoroutineScope()

    var serverUrl by rememberSaveable(cloud.serverUrl) { mutableStateOf(cloud.serverUrl.orEmpty()) }
    var usePasswordLogin by rememberSaveable { mutableStateOf(false) }
    var username by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var unlockPassword by remember { mutableStateOf("") }
    var statusMessage by remember { mutableStateOf<String?>(null) }
    var deviceCode by remember { mutableStateOf<CloudDeviceCodeStart?>(null) }
    var busy by remember { mutableStateOf(false) }

    // Automatically poll while a 6-digit TV code is active
    LaunchedEffect(deviceCode?.code, deviceCode?.pollToken) {
        val active = deviceCode ?: return@LaunchedEffect
        val intervalMs = (active.intervalSeconds.coerceIn(2, 10)) * 1000L
        while (!CloudStore.isAuthenticated) {
            delay(intervalMs)
            if (active.expiresAt > 0L && System.currentTimeMillis() >= active.expiresAt) {
                statusMessage = "Code expired. Request a new code."
                deviceCode = null
                break
            }
            val res = CloudStore.pollTvDeviceCode(serverUrl, active.code, active.pollToken)
            res.onSuccess { user ->
                if (user != null) {
                    statusMessage = "Signed in as ${user.displayName}!"
                    deviceCode = null
                }
            }.onFailure { err ->
                val msg = err.message.orEmpty()
                if (msg.contains("expired", ignoreCase = true) || msg.contains("consumed", ignoreCase = true)) {
                    statusMessage = msg
                    deviceCode = null
                }
            }
        }
    }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = TvSafe.Horizontal, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Text("NepTune Cloud", style = MaterialTheme.typography.headlineMedium)
                TvButton("Back", onClose)
            }
        }

        if (!cloud.authenticated) {
            val activeCode = deviceCode
            if (activeCode != null) {
                item {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .background(TvColors.Surface, RoundedCornerShape(20.dp))
                            .padding(28.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(48.dp),
                    ) {
                        if (activeCode.verificationUrl.isNotBlank()) {
                            Box(
                                Modifier
                                    .size(240.dp)
                                    .background(Color.White, RoundedCornerShape(20.dp))
                                    .padding(20.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                QrCode(activeCode.verificationUrl, Modifier.fillMaxSize())
                            }
                        }
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                            Text("Sign in from your phone", style = MaterialTheme.typography.titleLarge)
                            Text(
                                activeCode.formattedCode.ifBlank { activeCode.code },
                                style = MaterialTheme.typography.displayMedium.copy(
                                    fontWeight = FontWeight.Bold,
                                    letterSpacing = 6.sp,
                                ),
                                color = TvColors.Accent,
                            )
                            Text(
                                "On your phone, open Settings → NepTune Cloud → Sign in an Android TV and enter this 6-digit code.",
                                style = MaterialTheme.typography.bodyLarge,
                                color = TvColors.TextDim,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                TvButton("Cancel code", { deviceCode = null })
                                TvButton("Use password instead", { deviceCode = null; usePasswordLogin = true })
                            }
                        }
                    }
                }
            } else {
                item {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .background(TvColors.Surface, RoundedCornerShape(20.dp))
                            .padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        Text(
                            "Connect this TV to your NepTune Cloud server for encrypted account sync, library sync, and Spotify-style Connect.",
                            style = MaterialTheme.typography.bodyLarge,
                            color = TvColors.TextDim,
                        )
                        OutlinedTextField(
                            value = serverUrl,
                            onValueChange = { serverUrl = it },
                            label = { Text("Server URL") },
                            placeholder = { Text("https://api.example.com") },
                            singleLine = true,
                            colors = tvFieldColors(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        if (usePasswordLogin) {
                            OutlinedTextField(
                                value = username,
                                onValueChange = { username = it },
                                label = { Text("Username") },
                                singleLine = true,
                                colors = tvFieldColors(),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            OutlinedTextField(
                                value = password,
                                onValueChange = { password = it },
                                label = { Text("Password") },
                                singleLine = true,
                                colors = tvFieldColors(),
                                visualTransformation = PasswordVisualTransformation(),
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        statusMessage?.let { msg ->
                            Text(msg, style = MaterialTheme.typography.bodyMedium, color = TvColors.Accent)
                        }
                        cloud.error?.let { err ->
                            Text(err, style = MaterialTheme.typography.bodyMedium, color = Color(0xFFFF8A80))
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            if (!usePasswordLogin) {
                                TvButton(
                                    label = if (busy) "Starting…" else "Get 6-digit TV code",
                                    primary = true,
                                    onClick = {
                                        if (busy || serverUrl.isBlank()) return@TvButton
                                        busy = true
                                        statusMessage = null
                                        scope.launch {
                                            val res = CloudStore.startTvDeviceCode(serverUrl)
                                            busy = false
                                            res.onSuccess { started ->
                                                deviceCode = started
                                            }.onFailure { err ->
                                                statusMessage = err.message ?: "Could not reach server"
                                            }
                                        }
                                    },
                                )
                                TvButton("Sign in with password", { usePasswordLogin = true; statusMessage = null })
                            } else {
                                TvButton(
                                    label = if (cloud.busy) "Signing in…" else "Sign in & Unlock Vault",
                                    primary = true,
                                    onClick = {
                                        if (cloud.busy || serverUrl.isBlank() || username.isBlank() || password.isBlank()) return@TvButton
                                        statusMessage = null
                                        scope.launch {
                                            CloudStore.login(serverUrl, username, password).onSuccess { u ->
                                                password = ""
                                                statusMessage = "Signed in as ${u.displayName}"
                                            }.onFailure { err ->
                                                statusMessage = err.message ?: "Sign in failed"
                                            }
                                        }
                                    },
                                )
                                TvButton("Use 6-digit TV code", { usePasswordLogin = false; statusMessage = null })
                            }
                        }
                    }
                }
            }
        } else {
            // ---- Signed-in TV Dashboard ----
            item {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(TvColors.Surface, RoundedCornerShape(20.dp))
                        .padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    val connLabel = when (connect.status) {
                        CloudConnectStatus.CONNECTED -> "Connected (${connect.otherDevices.size} other device(s) online)"
                        CloudConnectStatus.CONNECTING -> "Connecting…"
                        CloudConnectStatus.DISCONNECTED -> "Disconnected"
                    }
                    Text(
                        "${cloud.user?.displayName ?: cloud.user?.username.orEmpty()} (@${cloud.user?.username.orEmpty()})",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    Text(
                        "Server: ${cloud.serverUrl.orEmpty()} · Device: ${cloud.deviceName}\nConnect: $connLabel · Sync cursor #${sync.cursor}",
                        style = MaterialTheme.typography.bodyMedium,
                        color = TvColors.TextDim,
                    )
                    statusMessage?.let { msg ->
                        Text(msg, style = MaterialTheme.typography.bodyMedium, color = TvColors.Accent)
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        if (connect.status != CloudConnectStatus.CONNECTED) {
                            TvButton("Reconnect", { CloudConnect.connect(forceTokenRefresh = true) }, primary = true)
                        }
                        TvButton(if (sync.syncing) "Syncing…" else "Sync now", {
                            scope.launch {
                                CloudSync.syncNow(fullSnapshot = true)
                                    .onSuccess { statusMessage = "Library & settings synced" }
                                    .onFailure { statusMessage = it.message ?: "Sync failed" }
                            }
                        })
                        TvButton("Sign out", {
                            scope.launch {
                                CloudStore.logout(allDevices = false)
                                statusMessage = "Signed out"
                            }
                        })
                    }
                }
            }

            // ---- Local Per-Device YouTube Cloud Proxy ----
            item {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(TvColors.Surface, RoundedCornerShape(20.dp))
                        .padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        "YouTube stream proxy (this TV)",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    val proxyStatus = when (cloud.proxyMode) {
                        CloudProxyMode.OFF -> "Off — direct connection only."
                        CloudProxyMode.AUTO -> if (proxyRoutingActive) {
                            "Auto · Fallback active — routing YouTube audio & video through your Cloud server."
                        } else {
                            "Auto · Direct first, switching to your Cloud server automatically if YouTube blocks this network."
                        }
                        CloudProxyMode.ON -> "Always on — routing all YouTube audio & video through your Cloud server."
                    }
                    Text(
                        proxyStatus,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (proxyRoutingActive) TvColors.Accent else TvColors.TextDim,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        for (mode in CloudProxyMode.entries) {
                            TvButton(
                                label = mode.label,
                                primary = cloud.proxyMode == mode,
                                onClick = {
                                    CloudStore.setProxyMode(mode)
                                    statusMessage = "YouTube stream proxy: ${mode.label}"
                                },
                            )
                        }
                    }
                }
            }

            // ---- Zero-Knowledge Vault on TV ----
            item {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(TvColors.Surface, RoundedCornerShape(20.dp))
                        .padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        if (cloud.vaultUnlocked) "Zero-Knowledge Vault · Unlocked" else "Zero-Knowledge Vault · Locked",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    if (!cloud.vaultUnlocked) {
                        Text(
                            "Enter your NepTune Cloud password once on this TV to decrypt your YouTube Music account and audio add-ons.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = TvColors.TextDim,
                        )
                        OutlinedTextField(
                            value = unlockPassword,
                            onValueChange = { unlockPassword = it },
                            label = { Text("Cloud password") },
                            singleLine = true,
                            colors = tvFieldColors(),
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        TvButton(
                            label = if (cloud.busy) "Unlocking…" else "Unlock Vault",
                            primary = true,
                            onClick = {
                                if (cloud.busy || unlockPassword.isBlank()) return@TvButton
                                scope.launch {
                                    CloudStore.unlockVault(unlockPassword)
                                        .onSuccess {
                                            unlockPassword = ""
                                            statusMessage = "Vault unlocked — YouTube Music & add-ons hydrated!"
                                        }
                                        .onFailure { err ->
                                            statusMessage = err.message ?: "Could not unlock vault"
                                        }
                                }
                            },
                        )
                    } else {
                        val v = cloud.vault
                        val ytm = v?.ytmAccounts?.accounts?.firstOrNull()?.let { it.email ?: it.name ?: "Connected" } ?: "None"
                        val addons = v?.addons?.items?.size ?: 0
                        Text(
                            "YouTube Music: $ytm · Audio add-ons: $addons",
                            style = MaterialTheme.typography.bodyMedium,
                            color = TvColors.TextDim,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            TvButton("Pull Vault", {
                                scope.launch {
                                    CloudStore.refreshVault()
                                        .onSuccess { statusMessage = "Pulled accounts & add-ons from Vault" }
                                        .onFailure { statusMessage = it.message ?: "Vault pull failed" }
                                }
                            }, primary = true)
                            TvButton("Lock Vault", { CloudStore.lockVault(); statusMessage = "Vault locked" })
                        }
                    }
                }
            }
        }
    }
}

/**
 * D-pad friendly HEOS AVR volume configuration panel for Android TV.
 * Routes NepTune Connect volume & mute commands directly to a Denon / Marantz receiver over LAN.
 */
@Composable
fun TvHeosPanel(onClose: () -> Unit) {
    val heos by HeosVolumeController.state.collectAsState()
    val cfg = heos.config
    val scope = rememberCoroutineScope()

    var scanning by remember { mutableStateOf(false) }
    var discovered by remember { mutableStateOf<List<HeosPlayerInfo>>(emptyList()) }
    var manualIp by rememberSaveable(cfg.host) { mutableStateOf(cfg.host) }
    var statusText by remember { mutableStateOf<String?>(null) }

    val capOptions = listOf(50, 60, 70, 75, 80, 85, 90, 100)
    val stepOptions = listOf(1, 2, 3, 5)

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = TvSafe.Horizontal, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Text("External volume (HEOS)", style = MaterialTheme.typography.headlineMedium)
                TvButton("Back", onClose)
            }
        }

        item {
            Text(
                "When enabled, volume changes sent to this TV via NepTune Connect (including your phone's physical volume buttons) control your Denon or Marantz HEOS receiver directly over LAN instead of the TV's internal volume.",
                style = MaterialTheme.typography.bodyLarge,
                color = TvColors.TextDim,
            )
        }

        if (cfg.isConfigured) {
            item {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .background(TvColors.Surface, RoundedCornerShape(20.dp))
                        .padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    val connBadge = when {
                        !cfg.enabled -> "Disabled (using TV volume)"
                        heos.connected -> "Connected · ${heos.protocol.label}"
                        else -> "Connecting…"
                    }
                    val volLine = heos.volume?.let { v ->
                        if (heos.muted) "Volume: $v / ${cfg.maxVolumeCap} (Muted)" else "Volume: $v / ${cfg.maxVolumeCap}"
                    } ?: "Volume: — (Cap ${cfg.maxVolumeCap})"
                    Text(cfg.name.ifBlank { "HEOS Receiver" }, style = MaterialTheme.typography.titleLarge)
                    Text(
                        "${cfg.model.ifBlank { "Denon / Marantz" }} · ${cfg.host} · $connBadge\n$volLine",
                        style = MaterialTheme.typography.bodyMedium,
                        color = TvColors.TextDim,
                    )
                    heos.lastError?.let { err ->
                        Text(err, style = MaterialTheme.typography.bodySmall, color = Color(0xFFFF8A80))
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        TvButton(
                            label = if (cfg.enabled) "Disable HEOS" else "Enable HEOS",
                            primary = !cfg.enabled,
                            onClick = { HeosVolumeController.setEnabled(!cfg.enabled) },
                        )
                        if (cfg.enabled) {
                            TvButton("Vol -", { HeosVolumeController.adjustVolume(-1) })
                            TvButton(if (heos.muted) "Unmute" else "Mute", { HeosVolumeController.toggleMute() })
                            TvButton("Vol +", { HeosVolumeController.adjustVolume(1) })
                        }
                        TvButton("Disconnect", { HeosVolumeController.clearReceiver(); statusText = "HEOS removed — back to TV volume" })
                    }
                }
            }

            item {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvButton(
                        label = "Max volume cap: ${cfg.maxVolumeCap}%",
                        onClick = {
                            val idx = capOptions.indexOf(cfg.maxVolumeCap)
                            val next = capOptions[(idx + 1) % capOptions.size]
                            HeosVolumeController.setMaxVolumeCap(next)
                        },
                    )
                    TvButton(
                        label = "Step size: ${cfg.stepSize}",
                        onClick = {
                            val idx = stepOptions.indexOf(cfg.stepSize)
                            val next = stepOptions[(idx + 1) % stepOptions.size]
                            HeosVolumeController.setStepSize(next)
                        },
                    )
                }
            }
        }

        item {
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(TvColors.Surface, RoundedCornerShape(20.dp))
                    .padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text("Find HEOS receiver", style = MaterialTheme.typography.titleLarge)
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    TvButton(
                        label = if (scanning) "Scanning LAN…" else "Scan network",
                        primary = !cfg.isConfigured,
                        onClick = {
                            if (scanning) return@TvButton
                            scanning = true
                            statusText = "Looking for Denon / Marantz HEOS receivers…"
                            scope.launch {
                                val list = HeosVolumeController.discoverReceivers()
                                discovered = list
                                scanning = false
                                statusText = if (list.isEmpty()) {
                                    "No HEOS receiver found via auto-discovery. Try entering its IP address below."
                                } else {
                                    "Found ${list.size} HEOS receiver(s). Select one below:"
                                }
                            }
                        },
                    )
                }

                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = manualIp,
                        onValueChange = { manualIp = it },
                        label = { Text("Receiver IP (optional)") },
                        placeholder = { Text("192.168.0.50") },
                        singleLine = true,
                        colors = tvFieldColors(),
                        modifier = Modifier.weight(1f),
                    )
                    TvButton(
                        label = "Connect IP",
                        onClick = {
                            if (manualIp.isBlank() || scanning) return@TvButton
                            scanning = true
                            statusText = "Probing $manualIp:1255…"
                            scope.launch {
                                val res = HeosVolumeController.probeHost(manualIp)
                                scanning = false
                                res.onSuccess { list ->
                                    discovered = list
                                    if (list.size == 1) {
                                        HeosVolumeController.configure(list.first(), enable = true)
                                        statusText = "Connected to ${list.first().name}!"
                                    } else if (list.isEmpty()) {
                                        statusText = "Connected to $manualIp, but no HEOS players were returned."
                                    } else {
                                        statusText = "Found ${list.size} players on $manualIp. Select one below:"
                                    }
                                }.onFailure { err ->
                                    statusText = "Could not connect to $manualIp:1255 (${err.message})"
                                }
                            }
                        },
                    )
                }

                statusText?.let { msg ->
                    Text(msg, style = MaterialTheme.typography.bodyMedium, color = TvColors.Accent)
                }

                discovered.forEach { player ->
                    TvSurface(
                        onClick = {
                            HeosVolumeController.configure(player, enable = true)
                            statusText = "Selected ${player.name} (${player.ip})"
                        },
                        shape = RoundedCornerShape(14.dp),
                        scale = 1.02f,
                        modifier = Modifier.fillMaxWidth(),
                    ) { _ ->
                        Row(Modifier.padding(horizontal = 20.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(player.name, style = MaterialTheme.typography.titleMedium)
                                Text(
                                    listOf(player.model, player.ip).filter { it.isNotBlank() }.joinToString(" · "),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = TvColors.TextDim,
                                )
                            }
                            Text(
                                if (cfg.pid == player.pid && cfg.enabled) "Active" else "Select",
                                style = MaterialTheme.typography.labelLarge,
                                color = TvColors.Accent,
                            )
                        }
                    }
                }
            }
        }
    }
}
