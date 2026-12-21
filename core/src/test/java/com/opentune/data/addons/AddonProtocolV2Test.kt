package com.opentune.data.addons

import com.opentune.data.isYouTubeId
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class AddonProtocolV2Test {

    @Test fun parsesProtocolV2ManifestFieldsAndCapabilities() {
        val raw = """
            {
              "protocolVersion": 2,
              "id": "soundcloud",
              "name": "SoundCloud",
              "version": "1.0.0",
              "description": "Public SoundCloud tracks",
              "capabilities": ["audio_source", "metadata", "related"],
              "upgradeable": false,
              "login": false,
              "allowDownloads": true
            }
        """.trimIndent()

        val manifest = AddonProtocol.manifest(raw)
        assertEquals(2, manifest.protocolVersion)
        assertTrue(manifest.isV2)
        assertTrue(manifest.supportsAudioSource)
        assertTrue(manifest.supportsMetadata)
        assertTrue(manifest.supportsRelated)
        assertFalse(manifest.upgradeable)
        assertFalse(manifest.login)
        assertFalse(manifest.isLosslessUpgradeSource)
        assertEquals("Public SoundCloud tracks", manifest.description)
    }

    @Test fun legacyV1ManifestDefaultsToLosslessUpgradeSource() {
        val raw = """{"id":"lossless","name":"Lossless","resources":["search","stream"]}"""
        val manifest = AddonProtocol.manifest(raw)
        assertEquals(1, manifest.protocolVersion)
        assertFalse(manifest.isV2)
        assertFalse(manifest.supportsMetadata)
        assertTrue(manifest.isLosslessUpgradeSource)
    }

    @Test fun addonItemIdsEncodeParseAndExcludeFromYouTubeIds() {
        val encoded = AddonItemId.encode("soundcloud", "123456789")
        assertEquals("addon:soundcloud:123456789", encoded)
        assertTrue(AddonItemId.isAddonId(encoded))
        assertEquals("soundcloud" to "123456789", AddonItemId.parse(encoded))
        assertFalse(isYouTubeId(encoded))

        assertNull(AddonItemId.parse("dQw4w9WgXcQ"))
        assertNull(AddonItemId.parse("addon:broken"))
        assertNull(AddonItemId.parse("addon::123"))
        assertTrue(isYouTubeId("dQw4w9WgXcQ"))
    }

    @Test fun parsesSearchV2TrackAndRelatedResponses() {
        val searchJson = """
            {
              "tracks": [
                {
                  "id": "123",
                  "title": "Warehouse Dub",
                  "artist": "DJ Test",
                  "artistId": "99",
                  "duration": 215.5,
                  "artworkURL": "https://i1.sndcdn.com/art-t500x500.jpg",
                  "playable": true,
                  "format": "mp3"
                }
              ],
              "artists": [
                {"id": "99", "name": "DJ Test", "followers": 1200, "trackCount": 14}
              ],
              "nextCursor": "20"
            }
        """.trimIndent()

        val result = AddonProtocol.searchV2(searchJson)
        assertEquals(1, result.tracks.size)
        assertEquals("123", result.tracks.first().id)
        assertEquals("99", result.tracks.first().artistId)
        assertEquals(215500L, result.tracks.first().durationMs)
        assertEquals(1, result.artists.size)
        assertEquals("20", result.nextCursor)

        val related = AddonProtocol.related(searchJson)
        assertEquals(1, related.size)
        assertEquals("Warehouse Dub", related.first().title)

        val track = AddonProtocol.track("""{"track":{"id":"456","title":"Solo","artist":"Artist","duration":120}}""")
        assertEquals("456", track.id)
        assertEquals(120000L, track.durationMs)
    }

    @Test fun convertsAddonTrackToNamespacedSong() {
        val manifest = AddonManifest(
            id = "soundcloud",
            name = "SoundCloud",
            version = "1.0.0",
            protocolVersion = 2,
            capabilities = setOf(AddonCapability.AUDIO_SOURCE, AddonCapability.METADATA, AddonCapability.RELATED),
            upgradeable = false,
            login = false,
        )
        val addon = AudioAddon(key = "k1", base = "https://sc.example/", manifest = manifest)
        val track = AddonTrack(
            id = "98765",
            title = "Night Drive",
            artist = "Synth Lab",
            album = null,
            durationMs = 185_000L,
            artwork = "https://i1.sndcdn.com/art-t500x500.jpg",
            streamUrl = null,
            format = "mp3",
            artistId = "42",
        )

        val song = AddonCatalog.toSong(addon, track)
        assertEquals("addon:soundcloud:98765", song.videoId)
        assertEquals("Night Drive", song.title)
        assertEquals("Synth Lab", song.artist)
        assertEquals("3:05", song.durationText)
        assertEquals("addon:soundcloud:artist:42", song.artistId)
        assertEquals("SoundCloud", song.queueSource)
    }
}
