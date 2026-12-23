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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.opentune.data.account.AccountStore
import com.opentune.data.account.PairingReceiver
import com.opentune.data.settings.AUTOMIX_LENGTHS
import com.opentune.data.settings.AppSettings
import com.opentune.data.settings.AudioQuality
import com.opentune.data.settings.AutomixPerformance
import com.opentune.data.settings.BitPerfectOutput
import com.opentune.data.settings.DEFAULT_LYRICS_SOURCES
import com.opentune.data.settings.LyricsSource
import com.opentune.data.settings.LyricsSourceEntry
import com.opentune.data.settings.TRANSPORT_FADE_MAX_MS
import com.opentune.data.settings.TRANSPORT_FADE_MIN_MS
import com.opentune.data.settings.TempoMatch
import com.opentune.data.settings.bitPerfectMode
import com.opentune.playback.BitPerfectUsb
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
fun SettingsScreen(nav: TvNav) {
    val signedIn by AccountStore.signedIn.collectAsState()
    val account by AccountStore.account.collectAsState()
    val playback by AppSettings.playback.collectAsState()
    val ui by AppSettings.ui.collectAsState()
    val lyrics by AppSettings.lyrics.collectAsState()
    val cloud by com.opentune.data.cloud.CloudStore.state.collectAsState()
    val connect by com.opentune.data.cloud.CloudConnect.state.collectAsState()
    val heos by com.opentune.data.cloud.HeosVolumeController.state.collectAsState()
    val installedAddons by com.opentune.data.addons.AddonStore.addons.collectAsState()
    val addonAuth by com.opentune.data.addons.AddonStore.authAccounts.collectAsState()
    val hasVideoAddon = remember(installedAddons, addonAuth) { com.opentune.data.addons.AddonCatalog.hasVideoAddon() }
    val bitPerfectStatus by BitPerfectUsb.status.collectAsState()
    var pairing by remember { mutableStateOf(false) }
    var pairingPhone by remember { mutableStateOf(false) }
    var cloudOpen by remember { mutableStateOf(false) }
    var heosOpen by remember { mutableStateOf(false) }
    var lyricsSourcesOpen by remember { mutableStateOf(false) }
    val remote = nav.remote
    val paired by (remote?.phones?.phones ?: MutableStateFlow(emptyList())).collectAsState()
    val connected by (remote?.controllers ?: MutableStateFlow(emptyList())).collectAsState()

    if (lyricsSourcesOpen) {
        TvLyricsSourcesPanel(onClose = { lyricsSourcesOpen = false })
        return
    }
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
            SettingRow(
                "Automix",
                if (playback.automix) "Global: blend each song into the next on the beat (synced across devices)"
                else "Off globally: songs end and start as set below (synced across devices)",
                onOff(playback.automix),
            ) {
                AppSettings.updatePlayback { it.copy(automix = !it.automix) }
            }
        }
        if (playback.automix) {
            item {
                SettingRow(
                    "Automix on this device",
                    if (!playback.automixDisabledLocally) "Active on this TV; turning this off keeps Automix off here without affecting other devices"
                    else "Off on this TV only; Automix stays on for your other devices",
                    onOff(!playback.automixDisabledLocally),
                ) {
                    AppSettings.updatePlayback { it.copy(automixDisabledLocally = !it.automixDisabledLocally) }
                }
            }
            item {
                val all = AutomixPerformance.entries
                SettingRow(
                    "Automix performance",
                    tvAutomixPerformanceSummary(playback.automixPerformance),
                    playback.automixPerformance.label,
                ) {
                    val next = all[(all.indexOf(playback.automixPerformance) + 1) % all.size]
                    AppSettings.updatePlayback { it.copy(automixPerformance = next) }
                }
            }
            item {
                SettingRow(
                    "Automix length",
                    if (playback.automixSeconds == 0) "Auto: each blend lasts as long as suits the two songs"
                    else "Each blend lasts about ${playback.automixSeconds} s, kept to whole bars",
                    if (playback.automixSeconds == 0) "Auto" else "${playback.automixSeconds} s",
                ) {
                    val idx = AUTOMIX_LENGTHS.indexOf(playback.automixSeconds)
                    val next = AUTOMIX_LENGTHS[if (idx >= 0) (idx + 1) % AUTOMIX_LENGTHS.size else 0]
                    AppSettings.updatePlayback { it.copy(automixSeconds = next) }
                }
            }
            item {
                val all = TempoMatch.entries
                SettingRow(
                    "Tempo match",
                    playback.tempoMatch.summary,
                    playback.tempoMatch.label,
                ) {
                    val next = all[(all.indexOf(playback.tempoMatch) + 1) % all.size]
                    AppSettings.updatePlayback { it.copy(tempoMatch = next) }
                }
            }
            item {
                SettingRow(
                    "Always mix",
                    if (playback.automixAlwaysMix) "Blends in full even when the keys clash or the beat isn't clear"
                    else "Off: where Automix is unsure of the songs, it keeps the blend short",
                    onOff(playback.automixAlwaysMix),
                ) {
                    AppSettings.updatePlayback { it.copy(automixAlwaysMix = !it.automixAlwaysMix) }
                }
            }
        }
        item {
            val crossfadeSteps = listOf(0, 3, 6, 9, 12)
            SettingRow(
                "Crossfade",
                when {
                    playback.automix && !playback.automixDisabledLocally -> "Automix is choosing how long each blend lasts"
                    playback.crossfadeSeconds == 0 -> "Off: songs play back to back"
                    else -> "Blend each song into the next over ${playback.crossfadeSeconds} s"
                },
                if (playback.crossfadeSeconds == 0) "Off" else "${playback.crossfadeSeconds} s",
            ) {
                val curIdx = crossfadeSteps.indexOfFirst { it >= playback.crossfadeSeconds }.let { if (it < 0) 0 else it }
                val next = crossfadeSteps[(curIdx + 1) % crossfadeSteps.size]
                AppSettings.updatePlayback { it.copy(crossfadeSeconds = next) }
            }
        }
        if ((playback.automix && !playback.automixDisabledLocally) || playback.crossfadeSeconds > 0) {
            item {
                SettingRow(
                    "Keep albums gapless",
                    if (playback.gaplessAlbums) "An album played in its order runs on as recorded, never blended"
                    else "Off: songs from one album blend like any others",
                    onOff(playback.gaplessAlbums),
                ) {
                    AppSettings.updatePlayback { it.copy(gaplessAlbums = !it.gaplessAlbums) }
                }
            }
        }
        item {
            SettingRow(
                "Fade on pause and skip",
                if (playback.transportFade) "Pause, play and skips ease the sound out and in"
                else "Off: pause, play and skips act at once",
                onOff(playback.transportFade),
            ) {
                AppSettings.updatePlayback { it.copy(transportFade = !it.transportFade) }
            }
        }
        if (playback.transportFade) {
            item {
                val ms = playback.transportFadeMs.coerceIn(TRANSPORT_FADE_MIN_MS, TRANSPORT_FADE_MAX_MS)
                val secLabel = String.format(java.util.Locale.US, "%.1f s", ms / 1000f)
                val choices = listOf(300, 600, 1_000, 1_500, 2_000, 3_000)
                SettingRow(
                    "Fade length",
                    "Each pause, play or skip fade lasts $secLabel",
                    secLabel,
                ) {
                    val idx = choices.indexOfFirst { it >= ms }.let { if (it < 0) 0 else it }
                    val next = choices[(idx + 1) % choices.size]
                    AppSettings.updatePlayback { it.copy(transportFadeMs = next) }
                }
            }
        }
        item {
            SettingRow(
                "Output precision",
                "Pass 24-bit and float samples into Android's audio mixer when supported (16-bit by default)",
                if (playback.floatOutput) "32-bit float" else "16-bit PCM",
            ) {
                AppSettings.updatePlayback { it.copy(floatOutput = !it.floatOutput) }
            }
        }
        item {
            val mode = playback.bitPerfectMode
            val options = tvBitPerfectOptions()
            SettingRow(
                "Bit-perfect output",
                bitPerfectStatusSummary(mode, bitPerfectStatus),
                mode.label,
            ) {
                val idx = options.indexOf(mode)
                val next = options[if (idx >= 0) (idx + 1) % options.size else 0]
                AppSettings.updatePlayback {
                    it.copy(bitPerfectOutput = next, bitPerfectUsb = next == BitPerfectOutput.USB_ANDROID)
                }
                if (next == BitPerfectOutput.USB_DIRECT) {
                    com.opentune.playback.nativeout.UsbDirect.requestPermission()
                }
            }
        }
        item { Heading("Player") }
        item {
            SettingRow(
                "Animated covers",
                "When Apple Music has a moving cover for the album, loop it silently in the player",
                onOff(ui.animatedCovers),
            ) {
                AppSettings.updateUi { it.copy(animatedCovers = !it.animatedCovers) }
            }
        }
        if (ui.animatedCovers) {
            item {
                val all = com.opentune.data.settings.MotionQuality.entries
                SettingRow(
                    "Animated cover quality",
                    "Resolution and bitrate ceiling for Apple Music motion artwork (${ui.motionQuality.maxPx} px)",
                    ui.motionQuality.label,
                ) {
                    val next = all[(all.indexOf(ui.motionQuality) + 1) % all.size]
                    AppSettings.updateUi { it.copy(motionQuality = next) }
                }
            }
        }
        if (hasVideoAddon) {
            item { Heading("Video") }
            item {
                SettingRow(
                    "Music video player",
                    "Open the TV player in music video mode by default; toggling in the player lasts until the app restarts",
                    onOff(ui.tvPlayerMusicVideoByDefault),
                ) {
                    AppSettings.updateUi { it.copy(tvPlayerMusicVideoByDefault = !it.tvPlayerMusicVideoByDefault) }
                    nav.player.resetSessionMusicVideoOverride()
                }
            }
            item {
                SettingRow(
                    "Ignore songs without videos in video mode",
                    "Remove upcoming queue tracks without a music video and skip ahead; the first song you start on finishes playing",
                    onOff(ui.tvIgnoreSongsWithoutVideo),
                ) {
                    AppSettings.updateUi { it.copy(tvIgnoreSongsWithoutVideo = !it.tvIgnoreSongsWithoutVideo) }
                }
            }
        }
        item { Heading("Lyrics") }
        item {
            SettingRow(
                "Show lyrics by default",
                "Start the TV player with web-style lyrics open; toggling in the player lasts for the current session",
                onOff(ui.tvPlayerLyricsByDefault),
            ) {
                AppSettings.updateUi { it.copy(tvPlayerLyricsByDefault = !it.tvPlayerLyricsByDefault) }
                nav.player.resetSessionLyricsOverride()
            }
        }
        item {
            val enabledCount = lyrics.ordered.count { it.enabled }
            SettingRow(
                "Lyrics sources",
                "$enabledCount of ${lyrics.ordered.size} enabled · synced with your other devices",
                "Manage",
            ) { lyricsSourcesOpen = true }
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

@Composable
private fun TvLyricsSourcesPanel(onClose: () -> Unit) {
    val lyrics by AppSettings.lyrics.collectAsState()
    val ordered = lyrics.ordered
    var paxsenixKey by remember(lyrics.paxsenixKey) { mutableStateOf(lyrics.paxsenixKey) }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = 56.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = TvSafe.Horizontal, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        "Lyrics sources",
                        style = MaterialTheme.typography.headlineSmall,
                        color = TvColors.Text,
                    )
                    Text(
                        "Reorder priority or toggle providers. Changes sync across TV, mobile and web.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = TvColors.TextDim,
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvButton(
                        "Reset defaults",
                        onClick = {
                            AppSettings.updateLyrics {
                                it.copy(
                                    preferWordSynced = true,
                                    sources = DEFAULT_LYRICS_SOURCES,
                                )
                            }
                        },
                        primary = false,
                    )
                    TvButton("Done", onClick = onClose, primary = true)
                }
            }
        }

        item {
            SettingRow(
                "Prioritize word-by-word lyrics",
                "Prefer syllable and karaoke timing over line-by-line timing when multiple sources match",
                onOff(lyrics.preferWordSynced),
            ) {
                AppSettings.updateLyrics { it.copy(preferWordSynced = !it.preferWordSynced) }
            }
        }

        item { Heading("Providers (${ordered.count { it.enabled }} enabled)") }

        items(ordered.size) { index ->
            val entry = ordered[index]
            TvSurface(
                onClick = {
                    AppSettings.updateLyrics { cur ->
                        val next = cur.ordered.mapIndexed { i, item ->
                            if (i == index) item.copy(enabled = !item.enabled) else item
                        }
                        cur.copy(sources = next)
                    }
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = TvSafe.Horizontal),
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Text(
                        "${index + 1}.",
                        style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                        color = TvColors.TextDim,
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            entry.source.label,
                            style = MaterialTheme.typography.titleMedium,
                            color = if (entry.enabled) TvColors.Text else TvColors.TextDim,
                        )
                        Text(
                            entry.source.summary,
                            style = MaterialTheme.typography.bodyMedium,
                            color = TvColors.TextDim,
                        )
                    }
                    TvButton(
                        if (entry.enabled) "Enabled" else "Off",
                        onClick = {
                            AppSettings.updateLyrics { cur ->
                                val next = cur.ordered.mapIndexed { i, item ->
                                    if (i == index) item.copy(enabled = !item.enabled) else item
                                }
                                cur.copy(sources = next)
                            }
                        },
                        primary = entry.enabled,
                    )
                    TvIconButton(
                        Icons.Rounded.KeyboardArrowUp,
                        "Move ${entry.source.label} up",
                        onClick = {
                            if (index > 0) {
                                AppSettings.updateLyrics { cur ->
                                    val list = cur.ordered.toMutableList()
                                    val moved = list.removeAt(index)
                                    list.add(index - 1, moved)
                                    cur.copy(sources = list)
                                }
                            }
                        },
                        size = 44.dp,
                    )
                    TvIconButton(
                        Icons.Rounded.KeyboardArrowDown,
                        "Move ${entry.source.label} down",
                        onClick = {
                            if (index < ordered.lastIndex) {
                                AppSettings.updateLyrics { cur ->
                                    val list = cur.ordered.toMutableList()
                                    val moved = list.removeAt(index)
                                    list.add(index + 1, moved)
                                    cur.copy(sources = list)
                                }
                            }
                        },
                        size = 44.dp,
                    )
                }
            }
        }

        item { Heading("PaxSenix API key (optional)") }

        item {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = TvSafe.Horizontal),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                OutlinedTextField(
                    value = paxsenixKey,
                    onValueChange = { value ->
                        paxsenixKey = value
                        AppSettings.updateLyrics { it.copy(paxsenixKey = value.trim()) }
                    },
                    singleLine = true,
                    label = { Text("PaxSenix key") },
                    placeholder = { Text("Optional bearer key for PaxSenix providers") },
                    modifier = Modifier.weight(1f),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedTextColor = TvColors.Text,
                        unfocusedTextColor = TvColors.Text,
                        focusedBorderColor = Color.White,
                        unfocusedBorderColor = TvColors.TextDim.copy(alpha = 0.45f),
                        focusedLabelColor = Color.White,
                        unfocusedLabelColor = TvColors.TextDim,
                        cursorColor = Color.White,
                    ),
                )
                if (paxsenixKey.isNotEmpty()) {
                    TvButton(
                        "Clear",
                        onClick = {
                            paxsenixKey = ""
                            AppSettings.updateLyrics { it.copy(paxsenixKey = "") }
                        },
                        primary = false,
                    )
                }
            }
        }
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

