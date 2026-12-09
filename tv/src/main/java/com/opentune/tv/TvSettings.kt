package com.opentune.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.mutableIntStateOf
import com.opentune.data.remote.RemoteInvite
import kotlinx.coroutines.flow.MutableStateFlow
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.opentune.data.account.AccountStore
import com.opentune.data.account.PairingReceiver
import com.opentune.data.settings.AppSettings
import com.opentune.data.settings.AudioQuality
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
fun SettingsScreen(nav: TvNav) {
    val signedIn by AccountStore.signedIn.collectAsState()
    val account by AccountStore.account.collectAsState()
    val playback by AppSettings.playback.collectAsState()
    val cloud by com.opentune.data.cloud.CloudStore.state.collectAsState()
    val connect by com.opentune.data.cloud.CloudConnect.state.collectAsState()
    val heos by com.opentune.data.cloud.HeosVolumeController.state.collectAsState()
    var pairing by remember { mutableStateOf(false) }
    var pairingPhone by remember { mutableStateOf(false) }
    var cloudOpen by remember { mutableStateOf(false) }
    var heosOpen by remember { mutableStateOf(false) }
    val remote = nav.remote
    val paired by (remote?.phones?.phones ?: MutableStateFlow(emptyList())).collectAsState()
    val connected by (remote?.controllers ?: MutableStateFlow(emptyList())).collectAsState()

    if (cloudOpen) {
        TvCloudPanel(onClose = { cloudOpen = false })
        return
    }
    if (heosOpen) {
        TvHeosPanel(onClose = { heosOpen = false })
        return
    }
    if (pairing) {
        SignInPanel(onClose = { pairing = false })
        return
    }
    if (pairingPhone && remote != null) {
        PairPhonePanel(remote, onClose = { pairingPhone = false })
        return
    }

    LazyColumn(
        Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 56.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item { PageTitle("Settings") }
        item { Heading("Account") }
        item {
            val cloudDetail = if (cloud.authenticated) {
                val u = cloud.user?.displayName ?: cloud.user?.username ?: "Signed in"
                val st = when (connect.status) {
                    com.opentune.data.cloud.CloudConnectStatus.CONNECTED -> "Connected"
                    com.opentune.data.cloud.CloudConnectStatus.CONNECTING -> "Connecting…"
                    com.opentune.data.cloud.CloudConnectStatus.DISCONNECTED -> "Offline"
                }
                "$u · $st · Sync & Connect"
            } else {
                "Sign in with a 6-digit TV code for encrypted account sync and Connect"
            }
            SettingRow("NepTune Cloud", cloudDetail, if (cloud.authenticated) "Manage" else "Set up") { cloudOpen = true }
        }
        item {
            if (signedIn) {
                SettingRow("Signed in", account?.name?.takeIf { it.isNotBlank() } ?: account?.email ?: "YouTube Music", "Sign out") { AccountStore.signOut() }
            } else {
                SettingRow("Sign in", "Use your phone to bring your YouTube Music account here", "Sign in") { pairing = true }
            }
        }
        item { Heading("Playback") }
        item {
            val heosCfg = heos.config
            val heosDetail = when {
                heosCfg.enabled && heosCfg.isConfigured ->
                    "${heosCfg.name.ifBlank { heosCfg.host }} · Cap ${heosCfg.maxVolumeCap}% · ${if (heos.connected) "Connected" else "Connecting…"}"
                heosCfg.isConfigured ->
                    "${heosCfg.name.ifBlank { heosCfg.host }} (Disabled — using TV volume)"
                else ->
                    "Route phone/web Connect volume controls directly to a Denon or Marantz HEOS AVR"
            }
            val heosValue = if (heosCfg.enabled && heosCfg.isConfigured) {
                heos.volume?.let { "$it%" } ?: "On"
            } else "TV volume"
            SettingRow("External volume (HEOS)", heosDetail, heosValue) { heosOpen = true }
        }
        item {
            SettingRow("Streaming quality", playback.wifiQuality.summary, playback.wifiQuality.label) {
                val all = AudioQuality.entries
                val next = all[(all.indexOf(playback.wifiQuality) + 1) % all.size]
                AppSettings.updatePlayback { it.copy(wifiQuality = next, mobileQuality = next) }
            }
        }
        item {
            SettingRow("Lossless streaming", "Better than lossy where an add-on can supply it", onOff(playback.losslessStreaming)) {
                AppSettings.updatePlayback { it.copy(losslessStreaming = !it.losslessStreaming) }
            }
        }
        item {
            SettingRow("Even loudness", "Songs play at about the same volume", onOff(playback.loudnessNormalization)) {
                AppSettings.updatePlayback { it.copy(loudnessNormalization = !it.loudnessNormalization) }
            }
        }
        item {
            SettingRow("Autoplay", "Keep playing similar songs when the queue ends", onOff(playback.autoplay)) {
                AppSettings.updatePlayback { it.copy(autoplay = !it.autoplay) }
            }
        }
        item {
            val currentRec = playback.recommender
            val recValue = when (currentRec) {
                com.opentune.data.settings.Recommender.SPOTIFY -> "Spotify"
                else -> "YouTube Music"
            }
            SettingRow(
                "Recommendations",
                "Which service powers Up Next radio (synced across devices)",
                recValue,
            ) {
                val next = if (currentRec == com.opentune.data.settings.Recommender.SPOTIFY) {
                    com.opentune.data.settings.Recommender.YOUTUBE
                } else {
                    com.opentune.data.settings.Recommender.SPOTIFY
                }
                AppSettings.updatePlayback { it.copy(recommender = next) }
            }
        }
        item {
            SettingRow("Automix", "Blend each song into the next, beat to beat", onOff(playback.automix)) {
                AppSettings.updatePlayback { it.copy(automix = !it.automix) }
            }
        }
        if (remote != null) {
            item { Heading("Phone remote") }
            item {
                SettingRow(
                    "Pair a phone", "Use your phone as a trackpad and remote. Scan a code to connect it once.",
                    "Pair",
                ) { pairingPhone = true }
            }
            items(paired.size) { i ->
                val phone = paired[i]
                SettingRow(
                    phone.name, if (phone.name in connected) "Connected now" else "Paired",
                    "Remove",
                ) { remote.forget(phone) }
            }
        }
        item { Heading("About") }
        item { SettingRow("OpenTune for TV", "Version ${com.opentune.core.BuildConfig.VERSION_NAME}", null) {} }
    }
}

