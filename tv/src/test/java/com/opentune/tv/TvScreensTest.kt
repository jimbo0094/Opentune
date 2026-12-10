package com.opentune.tv

import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.test.core.app.ApplicationProvider
import com.opentune.data.library.LibraryStore
import com.opentune.data.lyrics.LyricLine
import com.opentune.data.lyrics.Lyrics
import com.opentune.data.model.BrowseItem
import com.opentune.data.model.BrowseType
import com.opentune.data.model.SearchResult
import com.opentune.data.model.Song
import com.opentune.data.settings.AppSettings
import com.opentune.playback.AudioFormatInfo
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The TV app on a 1080p television: what each page shows, and that the remote's arrows and OK drive it. */
@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w960dp-h540dp-land-television-xhdpi", application = android.app.Application::class)
class TvScreensTest {
    @get:Rule val compose = createAndroidComposeRule<androidx.activity.ComponentActivity>()
    private lateinit var player: TvPlayer
    private lateinit var nav: TvNav

    @Before fun setUp() {
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        AppSettings.init(app)
        LibraryStore.init(app)
        player = TvPlayer(app, connectNow = false)
        nav = TvNav(mutableStateListOf<Dest>(Dest.Home), player)
    }

    /** Draws [content] with the remote driving, as on a TV: arrows move focus, and focus rings show. */
    private fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
        var modes: androidx.compose.ui.input.InputModeManager? = null
        compose.setContent {
            modes = androidx.compose.ui.platform.LocalInputModeManager.current
            TvTheme {
                androidx.compose.foundation.layout.Box(
                    androidx.compose.ui.Modifier.fillMaxSize().background(TvColors.Background),
                ) { content() }
            }
        }
        compose.runOnIdle { modes!!.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard) }
        compose.waitForIdle()
    }

    private fun song(n: Int) = Song("id$n", "Song $n", "Artist $n", null, "3:0$n")

    @Test fun theBarNamesTheTabsAndOkOpensOne() {
        show { TvRoot(player) }
        compose.waitForIdle()
        listOf("Home", "Explore", "Library", "Now Playing").forEach { compose.onNodeWithText(it).assertExists() }
        compose.onNodeWithText("Library").performClick()
        compose.waitForIdle()
        compose.onNodeWithText("Your music").assertExists()
        save("tv-library")
    }

    @Test fun rightArrowMovesAlongTheBarAndOkOpens() {
        show { TvRoot(player) }
        compose.onNodeWithText("Home").requestFocus()
        compose.onNodeWithText("Home").assertIsFocused()
        compose.onNodeWithText("Home").performKeyInput { pressKey(Key.DirectionRight) }
        compose.waitForIdle()
        compose.onNodeWithText("Explore").assertIsFocused()
        compose.onNodeWithText("Explore").performKeyInput { pressKey(Key.DirectionRight) }
        compose.waitForIdle()
        compose.onNodeWithText("Library").assertIsFocused()
        // OK opens it; the library needs no network, so its first row is there at once.
        compose.onNodeWithText("Library").performKeyInput { pressKey(Key.DirectionCenter) }
        compose.waitForIdle()
        compose.onNodeWithText("Your music").assertExists()
    }

    @Test fun aSpokenSearchLandsInTheSearchField() {
        nav.pendingSearch = "Pink Floyd"
        show { SearchScreen(nav) }
        compose.onNodeWithText("Pink Floyd").assertExists()
        assertEquals(null, nav.pendingSearch)
    }

    @Test fun backReturnsFromAPageToTheOneBeneath() {
        nav.open(Dest.Liked)
        assertEquals(Dest.Liked, nav.current)
        assertTrue(nav.back())
        assertEquals(Dest.Home, nav.current)
        assertTrue(!nav.back())
    }

    @Test fun likedSongsListWithPlayAndShuffle() {
        LibraryStore.setLiked(song(1), true)
        LibraryStore.setLiked(song(2), true)
        show { LikedScreen(nav) }
        compose.waitForIdle()
        compose.onNodeWithText("Liked songs").assertExists()
        compose.onNodeWithText("Play").assertExists()
        compose.onNodeWithText("Shuffle").assertExists()
        compose.onNodeWithText("Song 1").assertExists()
        save("tv-liked")
    }

    @Test fun nothingPlayingSaysSoAndOffersHome() {
        nav.open(Dest.NowPlaying)
        show { NowPlayingScreen(nav) }
        compose.waitForIdle()
        compose.onNodeWithText("Nothing is playing").assertExists()
        compose.onNodeWithText("Go to Home").performClick()
        assertEquals(Dest.Home, nav.current)
    }

    @Test fun syncedLyricsShowTheLinesAndTheSeekBarTheTimes() {
        val lines = listOf("Hello", "darkness", "my old friend").mapIndexed { i, t ->
            LyricLine(
                i * 4_000L,
                i * 4_000L + 3_000,
                t,
                listOf(com.opentune.data.lyrics.LyricWord(t, i * 4_000L, i * 4_000L + 1_500)),
                false,
            )
        }
        show {
            androidx.compose.foundation.layout.Column {
                androidx.compose.foundation.layout.Box(
                    androidx.compose.ui.Modifier.weight(1f, fill = false),
                ) {
                    TvSyncedLyrics(Lyrics.Synced(lines, "test"), position = { 4_500L })
                }
                SeekBar(position = 65_000, duration = 200_000, onSeekBy = {})
            }
        }
        compose.waitForIdle()
        lines.forEach { compose.onNodeWithText(it.text).assertExists() }
        compose.onNodeWithText("1:05").assertExists()
        compose.onNodeWithText("-2:15").assertExists()
        save("tv-lyrics")
    }

    @Test fun settingsOffersSignInWhenSignedOut() {
        show { SettingsScreen(nav) }
        compose.waitForIdle()
        compose.onNodeWithText("Use your phone to bring your YouTube Music account here").assertExists()
        compose.onNodeWithText("Streaming quality").assertExists()
        compose.onNode(androidx.compose.ui.test.hasScrollAction())
            .performScrollToNode(androidx.compose.ui.test.hasText("Bit-perfect output"))
        compose.waitForIdle()
        compose.onNodeWithText("Output precision").assertExists()
        compose.onNodeWithText("Bit-perfect output").assertExists()
        compose.onNode(androidx.compose.ui.test.hasScrollAction())
            .performScrollToNode(androidx.compose.ui.test.hasText("Lyrics sources"))
        compose.waitForIdle()
        compose.onNodeWithText("Show lyrics by default").assertExists()
        compose.onNodeWithText("Lyrics sources").assertExists()
        save("tv-settings")
    }

    @Test fun settingsShowsAutomixParityAndPerDeviceOverride() {
        AppSettings.updatePlayback { it.copy(automix = true, automixDisabledLocally = false, transportFade = true) }
        try {
            show { SettingsScreen(nav) }
            compose.waitForIdle()
            val list = compose.onNode(androidx.compose.ui.test.hasScrollAction())
            list.performScrollToNode(androidx.compose.ui.test.hasText("Automix"))
            compose.onNodeWithText("Automix").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Automix on this device"))
            compose.onNodeWithText("Automix on this device").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Automix length"))
            compose.onNodeWithText("Automix length").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Tempo match"))
            compose.onNodeWithText("Tempo match").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Always mix"))
            compose.onNodeWithText("Always mix").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Keep albums gapless"))
            compose.onNodeWithText("Keep albums gapless").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Fade on pause and skip"))
            compose.onNodeWithText("Fade on pause and skip").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Fade length"))
            compose.onNodeWithText("Fade length").assertExists()
            list.performScrollToNode(androidx.compose.ui.test.hasText("Animated covers"))
            compose.onNodeWithText("Animated covers").assertExists()
            compose.onNodeWithText("Animated cover quality").assertExists()
        } finally {
            AppSettings.updatePlayback {
                it.copy(automix = false, automixDisabledLocally = false, transportFade = false)
            }
        }
        com.opentune.data.settings.AutomixPerformance.entries.forEach { perf ->
            val summary = tvAutomixPerformanceSummary(perf)
            org.junit.Assert.assertFalse("TV summary must not mention battery: $summary", summary.contains("battery", ignoreCase = true))
        }
    }

    @Test fun bitPerfectOptionsAndSummariesCoverHdmiSafely() {
        val withAndroid14 = tvBitPerfectOptions(usbAndroidSupported = true)
        assertTrue(com.opentune.data.settings.BitPerfectOutput.HDMI in withAndroid14)
        assertTrue(com.opentune.data.settings.BitPerfectOutput.USB_ANDROID in withAndroid14)
        org.junit.Assert.assertFalse(com.opentune.data.settings.BitPerfectOutput.HEADPHONE_JACK in withAndroid14)
        assertEquals(com.opentune.data.settings.BitPerfectOutput.OFF, withAndroid14.first())

        val olderAndroid = tvBitPerfectOptions(usbAndroidSupported = false)
        org.junit.Assert.assertFalse(com.opentune.data.settings.BitPerfectOutput.USB_ANDROID in olderAndroid)
        assertTrue(com.opentune.data.settings.BitPerfectOutput.HDMI in olderAndroid)

        val activeText = bitPerfectStatusSummary(
            com.opentune.data.settings.BitPerfectOutput.HDMI,
            com.opentune.playback.BitPerfectUsb.Status.Active("HDMI / eARC", 96_000, 24),
        )
        assertTrue(activeText.contains("Active on HDMI / eARC (24-bit / 96 kHz)"))

        val fallbackText = bitPerfectStatusSummary(
            com.opentune.data.settings.BitPerfectOutput.HDMI,
            com.opentune.playback.BitPerfectUsb.Status.NoMatch(96_000, 24),
        )
        assertTrue(fallbackText.contains("using standard playback"))
    }

    @Test fun dynamicLyricsColumnPreservesStateAcrossTrackChanges() {
        AppSettings.updateUi { it.copy(tvPlayerLyricsByDefault = true) }
        player.resetSessionLyricsOverride()
        compose.waitForIdle()
        // Starts centered while searching on initial open
        org.junit.Assert.assertFalse(player.lyricsColumnOpen.value)

        val foundLyrics = Lyrics.Plain("line 1\nline 2", "test")
        player.setLyricsStateForTest(TvLyricsState.Found(foundLyrics))
        compose.waitForIdle()
        assertTrue(player.lyricsColumnOpen.value)

        // Switching to next song enters Loading: keep 2-column layout open while searching
        player.setLyricsStateForTest(TvLyricsState.Loading)
        compose.waitForIdle()
        assertTrue(player.lyricsColumnOpen.value)

        // Search finishes with no lyrics: collapse back to centered 1-column layout
        player.setLyricsStateForTest(TvLyricsState.NotFound)
        compose.waitForIdle()
        org.junit.Assert.assertFalse(player.lyricsColumnOpen.value)

        // Next song while centered: stay centered while searching until a song finds lyrics
        player.setLyricsStateForTest(TvLyricsState.Loading)
        compose.waitForIdle()
        org.junit.Assert.assertFalse(player.lyricsColumnOpen.value)

        player.setLyricsStateForTest(TvLyricsState.Found(foundLyrics))
        compose.waitForIdle()
        assertTrue(player.lyricsColumnOpen.value)
    }

    @Test fun sessionLyricsToggleDoesNotOverwritePermanentDefault() {
        AppSettings.updateUi { it.copy(tvPlayerLyricsByDefault = true) }
        player.resetSessionLyricsOverride()
        player.setLyricsStateForTest(TvLyricsState.Found(Lyrics.Plain("hello", "test")))
        compose.waitForIdle()
        assertTrue(player.lyricsEnabledInSession.value)
        assertTrue(player.lyricsColumnOpen.value)

        // Turn off for this session only: permanent setting stays true
        player.setSessionLyricsEnabled(false)
        compose.waitForIdle()
        org.junit.Assert.assertFalse(player.lyricsEnabledInSession.value)
        org.junit.Assert.assertFalse(player.lyricsColumnOpen.value)
        assertTrue(AppSettings.ui.value.tvPlayerLyricsByDefault)

        // Permanent setting off -> new session starts off
        AppSettings.updateUi { it.copy(tvPlayerLyricsByDefault = false) }
        player.resetSessionLyricsOverride()
        compose.waitForIdle()
        org.junit.Assert.assertFalse(player.lyricsEnabledInSession.value)
        org.junit.Assert.assertFalse(player.lyricsColumnOpen.value)

        // Re-enable in session temporarily
        player.toggleSessionLyrics()
        compose.waitForIdle()
        assertTrue(player.lyricsEnabledInSession.value)
        assertTrue(player.lyricsColumnOpen.value)
        org.junit.Assert.assertFalse(AppSettings.ui.value.tvPlayerLyricsByDefault)

        AppSettings.updateUi { it.copy(tvPlayerLyricsByDefault = true) }
        player.resetSessionLyricsOverride()
        compose.waitForIdle()
    }

    @Test fun clockReadsHoursOnlyWhenNeeded() {
        assertEquals("0:00", clock(0))
        assertEquals("3:07", clock(187_400))
        assertEquals("1:02:03", clock(3_723_000))
        assertEquals("0:00", clock(-5))
    }

    @Test fun theFormatLineNamesDolbyAndTheRest() {
        val atmos = AudioFormatInfo("ec+3", 768, 48_000, 6, mime = "audio/eac3-joc")
        assertEquals("Dolby Atmos · 48 kHz · 768 kbps", TvPlayer.formatLine(atmos, null))
        assertEquals("", TvPlayer.formatLine(null, null))
    }

    @Test fun qualityBadgeTiersMatchWeb() {
        assertEquals(TvQualityBadge("Good Quality", lossless = false), TvPlayer.qualityBadge(AudioFormatInfo("opus", 160, 48_000, 2), measured = null))
        assertEquals(TvQualityBadge("Good Quality · upgrading", lossless = false), TvPlayer.qualityBadge(AudioFormatInfo("opus", 160, 48_000, 2), upgrading = true, measured = null))
        assertEquals(TvQualityBadge("High Quality", lossless = false), TvPlayer.qualityBadge(AudioFormatInfo("aac", 320, 44_100, 2), source = com.opentune.data.NerdStats.Source("JioSaavn"), measured = null))
        assertEquals(TvQualityBadge("Lossless", lossless = true), TvPlayer.qualityBadge(AudioFormatInfo("flac", 920, 44_100, 2, bitDepth = 16), measured = null))
        assertEquals(TvQualityBadge("Hi-Res Lossless", lossless = true), TvPlayer.qualityBadge(AudioFormatInfo("flac", 1514, 96_000, 2, bitDepth = 24), measured = null))
        assertEquals(TvQualityBadge("5.1", lossless = false, dolby = "Dolby Atmos"), TvPlayer.qualityBadge(AudioFormatInfo("ec+3", 768, 48_000, 6, mime = "audio/eac3-joc"), measured = null))
        assertEquals(TvQualityBadge("Hi-Res Lossless", lossless = true, directOutput = true), TvPlayer.qualityBadge(AudioFormatInfo("flac", 1514, 96_000, 2, bitDepth = 24), measured = null, directOutput = true))
        assertEquals(null, TvPlayer.qualityBadge(null, measured = null))
    }

    @Test fun seekBarShowsDirectOutputIconOnlyWhenDirect() {
        show {
            SeekBar(
                position = 30_000L,
                duration = 180_000L,
                onSeekBy = {},
                quality = TvQualityBadge("Lossless", lossless = true, directOutput = true),
            )
        }
        compose.waitForIdle()
        compose.onNodeWithText("Lossless").assertExists()
        compose.onNodeWithContentDescription("Direct output").assertExists()
    }

    @Test fun playingFromHeaderHidesFallbackAndShowsPlaylistOrRemote() {
        val bare = song(1)
        assertEquals(null, TvPlayer.playingFromHeader(bare, null))
        assertEquals("PLAYING FROM" to "Chill Mix", TvPlayer.playingFromHeader(bare.copy(playbackSource = "Chill Mix"), null))
        assertEquals("PLAYING FROM" to "Synthwave Radio", TvPlayer.playingFromHeader(bare.copy(radioName = "Synthwave Radio"), null))
        assertEquals("PLAYING ON" to "Living Room Phone", TvPlayer.playingFromHeader(bare.copy(playbackSource = "Chill Mix"), "Living Room Phone"))
    }

    @Test fun searchSortsRowsIntoSongsArtistsAlbumsAndPlaylists() {
        fun browse(id: String, type: BrowseType) = SearchResult.Browse(BrowseItem(id, id, "", null, type))
        val found = Found.of(listOf(
            SearchResult.TopTrack(song(1)), SearchResult.Track(song(2)), SearchResult.Track(song(1)),
            browse("a", BrowseType.ARTIST), browse("b", BrowseType.ALBUM), browse("c", BrowseType.PLAYLIST),
        ))
        assertEquals(listOf("id1", "id2"), found.songs.map { it.videoId })
        assertEquals(listOf("a"), found.artists.map { it.browseId })
        assertEquals(listOf("b"), found.albums.map { it.browseId })
        assertEquals(listOf("c"), found.playlists.map { it.browseId })
    }

    private fun save(name: String) {
        compose.waitForIdle()
        val view = compose.activity.window.decorView
        val bitmap = Bitmap.createBitmap(view.width.coerceAtLeast(1), view.height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
        view.draw(android.graphics.Canvas(bitmap))
        val file = File("build/screenshots/$name.png").apply { parentFile!!.mkdirs() }
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
