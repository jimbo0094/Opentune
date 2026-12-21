package com.opentune.ui.cloud

import android.content.ClipData
import android.content.ClipboardManager
import android.text.format.DateUtils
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Cloud
import androidx.compose.material.icons.rounded.CloudDone
import androidx.compose.material.icons.rounded.CloudDownload
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.LockOpen
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Smartphone
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.Tv
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.opentune.data.Pills
import com.opentune.data.cloud.CloudAuthStatus
import com.opentune.data.cloud.CloudClient
import com.opentune.data.cloud.CloudConnect
import com.opentune.data.cloud.CloudConnectDevice
import com.opentune.data.cloud.CloudConnectStatus
import com.opentune.data.cloud.CloudInvite
import com.opentune.data.cloud.CloudProxy
import com.opentune.data.cloud.CloudProxyMode
import com.opentune.data.cloud.CloudStore
import com.opentune.data.cloud.CloudSync
import com.opentune.ui.components.GroupCard
import com.opentune.ui.components.GroupLabel
import com.opentune.ui.components.PageHeader
import com.opentune.ui.components.PillSegmented
import com.opentune.ui.components.RowDivider
import com.opentune.ui.theme.Icon
import com.opentune.ui.theme.Text
import kotlinx.coroutines.launch

/**
 * Self-hosted NepTune Cloud setup, Zero-Knowledge Vault, real-time library sync,
 * NepTune Connect device switcher, TV device-code pairing, and admin invite management.
 */
