package com.opentune.data.cloud

import com.opentune.data.model.Song
import com.opentune.data.settings.automixActive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class CloudCoreTest {
    @Test
    fun vaultCryptoRoundtripMatchesWireFormat() {
        val salt = CloudCrypto.encodeBase64(ByteArray(16) { (it + 1).toByte() })
        val kdf = CloudKdf(algorithm = "PBKDF2-SHA256", salt = salt, params = CloudKdfParams(iterations = 10_000))
        val key = CloudCrypto.deriveVaultKey("correct-horse-battery-staple", kdf)
        assertEquals(32, key.size)

        val plaintext = """{"sp_dc":"test_cookie_value","connected":true}"""
        val sealed = CloudCrypto.encryptVaultSlot("spotify", plaintext, key)

        assertEquals("neptune-vault:v1:spotify", sealed.aad)
        assertEquals(12, CloudCrypto.decodeBase64(sealed.iv).size)
        assertEquals(16, CloudCrypto.decodeBase64(sealed.tag).size)
        assertNotEquals(plaintext, sealed.ciphertext)

        val wire = CloudVaultItemWire(
            slot = "spotify",
            ciphertext = sealed.ciphertext,
            iv = sealed.iv,
            tag = sealed.tag,
            aad = sealed.aad,
        )
        val decrypted = CloudCrypto.decryptVaultSlot(wire, key)
        assertEquals(plaintext, decrypted)
    }

    @Test
    fun vaultCryptoRejectsWrongKeyAndTamperedAad() {
        val salt = CloudCrypto.encodeBase64(ByteArray(16) { (it + 7).toByte() })
        val kdf = CloudKdf(salt = salt, params = CloudKdfParams(iterations = 10_000))
        val key1 = CloudCrypto.deriveVaultKey("password-one", kdf)
        val key2 = CloudCrypto.deriveVaultKey("password-two", kdf)
        val sealed = CloudCrypto.encryptVaultSlot("ytm_accounts", """{"accounts":[]}""", key1)

        val wire = CloudVaultItemWire(
            slot = "ytm_accounts",
            ciphertext = sealed.ciphertext,
            iv = sealed.iv,
            tag = sealed.tag,
            aad = sealed.aad,
        )

        try {
            CloudCrypto.decryptVaultSlot(wire, key2)
            fail("Expected decryption with wrong key to fail")
        } catch (_: Exception) {
            // expected AEADBadTagException
        }

        try {
            CloudCrypto.decryptVaultSlot(wire.copy(aad = "neptune-vault:v1:other"), key1)
            fail("Expected decryption with tampered AAD to fail")
        } catch (_: Exception) {
            // expected AEADBadTagException
        }
    }

    @Test
    fun normalizeServerUrlHandlesSchemesAndSlashes() {
        assertEquals("https://api.example.com", CloudClient.normalizeServerUrl("api.example.com/"))
        assertEquals("https://api.example.com", CloudClient.normalizeServerUrl("  https://api.example.com/// "))
        assertEquals("http://192.168.1.50:3000", CloudClient.normalizeServerUrl("http://192.168.1.50:3000/"))
        assertNull(CloudClient.normalizeServerUrl("   "))
    }

    @Test
    fun connectTrackRoundtripsSong() {
        val song = Song(
            videoId = "abc123XYZ",
            title = "Midnight City",
            artist = "M83",
            thumbnailUrl = "https://img.example.com/cover.jpg",
            durationText = "4:03",
            albumName = "Hurry Up, We're Dreaming",
        )
        val wire = CloudConnectTrack.fromSong(song)
        assertEquals("abc123XYZ", wire.id)
        assertEquals(243, wire.length)
        val back = wire.toSong()
        assertEquals(song.videoId, back.videoId)
        assertEquals(song.title, back.title)
        assertEquals(song.artist, back.artist)
        assertEquals("4:03", back.durationText)
        assertEquals(song.albumName, back.albumName)
    }

    @Test
    fun parsesCrossPlatformWebLastPlaybackTrack() {
        val webTrackJson = buildJsonObject {
            put("videoId", "vid999")
            put("title", "Starlight")
            put("artists", buildJsonArray {
                add(buildJsonObject { put("name", "Muse") })
            })
            put("thumbnail", "https://img.example.com/starlight.jpg")
            put("durationSec", 240)
            put("album", buildJsonObject { put("name", "Black Holes and Revelations") })
        }
        val parsed = CloudSync.parseLastPlaybackTrack(webTrackJson)
        assertNotNull(parsed)
        assertEquals("vid999", parsed!!.videoId)
        assertEquals("Starlight", parsed.title)
        assertEquals("Muse", parsed.artist)
        assertEquals("4:00", parsed.durationText)
        assertEquals("Black Holes and Revelations", parsed.albumName)
    }

    @Test
    fun connectActiveRemoteDeviceFollowsSpotifyExclusivity() {
        val phone = CloudConnectDevice(deviceId = "phone-1", deviceName = "Pixel", platform = "android")
        val webPlaying = CloudConnectDevice(
            deviceId = "web-1",
            deviceName = "Safari",
            platform = "web",
            active = true,
            state = CloudPlaybackState(playing = true, wants = true),
        )
        val ui = CloudConnectUiState(
            status = CloudConnectStatus.CONNECTED,
            myDeviceId = "phone-1",
            devices = listOf(phone, webPlaying),
            selectedDeviceId = null,
        )

        // Idle phone automatically mirrors active remote device
        assertEquals("web-1", ui.activeRemoteDevice(localPlaying = false)?.deviceId)
        // Playing phone controls itself in automatic mode
        assertNull(ui.activeRemoteDevice(localPlaying = true))
        // Explicitly selecting "This phone" stays local even when remote is playing
        assertNull(ui.copy(selectedDeviceId = "phone-1").activeRemoteDevice(localPlaying = false))
        // Explicitly selecting remote device controls it even if remote is paused
        val webPaused = webPlaying.copy(active = false, state = CloudPlaybackState(playing = false, wants = false))
        val explicit = ui.copy(devices = listOf(phone, webPaused), selectedDeviceId = "web-1")
        assertTrue(explicit.activeRemoteDevice(localPlaying = false)?.deviceId == "web-1")
    }

    @Test
    fun parsesExactServerAuthAndStatusPayloads() {
        val statusJson = """{"registrationMode":"invite_only","hasUsers":true,"requiresInvite":true,"remoteLoginEnabled":false}"""
        val status = CloudClient.json.decodeFromString<CloudAuthStatus>(statusJson)
        assertTrue(status.initialized)
        assertTrue(status.inviteRequired)

        val authJson = """{
            "accessToken":"jwt.token.here",
            "refreshToken":"rt_secret_value_1234567890",
            "expiresIn":900,
            "sessionId":"sess-1",
            "deviceId":"android-abc123",
            "user":{
                "id":"u-1",
                "username":"jimmy",
                "displayName":"Jimmy",
                "role":"admin",
                "createdAt":1700000000000,
                "kdf":{"algorithm":"PBKDF2-SHA256","salt":"abcdefghijklmnop","params":{"iterations":600000}}
            }
        }"""
        val auth = CloudClient.json.decodeFromString<CloudAuthResponse>(authJson)
        assertEquals("jimmy", auth.user.username)
        assertEquals("admin", auth.user.role)
        assertEquals(900L, auth.expiresIn)
        assertEquals("android-abc123", auth.deviceId)
    }

    @Test
    fun parsesHeosPlayersVolumeEventsAndEnforcesSafetyCap() {
        val playersLine = """{"heos":{"command":"player/get_players","result":"success","message":""},"payload":[{"name":"Living Room","pid":-123456,"model":"Denon AVR-X3800H","ip":"192.168.0.50"}]}"""
        val players = HeosVolumeController.parsePlayersResponse(playersLine)
        assertNotNull(players)
        assertEquals(1, players!!.size)
        assertEquals(-123456L, players[0].pid)
        assertEquals("Living Room", players[0].name)
        assertEquals("Denon AVR-X3800H", players[0].model)
        assertEquals("192.168.0.50", players[0].ip)

        // Decimal level + mute event
        val evLine = """{"heos":{"command":"event/player_volume_changed","message":"pid=-123456&level=45.5&mute=on"}}"""
        val ev = HeosVolumeController.parseVolumeUpdate(evLine, expectedPid = -123456L)
        assertNotNull(ev)
        assertEquals(46, ev!!.volume)
        assertEquals(true, ev.muted)

        // Different PID is ignored
        assertNull(HeosVolumeController.parseVolumeUpdate(evLine, expectedPid = 999L))

        // "command under process" interim message is ignored
        val interim = """{"heos":{"command":"player/get_volume","result":"success","message":"command under process"}}"""
        assertNull(HeosVolumeController.parseVolumeUpdate(interim, expectedPid = -123456L))

        // Safety cap never lets volume exceed maxVolumeCap
        assertEquals(75, HeosVolumeController.clampVolume(95, maxCap = 75))
        assertEquals(42, HeosVolumeController.clampVolume(42, maxCap = 75))
        assertEquals(0, HeosVolumeController.clampVolume(-5, maxCap = 75))
    }

    @Test
    fun parsesTvDeviceCodeStartAndApprovedPoll() {
        val startJson = """{"code":"482910","formattedCode":"482 910","pollToken":"pt_secret_1234567890","deviceId":"tv-1","verificationUrl":"https://music.example.com/device-login?code=482910","expiresAt":1799999999000,"intervalSeconds":3}"""
        val started = CloudClient.json.decodeFromString<CloudDeviceCodeStart>(startJson)
        assertEquals("482910", started.code)
        assertEquals("482 910", started.formattedCode)
        assertEquals(3, started.intervalSeconds)

        val approvedJson = """{
            "status":"approved",
            "wrappedVaultKey":null,
            "accessToken":"jwt.tv.token",
            "refreshToken":"rt_tv_token_1234567890",
            "expiresIn":900,
            "sessionId":"sess-tv",
            "deviceId":"tv-1",
            "user":{"id":"u-1","username":"jimmy","displayName":"Jimmy","role":"admin","createdAt":1700000000000,"kdf":{"algorithm":"PBKDF2-SHA256","salt":"abcdefghijklmnop","params":{"iterations":600000}}}
        }"""
        val poll = CloudClient.json.decodeFromString<CloudDeviceCodePollResponse>(approvedJson)
        val auth = poll.toAuthResponseOrNull()
        assertNotNull(auth)
        assertEquals("jimmy", auth!!.user.username)
        assertEquals("tv-1", auth.deviceId)
    }

    @Test
    fun parsesDenonAvrTelnetMasterVolumeAndMute() {
        assertEquals("MV05", HeosVolumeController.formatAvrVolumeCommand(5))
        assertEquals("MV45", HeosVolumeController.formatAvrVolumeCommand(45))
        assertEquals("MV98", HeosVolumeController.formatAvrVolumeCommand(100))

        assertEquals(45, HeosVolumeController.parseAvrResponse("MV45")?.volume)
        assertEquals(46, HeosVolumeController.parseAvrResponse("MV455")?.volume)
        assertNull(HeosVolumeController.parseAvrResponse("MVMAX 80"))
        assertEquals(true, HeosVolumeController.parseAvrResponse("MUON")?.muted)
        assertEquals(false, HeosVolumeController.parseAvrResponse("MUOFF")?.muted)
    }

    @Test
    fun standbyTvVisibilityRespectsServerLanAndLocalWifiReachability() {
        val phone = CloudConnectDevice(deviceId = "phone-1", deviceName = "Phone", platform = "android", online = true)
        val homeTv = CloudConnectDevice(
            deviceId = "tv-home",
            deviceName = "Living Room TV",
            platform = "android-tv",
            online = false,
            wakeable = true,
            lanIp = "192.168.1.50",
            pairedForWake = true,
            serverCanWake = true,
        )
        val remoteVpsTv = CloudConnectDevice(
            deviceId = "tv-vps",
            deviceName = "Bedroom TV",
            platform = "android-tv",
            online = false,
            wakeable = true,
            lanIp = "192.168.1.51",
            pairedForWake = true,
            serverCanWake = false,
        )

        // Off-Wi-Fi (e.g. 5G): only server-reachable TV is visible
        val onMobileData = CloudConnectUiState(
            status = CloudConnectStatus.CONNECTED,
            myDeviceId = "phone-1",
            devices = listOf(phone, homeTv, remoteVpsTv),
            lanReachableDeviceIds = emptySet(),
        )
        assertEquals(listOf("tv-home"), onMobileData.standbyWakeableDevices.map { it.deviceId })

        // On same Wi-Fi as remoteVpsTv: both TVs are visible
        val onHomeWifi = onMobileData.copy(lanReachableDeviceIds = setOf("tv-vps"))
        assertEquals(listOf("tv-home", "tv-vps"), onHomeWifi.standbyWakeableDevices.map { it.deviceId })

        // Pure-JVM self-signed X.509 v3 RSA cert generates cleanly
        val (certPem, keyPem) = AndroidTvWakeClient.generateSelfSignedClientCert("NepTune Test")
        assertTrue(certPem.startsWith("-----BEGIN CERTIFICATE-----"))
        assertTrue(keyPem.startsWith("-----BEGIN PRIVATE KEY-----"))
    }

    @Test
    fun lyricsSettingsRoundtripsAcrossCanonicalIds() {
        val current = com.opentune.data.settings.LyricsSettings()
        val reordered = listOf(
            com.opentune.data.settings.LyricsSourceEntry(com.opentune.data.settings.LyricsSource.LRCLIB, true),
            com.opentune.data.settings.LyricsSourceEntry(com.opentune.data.settings.LyricsSource.GENIUS, false),
        ) + com.opentune.data.settings.LyricsSource.entries
            .filter { it != com.opentune.data.settings.LyricsSource.LRCLIB && it != com.opentune.data.settings.LyricsSource.GENIUS }
            .map { com.opentune.data.settings.LyricsSourceEntry(it, it.defaultEnabled) }
        val updated = current.copy(
            sources = reordered,
            preferWordSynced = false,
            paxsenixKey = "pax_secret_123",
        )
        val payload = CloudSync.lyricsSettingsPayload(updated)
        val merged = CloudSync.mergeRemoteLyricsSettings(payload, current)
        assertEquals(false, merged.preferWordSynced)
        assertEquals("pax_secret_123", merged.paxsenixKey)
        assertEquals(com.opentune.data.settings.LyricsSource.LRCLIB, merged.ordered[0].source)
        assertEquals(com.opentune.data.settings.LyricsSource.GENIUS, merged.ordered[1].source)
        assertEquals(false, merged.ordered[1].enabled)
        assertEquals(com.opentune.data.settings.LyricsSource.entries.size, merged.ordered.size)
    }

    @Test
    fun automixSettingsSyncPreservesPerDeviceDisableOverride() {
        val localOptedOut = com.opentune.data.settings.PlaybackSettings(
            automix = true,
            automixDisabledLocally = true,
            automixSeconds = 8,
            tempoMatch = com.opentune.data.settings.TempoMatch.GENTLE,
            automixAlwaysMix = true,
            gaplessAlbums = false,
            transportFade = true,
            transportFadeMs = 1_500,
        )
        org.junit.Assert.assertFalse(localOptedOut.automixActive)

        val payload = CloudSync.playbackSettingsPayload(localOptedOut)
        assertEquals(true, payload["automix"]?.toString()?.toBooleanStrictOrNull())
        assertNull(payload["automixDisabledLocally"])
        assertEquals(8, payload["automixSeconds"]?.toString()?.toIntOrNull())
        assertEquals("\"gentle\"", payload["tempoMatch"]?.toString())
        assertEquals(true, payload["automixAlwaysMix"]?.toString()?.toBooleanStrictOrNull())
        assertEquals(false, payload["gaplessAlbums"]?.toString()?.toBooleanStrictOrNull())
        assertEquals(true, payload["transportFade"]?.toString()?.toBooleanStrictOrNull())
        assertEquals(1_500, payload["transportFadeMs"]?.toString()?.toIntOrNull())

        val remoteUpdate = buildJsonObject {
            put("automix", true)
            put("automixSeconds", 12)
            put("tempoMatch", "off")
            put("automixAlwaysMix", false)
            put("gaplessAlbums", true)
            put("transportFade", false)
            put("transportFadeMs", 2_000)
        }
        val merged = CloudSync.mergeRemotePlaybackSettings(remoteUpdate, localOptedOut)
        assertTrue(merged.automix)
        assertTrue("Local per-device opt-out must survive remote sync", merged.automixDisabledLocally)
        assertEquals(12, merged.automixSeconds)
        assertEquals(com.opentune.data.settings.TempoMatch.OFF, merged.tempoMatch)
        assertEquals(false, merged.automixAlwaysMix)
        assertEquals(true, merged.gaplessAlbums)
        assertEquals(false, merged.transportFade)
        assertEquals(2_000, merged.transportFadeMs)
    }
}