/**
 * Pairing a phone: a code on the screen that the phone scans once. After that the phone finds
 * this TV by itself. The code lasts two minutes and works for one phone.
 */
@Composable
private fun PairPhonePanel(remote: TvRemote, onClose: () -> Unit) {
    var attempt by remember { mutableIntStateOf(0) }
    var link by remember { mutableStateOf<String?>(null) }
    var problem by remember { mutableStateOf<String?>(null) }
    val before = remember { remote.phones.phones.value.size }
    val phones by remote.phones.phones.collectAsState()
    val done = phones.size > before

    DisposableEffect(Unit) { onDispose { remote.cancelInvite() } }
    LaunchedEffect(attempt) {
        problem = null
        link = runCatching { remote.invite().link }.onFailure { problem = it.message }.getOrNull()
        // The code runs out after two minutes; say so instead of leaving a dead one up.
        if (link != null) { kotlinx.coroutines.delay(RemoteInvite.LIFETIME_MS); link = null }
    }
    LaunchedEffect(done) { if (done) { kotlinx.coroutines.delay(1_800); onClose() } }

    Row(Modifier.fillMaxSize().padding(horizontal = TvSafe.Horizontal), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(64.dp)) {
        Box(Modifier.size(360.dp).background(Color.White, RoundedCornerShape(24.dp)).padding(28.dp), contentAlignment = Alignment.Center) {
            val code = link
            if (code != null && !done) QrCode(code, Modifier.fillMaxSize())
            else Text(if (done) "✓" else "…", style = MaterialTheme.typography.displaySmall, color = Color.Black)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Text("Pair a phone", style = MaterialTheme.typography.headlineMedium)
            Text(
                when {
                    done -> "Paired. Open OpenTune on the phone, then Settings, Link a device, TV, to use it as a remote."
                    problem != null -> problem!!
                    link == null -> "That code ran out. Make a new one."
                    else -> "On your phone, open OpenTune, then Settings, Link a device, TV, Control this TV, and scan this code. Both must be on the same Wi-Fi. It lasts two minutes."
                },
                style = MaterialTheme.typography.bodyLarge, color = TvColors.TextDim,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                if (link == null && !done) TvButton("New code", { attempt++ }, primary = true)
                TvButton(if (done) "Done" else "Cancel", onClose)
            }
        }
    }
}