/** TV-relevant bit-perfect routes (excluding phone 3.5 mm jack unless explicitly selected). */
internal fun tvBitPerfectOptions(usbAndroidSupported: Boolean = BitPerfectUsb.supported): List<BitPerfectOutput> =
    listOfNotNull(
        BitPerfectOutput.OFF,
        BitPerfectOutput.HDMI,
        BitPerfectOutput.USB_ANDROID.takeIf { usbAndroidSupported },
        BitPerfectOutput.USB_DIRECT,
        BitPerfectOutput.BUILT_IN,
    )

internal fun bitPerfectStatusSummary(mode: BitPerfectOutput, status: BitPerfectUsb.Status): String {
    if (mode == BitPerfectOutput.OFF) return mode.summary
    val live = when (status) {
        is BitPerfectUsb.Status.Active -> {
            val rate = if (status.sampleRate % 1000 == 0) "${status.sampleRate / 1000} kHz" else "%.1f kHz".format(status.sampleRate / 1000.0)
            "Active on ${status.device} (${status.bits}-bit / $rate)"
        }
        is BitPerfectUsb.Status.NoDac -> "No matching external/HDMI output active — using standard playback"
        is BitPerfectUsb.Status.NoMatch -> "Hardware didn't allow exclusive ${status.sampleRate / 1000} kHz — using standard playback"
        is BitPerfectUsb.Status.Unsupported -> "Direct Android 14 mixer unavailable — using standard playback"
        BitPerfectUsb.Status.Off -> null
    }
    return if (live != null) "${mode.summary} · $live" else mode.summary
}

/** TV-tailored Automix performance summary without mobile battery-life phrasing. */
internal fun tvAutomixPerformanceSummary(perf: AutomixPerformance): String = when (perf) {
    AutomixPerformance.EFFICIENT -> "1 thread · lowest CPU load and heat · reading a song may take longer"
    AutomixPerformance.BALANCED -> "2 threads · reads both songs at once · recommended balance"
    AutomixPerformance.PERFORMANCE -> "4 threads · starts sooner and reads the most · highest CPU use"
}