@Composable
fun CloudScreen(
    contentPadding: PaddingValues,
    onBack: () -> Unit,
) {
    val cloud by CloudStore.state.collectAsState()
    val sync by CloudSync.state.collectAsState()
    val connect by CloudConnect.state.collectAsState()
    val proxyRoutingActive by CloudProxy.routingActive.collectAsState()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    var serverUrl by rememberSaveable(cloud.serverUrl) { mutableStateOf(cloud.serverUrl.orEmpty()) }
    var serverStatus by remember { mutableStateOf<CloudAuthStatus?>(null) }
    var checkingServer by remember { mutableStateOf(false) }

    var authMode by rememberSaveable { mutableStateOf(0) } // 0 = Sign in, 1 = Register
    var username by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var displayName by rememberSaveable { mutableStateOf("") }
    var inviteCode by rememberSaveable { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }

    var unlockPassword by remember { mutableStateOf("") }
    var tvCode by remember { mutableStateOf("") }
    var tvBusy by remember { mutableStateOf(false) }
    var actionBusy by remember { mutableStateOf(false) }

    var pairingTv by remember { mutableStateOf<CloudConnectDevice?>(null) }
    var pairingHexCode by remember { mutableStateOf("") }
    var pairingBusy by remember { mutableStateOf(false) }
    var pairingStartingId by remember { mutableStateOf<String?>(null) }

    var invites by remember { mutableStateOf<List<CloudInvite>>(emptyList()) }
    var invitesLoading by remember { mutableStateOf(false) }

    LaunchedEffect(cloud.authenticated, cloud.isAdmin) {
        if (cloud.authenticated && cloud.isAdmin) {
            invitesLoading = true
            invites = runCatching { CloudClient.listInvites() }.getOrDefault(emptyList())
            invitesLoading = false
        } else {
            invites = emptyList()
        }
    }

    LazyColumn(
        contentPadding = contentPadding,
        modifier = Modifier.fillMaxSize(),
    ) {
        item { PageHeader("NepTune Cloud", onBack = onBack) }

        if (!cloud.authenticated) {
            item { GroupLabel("Server") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(
                            "Connect this phone to your self-hosted NepTune Cloud server for encrypted account sync, library sync, and Spotify-style Connect across web, phone, and TV.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        OutlinedTextField(
                            value = serverUrl,
                            onValueChange = { serverUrl = it; serverStatus = null },
                            label = { Text("Server URL") },
                            placeholder = { Text("https://api.example.com") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            FilledTonalButton(
                                enabled = serverUrl.isNotBlank() && !checkingServer,
                                onClick = {
                                    checkingServer = true
                                    scope.launch {
                                        val res = CloudStore.checkServer(serverUrl)
                                        checkingServer = false
                                        res.onSuccess { st ->
                                            serverStatus = st
                                            if (!st.initialized) authMode = 1
                                            Pills.done("Connected to ${st.serverName}")
                                        }.onFailure { err ->
                                            Pills.error(err.message ?: "Could not reach server")
                                        }
                                    }
                                },
                            ) {
                                if (checkingServer) {
                                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                                    Spacer(Modifier.width(8.dp))
                                }
                                Text("Check server")
                            }
                            serverStatus?.let { st ->
                                Text(
                                    if (!st.initialized) "Ready for admin setup"
                                    else if (st.inviteRequired) "Online · Invite-only"
                                    else "Online · Open registration",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.primary,
                                )
                            }
                        }
                    }
                }
            }

            item { GroupLabel("Account") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        PillSegmented(
                            options = listOf("Sign in", "Create account"),
                            selected = if (authMode == 0) "Sign in" else "Create account",
                            label = { it },
                            onSelect = { authMode = if (it == "Sign in") 0 else 1 },
                        )

                        OutlinedTextField(
                            value = username,
                            onValueChange = { username = it },
                            label = { Text("Username") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )

                        if (authMode == 1) {
                            OutlinedTextField(
                                value = displayName,
                                onValueChange = { displayName = it },
                                label = { Text("Display name (optional)") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        OutlinedTextField(
                            value = password,
                            onValueChange = { password = it },
                            label = { Text("Password") },
                            singleLine = true,
                            visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                            trailingIcon = {
                                IconButton(onClick = { showPassword = !showPassword }) {
                                    Icon(if (showPassword) Icons.Rounded.VisibilityOff else Icons.Rounded.Visibility, "Toggle password")
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        )

                        if (authMode == 1 && serverStatus?.initialized != false) {
                            OutlinedTextField(
                                value = inviteCode,
                                onValueChange = { inviteCode = it },
                                label = { Text("Invite code") },
                                placeholder = { Text("Required on invite-only servers") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        cloud.error?.let { err ->
                            Text(
                                err,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.error,
                            )
                        }

                        Button(
                            enabled = !cloud.busy && serverUrl.isNotBlank() && username.isNotBlank() && password.length >= 6,
                            onClick = {
                                scope.launch {
                                    val res = if (authMode == 0) {
                                        CloudStore.login(serverUrl, username, password)
                                    } else {
                                        CloudStore.register(serverUrl, username, password, displayName.ifBlank { null }, inviteCode.ifBlank { null })
                                    }
                                    res.onSuccess { u ->
                                        password = ""
                                        Pills.done("Signed in as ${u.displayName}")
                                    }.onFailure { err ->
                                        Pills.error(err.message ?: "Authentication failed")
                                    }
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            if (cloud.busy) {
                                CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                                Spacer(Modifier.width(8.dp))
                            }
                            Text(if (authMode == 0) "Sign in & Unlock Vault" else "Create account")
                        }
                    }
                }
            }
        } else {
            // ---- Signed-in Dashboard ----
            item { GroupLabel("Account & status") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            val connected = connect.status == CloudConnectStatus.CONNECTED
                            Box(
                                Modifier
                                    .size(44.dp)
                                    .clip(CircleShape)
                                    .background(if (connected) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceContainerHighest),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    if (connected) Icons.Rounded.CloudDone else Icons.Rounded.CloudOff,
                                    null,
                                    tint = if (connected) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    cloud.user?.displayName ?: cloud.user?.username.orEmpty(),
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                Text(
                                    "@${cloud.user?.username.orEmpty()}" + if (cloud.isAdmin) " · Admin" else "",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (connect.status != CloudConnectStatus.CONNECTED) {
                                FilledTonalButton(onClick = { CloudConnect.connect() }) {
                                    Icon(Icons.Rounded.Refresh, null, Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("Reconnect")
                                }
                            }
                        }
                        Text(
                            "Server: ${cloud.serverUrl.orEmpty()}\nDevice: ${cloud.deviceName} · Connect: ${connect.status.name.lowercase().replaceFirstChar { it.uppercase() }}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            // ---- Local Per-Device YouTube Cloud Proxy ----
            item { GroupLabel("YouTube stream proxy") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        val statusBadge = when (cloud.proxyMode) {
                            CloudProxyMode.OFF -> "Direct connection only"
                            CloudProxyMode.AUTO -> if (proxyRoutingActive) {
                                "Fallback active — routing through NepTune Cloud"
                            } else {
                                "Direct (automatic fallback on bot check)"
                            }
                            CloudProxyMode.ON -> if (proxyRoutingActive) {
                                "Always routing through NepTune Cloud"
                            } else {
                                "Waiting for Cloud sign-in"
                            }
                        }
                        Text(
                            "Route YouTube playback & stream requests via Cloud",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            statusBadge,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (proxyRoutingActive) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        PillSegmented(
                            options = CloudProxyMode.entries,
                            selected = cloud.proxyMode,
                            label = { it.label },
                            onSelect = { mode ->
                                CloudStore.setProxyMode(mode)
                                Pills.info("Cloud proxy: ${mode.label}")
                            },
                        )
                        Text(
                            when (cloud.proxyMode) {
                                CloudProxyMode.OFF -> "Always connect directly from this device."
                                CloudProxyMode.AUTO -> "Recommended. Connects directly first and switches automatically to your Cloud server if YouTube bot-flags this network."
                                CloudProxyMode.ON -> "Routes all YouTube stream resolution and audio/video playback through your Cloud server (saved per device)."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            // ---- Zero-Knowledge Vault ----
            item { GroupLabel("Zero-Knowledge Vault") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Icon(
                                if (cloud.vaultUnlocked) Icons.Rounded.LockOpen else Icons.Rounded.Lock,
                                null,
                                tint = if (cloud.vaultUnlocked) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Column(Modifier.weight(1f)) {
                                Text(
                                    if (cloud.vaultUnlocked) "Vault unlocked" else "Vault locked",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                Text(
                                    if (cloud.vaultUnlocked) "End-to-end encrypted with AES-256-GCM on this device"
                                    else "Enter your cloud password to decrypt YouTube Music, Spotify, and audio add-ons",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }

                        if (!cloud.vaultUnlocked) {
                            OutlinedTextField(
                                value = unlockPassword,
                                onValueChange = { unlockPassword = it },
                                label = { Text("Cloud password") },
                                singleLine = true,
                                visualTransformation = PasswordVisualTransformation(),
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Button(
                                enabled = !cloud.busy && unlockPassword.isNotBlank(),
                                onClick = {
                                    scope.launch {
                                        CloudStore.unlockVault(unlockPassword).onSuccess {
                                            unlockPassword = ""
                                            Pills.done("Vault unlocked & accounts hydrated")
                                        }.onFailure { err ->
                                            Pills.error(err.message ?: "Failed to unlock vault")
                                        }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text("Unlock Vault")
                            }
                        } else {
                            val v = cloud.vault
                            val ytmText = v?.ytmAccounts?.accounts?.firstOrNull()?.let { a ->
                                a.email ?: a.name ?: "Connected"
                            } ?: "Not stored yet"
                            val spText = if (!v?.spotify?.spDc.isNullOrBlank()) "Connected" else "Not stored yet"
                            val addonsCount = v?.addons?.items?.size ?: 0
                            val addonsText = if (addonsCount > 0) "$addonsCount add-on(s)" else "None stored yet"

                            Text(
                                "YouTube Music: $ytmText\nSpotify: $spText\nAudio add-ons: $addonsText",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )

                            AddonVaultLoginSection()

                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                                FilledTonalButton(
                                    enabled = !actionBusy,
                                    onClick = {
                                        actionBusy = true
                                        scope.launch {
                                            val res = CloudStore.refreshVault()
                                            actionBusy = false
                                            res.onSuccess { Pills.done("Pulled accounts & add-ons from Vault") }
                                                .onFailure { Pills.error(it.message ?: "Vault pull failed") }
                                        }
                                    },
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Icon(Icons.Rounded.CloudDownload, null, Modifier.size(16.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Pull Vault")
                                }
                                FilledTonalButton(
                                    enabled = !actionBusy,
                                    onClick = {
                                        actionBusy = true
                                        scope.launch {
                                            val res = CloudStore.syncAllToVault()
                                            actionBusy = false
                                            res.onSuccess { n -> Pills.done("Uploaded $n slot(s) to Vault") }
                                                .onFailure { Pills.error(it.message ?: "Vault upload failed") }
                                        }
                                    },
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Icon(Icons.Rounded.CloudUpload, null, Modifier.size(16.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Push Vault")
                                }
                            }
                            OutlinedButton(
                                onClick = { CloudStore.lockVault(); Pills.info("Vault locked") },
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Icon(Icons.Rounded.Lock, null, Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Lock Vault")
                            }
                        }
                    }
                }
            }

            // ---- Real-Time Sync ----
            item { GroupLabel("Library & playback sync") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        val lastSyncLabel = sync.lastSyncedAt?.let { ts ->
                            DateUtils.getRelativeTimeSpanString(ts, System.currentTimeMillis(), DateUtils.SECOND_IN_MILLIS).toString()
                        } ?: "Not synced yet"
                        Text(
                            "Last synced: $lastSyncLabel · Cursor #${sync.cursor}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        sync.error?.let { err ->
                            Text(err, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                            FilledTonalButton(
                                enabled = !sync.syncing,
                                onClick = {
                                    scope.launch {
                                        CloudSync.syncNow(fullSnapshot = true).onSuccess {
                                            Pills.done("Library & settings synced")
                                        }.onFailure {
                                            Pills.error(it.message ?: "Sync failed")
                                        }
                                    }
                                },
                                modifier = Modifier.weight(1f),
                            ) {
                                Icon(Icons.Rounded.Sync, null, Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(if (sync.syncing) "Syncing…" else "Sync now")
                            }
                            OutlinedButton(
                                enabled = !sync.syncing && !actionBusy,
                                onClick = {
                                    actionBusy = true
                                    scope.launch {
                                        val res = CloudSync.pushLocalLibrary()
                                        actionBusy = false
                                        res.onSuccess { Pills.done("Local library uploaded to cloud") }
                                            .onFailure { Pills.error(it.message ?: "Upload failed") }
                                    }
                                },
                                modifier = Modifier.weight(1f),
                            ) {
                                Icon(Icons.Rounded.CloudUpload, null, Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Push local")
                            }
                        }
                    }
                }
            }

            // ---- Connected Devices (NepTune Connect) ----
            item { GroupLabel("Connected devices") }
            item {
                GroupCard {
                    val others = connect.otherDevices
                    val standby = connect.standbyWakeableDevices
                    val activeRemote = connect.activeRemoteDevice(localPlaying = false)
                    Column(Modifier.padding(vertical = 6.dp)) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable {
                                    CloudConnect.takeOverHere()
                                    Pills.done("Playing on this phone")
                                }
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Rounded.Smartphone, null, tint = if (activeRemote == null) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text("${cloud.deviceName} (This phone)", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                                Text(
                                    if (activeRemote == null) "Active controller" else "Tap to move playback here",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (activeRemote == null) Icon(Icons.Rounded.Check, null, tint = MaterialTheme.colorScheme.primary)
                        }
                        if (others.isEmpty() && standby.isEmpty()) {
                            RowDivider()
                            Text(
                                "No other devices online right now. Open the web player or Android TV signed into the same account to hand off playback.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                            )
                        } else {
                            others.forEach { d ->
                                RowDivider()
                                val selected = activeRemote?.deviceId == d.deviceId
                                val icon = when (d.platform) {
                                    "android-tv" -> Icons.Rounded.Tv
                                    "android", "ios" -> Icons.Rounded.Smartphone
                                    else -> Icons.Rounded.Computer
                                }
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            CloudConnect.selectAndTransferToDevice(d.deviceId)
                                            Pills.done("Controlling ${d.deviceName}")
                                        }
                                        .padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(icon, null, tint = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                                    Spacer(Modifier.width(12.dp))
                                    Column(Modifier.weight(1f)) {
                                        Text(d.deviceName, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        val st = d.state
                                        val baseStatus = st?.track?.title?.let { t ->
                                            if (st.playing) "Playing · $t" else "Paused · $t"
                                        } ?: "${d.platform} · Online"
                                        val wakeTag = if (d.wakeable) {
                                            if (d.pairedForWake) " · Wake ready" else " · Wake not paired"
                                        } else ""
                                        Text(
                                            baseStatus + wakeTag,
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (d.wakeable && !d.pairedForWake) {
                                        TextButton(
                                            enabled = pairingStartingId == null,
                                            onClick = {
                                                pairingStartingId = d.deviceId
                                                scope.launch {
                                                    val res = CloudConnect.startSmartTvPairing(d)
                                                    pairingStartingId = null
                                                    res.onSuccess {
                                                        pairingHexCode = ""
                                                        pairingTv = d
                                                    }.onFailure { err ->
                                                        Pills.error(err.message ?: "Could not start TV wake pairing")
                                                    }
                                                }
                                            },
                                        ) {
                                            Text(if (pairingStartingId == d.deviceId) "Connecting…" else "Pair wake")
                                        }
                                    }
                                    if (selected) Icon(Icons.Rounded.Check, null, tint = MaterialTheme.colorScheme.primary)
                                }
                            }
                            standby.forEach { tv ->
                                RowDivider()
                                val waking = connect.wakingDeviceId == tv.deviceId
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .clickable(enabled = tv.pairedForWake && !waking) {
                                            CloudConnect.selectAndTransferToDevice(tv.deviceId)
                                            Pills.info("Waking ${tv.deviceName}…")
                                        }
                                        .padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(Icons.Rounded.Tv, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                                    Spacer(Modifier.width(12.dp))
                                    Column(Modifier.weight(1f)) {
                                        Text(tv.deviceName, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(
                                            when {
                                                waking -> "Waking TV & launching OpenTune…"
                                                tv.pairedForWake && tv.serverCanWake -> "Standby · Server wake ready"
                                                tv.pairedForWake -> "Standby · Wi-Fi wake ready"
                                                else -> "Standby · Pair wake to start TV remotely"
                                            },
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (waking) {
                                        CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                                    } else if (tv.pairedForWake) {
                                        TextButton(
                                            onClick = {
                                                CloudConnect.selectAndTransferToDevice(tv.deviceId)
                                                Pills.info("Waking ${tv.deviceName}…")
                                            },
                                        ) {
                                            Text("Wake")
                                        }
                                    } else {
                                        TextButton(
                                            enabled = pairingStartingId == null,
                                            onClick = {
                                                pairingStartingId = tv.deviceId
                                                scope.launch {
                                                    val res = CloudConnect.startSmartTvPairing(tv)
                                                    pairingStartingId = null
                                                    res.onSuccess {
                                                        pairingHexCode = ""
                                                        pairingTv = tv
                                                    }.onFailure { err ->
                                                        Pills.error(err.message ?: "Could not start TV wake pairing")
                                                    }
                                                }
                                            },
                                        ) {
                                            Text(if (pairingStartingId == tv.deviceId) "Connecting…" else "Pair wake")
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // ---- TV Device-Code Sign-In ----
            item { GroupLabel("Sign in an Android TV") }
            item {
                GroupCard {
                    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            "Enter the 6-digit code shown on your TV to sign it into your NepTune Cloud account.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            OutlinedTextField(
                                value = tvCode,
                                onValueChange = { tvCode = it.filter { ch -> ch.isDigit() }.take(6) },
                                label = { Text("TV code") },
                                placeholder = { Text("123456") },
                                singleLine = true,
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                modifier = Modifier.weight(1f),
                            )
                            Button(
                                enabled = tvCode.length == 6 && !tvBusy,
                                onClick = {
                                    tvBusy = true
                                    scope.launch {
                                        val res = runCatching { CloudClient.approveTvDeviceCode(tvCode) }
                                        tvBusy = false
                                        res.onSuccess {
                                            tvCode = ""
                                            Pills.done("TV approved! It will sign in automatically.")
                                        }.onFailure { err ->
                                            Pills.error(err.message ?: "Invalid or expired TV code")
                                        }
                                    }
                                },
                            ) {
                                Text("Approve")
                            }
                        }
                    }
                }
            }

            // ---- Admin Invites ----
            if (cloud.isAdmin) {
                item { GroupLabel("Admin · Invite codes") }
                item {
                    GroupCard {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            FilledTonalButton(
                                enabled = !invitesLoading,
                                onClick = {
                                    invitesLoading = true
                                    scope.launch {
                                        runCatching { CloudClient.createInvite() }
                                            .onSuccess { created ->
                                                invites = listOf(created) + invites
                                                val cm = context.getSystemService(ClipboardManager::class.java)
                                                cm?.setPrimaryClip(ClipData.newPlainText("Invite code", created.code))
                                                Pills.done("Invite ${created.code} created & copied")
                                            }
                                            .onFailure { Pills.error(it.message ?: "Could not create invite") }
                                        invitesLoading = false
                                    }
                                },
                            ) {
                                Icon(Icons.Rounded.Add, null, Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Create invite code")
                            }
                            invites.filter { it.revokedAt == null }.forEach { inv ->
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(inv.code, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Medium)
                                        Text(
                                            "Used ${inv.uses}/${inv.maxUses}" + (inv.note?.let { " · $it" } ?: ""),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                    IconButton(onClick = {
                                        val cm = context.getSystemService(ClipboardManager::class.java)
                                        cm?.setPrimaryClip(ClipData.newPlainText("Invite code", inv.code))
                                        Pills.done("Copied ${inv.code}")
                                    }) {
                                        Icon(Icons.Rounded.ContentCopy, "Copy")
                                    }
                                    IconButton(onClick = {
                                        scope.launch {
                                            runCatching { CloudClient.revokeInvite(inv.code) }
                                                .onSuccess {
                                                    invites = invites.filterNot { it.code == inv.code }
                                                    Pills.info("Invite revoked")
                                                }
                                        }
                                    }) {
                                        Icon(Icons.Rounded.Delete, "Revoke")
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // ---- Sign Out ----
            item {
                Spacer(Modifier.height(16.dp))
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = {
                            scope.launch {
                                CloudStore.logout(allDevices = false)
                                Pills.info("Signed out of NepTune Cloud")
                            }
                        },
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.Logout, null, Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Sign out of NepTune Cloud")
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    pairingTv?.let { tv ->
        AlertDialog(
            onDismissRequest = {
                if (!pairingBusy) {
                    CloudConnect.cancelSmartTvPairing(tv.deviceId)
                    pairingTv = null
                }
            },
            title = { Text("Pair ${tv.deviceName} for Wake-to-Play") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Enter the 6-character code currently shown on your TV screen (letters A–F and digits 0–9). This is a one-time setup so NepTune can wake your TV and launch OpenTune automatically.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = pairingHexCode,
                        onValueChange = { raw ->
                            pairingHexCode = raw.uppercase().filter { it in '0'..'9' || it in 'A'..'F' }.take(6)
                        },
                        label = { Text("TV pairing code") },
                        placeholder = { Text("A1B2C3") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = pairingHexCode.length == 6 && !pairingBusy,
                    onClick = {
                        pairingBusy = true
                        scope.launch {
                            val res = CloudConnect.confirmSmartTvPairing(tv.deviceId, pairingHexCode)
                            pairingBusy = false
                            res.onSuccess {
                                pairingTv = null
                                pairingHexCode = ""
                                Pills.done("${tv.deviceName} paired for Wake-to-Play!")
                            }.onFailure { err ->
                                Pills.error(err.message ?: "Pairing failed — check the code and try again")
                            }
                        }
                    },
                ) {
                    Text(if (pairingBusy) "Pairing…" else "Confirm")
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !pairingBusy,
                    onClick = {
                        CloudConnect.cancelSmartTvPairing(tv.deviceId)
                        pairingTv = null
                    },
                ) {
                    Text("Cancel")
                }
            },
        )
    }
}