private fun onOff(on: Boolean) = if (on) "On" else "Off"

@Composable
private fun Heading(text: String) {
    Text(
        text, style = MaterialTheme.typography.titleMedium, color = TvColors.Accent,
        modifier = Modifier.padding(horizontal = TvSafe.Horizontal, vertical = 10.dp),
    )
}

/** A line of settings: what it is, what it's doing, and the value OK changes. */
@Composable
private fun SettingRow(title: String, detail: String, value: String?, onClick: () -> Unit) {
    TvSurface(
        onClick = onClick, shape = RoundedCornerShape(14.dp), scale = 1.015f,
        modifier = Modifier.fillMaxWidth().padding(horizontal = TvSafe.Horizontal - 8.dp),
    ) { _ ->
        Row(Modifier.padding(horizontal = 24.dp, vertical = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleMedium)
                Text(detail, style = MaterialTheme.typography.bodySmall, color = TvColors.TextDim)
            }
            if (value != null) Text(value, style = MaterialTheme.typography.labelLarge, color = TvColors.Accent)
        }
    }
}

/**
 * Signing in without typing: a code on the screen that the phone's OpenTune scans, which then
 * hands this TV its YouTube Music session directly over the home Wi-Fi, encrypted.
 */
@Composable
private fun SignInPanel(onClose: () -> Unit) {
    var attempt by remember { mutableIntStateOf(0) }
    var receiver by remember { mutableStateOf<PairingReceiver?>(null) }
    var status by remember { mutableStateOf("Preparing a private connection…") }
    var done by remember { mutableStateOf(false) }
    val signedIn by AccountStore.signedIn.collectAsState()

    DisposableEffect(attempt) { onDispose { receiver?.close() } }
    LaunchedEffect(attempt) {
        receiver = null; done = false
        try {
            val current = withContext(Dispatchers.IO) { PairingReceiver() }
            receiver = current
            status = "On your phone, open OpenTune, go to Settings, then Link a device, then TV, and scan this code. Both must be on the same Wi-Fi. It lasts two minutes."
            withContext(Dispatchers.IO) { current.receive { cookie -> AccountStore.signIn(cookie); true } }
            done = true
            status = "Signed in. Your YouTube Music account is on this TV."
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            status = if (e.message?.contains("same Wi-Fi") == true) "Connect this TV and your phone to the same Wi-Fi network."
            else "That code ran out, or the phone couldn't reach this TV. Make a new one."
        } finally { receiver?.close(); receiver = null }
    }
    LaunchedEffect(signedIn, done) { if (done && signedIn) { kotlinx.coroutines.delay(1_800); onClose() } }

    Row(Modifier.fillMaxSize().padding(horizontal = TvSafe.Horizontal), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(64.dp)) {
        Box(Modifier.size(360.dp).background(Color.White, RoundedCornerShape(24.dp)).padding(28.dp), contentAlignment = Alignment.Center) {
            val link = receiver?.offer?.link
            if (link != null && !done) QrCode(link, Modifier.fillMaxSize())
            else Text(if (done) "✓" else "…", style = MaterialTheme.typography.displaySmall, color = Color.Black)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Text("Sign in with your phone", style = MaterialTheme.typography.headlineMedium)
            Text(status, style = MaterialTheme.typography.bodyLarge, color = TvColors.TextDim)
            Row(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                if (receiver == null && !done) TvButton("New code", { attempt++ }, primary = true)
                TvButton(if (done) "Done" else "Cancel", onClose)
            }
        }
    }
}
