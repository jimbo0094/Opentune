package com.opentune.tv

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ApplicationProvider
import com.opentune.data.library.LibraryStore
import com.opentune.data.model.Song
import com.opentune.data.settings.AppSettings
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w960dp-h540dp-land-television-xhdpi", application = android.app.Application::class)
class TvMusicVideoTest {
    @get:Rule val compose = createAndroidComposeRule<androidx.activity.ComponentActivity>()
    private lateinit var player: TvPlayer
    private lateinit var nav: TvNav

    @Before fun setUp() {
        val app = ApplicationProvider.getApplicationContext<android.app.Application>()
        AppSettings.init(app)
        LibraryStore.init(app)
        player = TvPlayer(app, connectNow = false)
        nav = TvNav(mutableStateListOf<Dest>(Dest.Home), player)
        AppSettings.updateUi { it.copy(tvPlayerMusicVideoByDefault = false) }
        player.resetSessionMusicVideoOverride()
        player.setMusicVideoStateForTest(TvVideoState.Idle)
        player.setPlayingForTest(null)
    }

    private fun show(content: @androidx.compose.runtime.Composable () -> Unit) {
        var modes: androidx.compose.ui.input.InputModeManager? = null
        compose.setContent {
            modes = LocalInputModeManager.current
            TvTheme {
                Box(Modifier.fillMaxSize().background(TvColors.Background)) { content() }
            }
        }
        compose.runOnIdle { modes!!.requestInputMode(androidx.compose.ui.input.InputMode.Keyboard) }
        compose.waitForIdle()
    }

    private fun testSong() = Song("vid1", "Midnight Signal", "NepTune", "Neon Album", "3:42")

    @Test fun settingsShowsAndTogglesMusicVideoPlayerDefault() {
        try {
            show { SettingsScreen(nav) }
            compose.waitForIdle()
            compose.onNode(hasScrollAction()).performScrollToNode(hasText("Music video player"))
            compose.waitForIdle()
            compose.onNodeWithText("Music video player").assertExists()
            assertFalse(AppSettings.ui.value.tvPlayerMusicVideoByDefault)

            player.setSessionMusicVideoEnabled(true)
            assertTrue(player.musicVideoEnabledInSession.value)

            compose.onNodeWithText("Music video player").performClick()
            compose.waitForIdle()
            assertTrue(AppSettings.ui.value.tvPlayerMusicVideoByDefault)
            assertTrue(player.musicVideoEnabledInSession.value)

            compose.onNodeWithText("Music video player").performClick()
            compose.waitForIdle()
            assertFalse(AppSettings.ui.value.tvPlayerMusicVideoByDefault)
            assertFalse(player.musicVideoEnabledInSession.value)
        } finally {
            AppSettings.updateUi { it.copy(tvPlayerMusicVideoByDefault = false) }
            player.resetSessionMusicVideoOverride()
        }
    }

    @Test fun sessionMusicVideoToggleDoesNotOverwritePermanentDefault() {
        try {
            AppSettings.updateUi { it.copy(tvPlayerMusicVideoByDefault = false) }
            player.resetSessionMusicVideoOverride()
            compose.waitForIdle()
            assertFalse(player.musicVideoEnabledInSession.value)

            player.toggleSessionMusicVideo()
            compose.waitForIdle()
            assertTrue(player.musicVideoEnabledInSession.value)
            assertFalse(AppSettings.ui.value.tvPlayerMusicVideoByDefault)

            // Simulates closing & reopening the app: session override clears back to permanent default.
            player.resetSessionMusicVideoOverride()
            compose.waitForIdle()
            assertFalse(player.musicVideoEnabledInSession.value)
        } finally {
            AppSettings.updateUi { it.copy(tvPlayerMusicVideoByDefault = false) }
            player.resetSessionMusicVideoOverride()
        }
    }

    @Test fun playerSwitchesToMusicVideoModeWithQueueAndNoLyrics() {
        val song = testSong()
        show { PlayerBody(nav, song) }
        compose.waitForIdle()

        val queueBounds = compose.onNodeWithContentDescription("Queue").fetchSemanticsNode().boundsInRoot
        val videoBounds = compose.onNodeWithContentDescription("Music video").fetchSemanticsNode().boundsInRoot
        // Music video button sits directly to the right of Queue (Up Next).
        assertTrue(videoBounds.left > queueBounds.right)

        compose.onNodeWithContentDescription("Music video").performClick()
        compose.mainClock.advanceTimeBy(400L)
        compose.waitForIdle()

        // Music Video view shows return button + Up Next Queue, and hides Lyrics completely.
        compose.onNodeWithContentDescription("Back to audio player").assertExists()
        compose.onNodeWithContentDescription("Queue").assertExists()
        compose.onNodeWithContentDescription("Show lyrics").assertDoesNotExist()
        compose.onNodeWithContentDescription("Hide lyrics").assertDoesNotExist()

        // Up Next drawer works inside Music Video mode.
        compose.onNodeWithContentDescription("Queue").performClick()
        compose.mainClock.advanceTimeBy(300L)
        compose.waitForIdle()
        compose.onNodeWithText("Up Next").assertExists()

        // Returning to original audio player view does not mutate the permanent default.
        compose.onNodeWithContentDescription("Back to audio player").performClick()
        compose.mainClock.advanceTimeBy(400L)
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Music video").assertExists()
        assertFalse(AppSettings.ui.value.tvPlayerMusicVideoByDefault)
    }

    @Test fun remoteUpWakesAutoHiddenControlsCleanly() {
        val song = testSong()
        compose.mainClock.autoAdvance = false
        try {
            player.setPlayingForTest(true)
            show { TvMusicVideoView(nav = nav, song = song, videoState = TvVideoState.Idle) }
            compose.mainClock.advanceTimeBy(100L)
            compose.waitForIdle()

            // Initially controls are visible while playing.
            compose.onNodeWithContentDescription("Back to audio player").assertExists()
            compose.onNodeWithContentDescription("Pause").assertExists()

            // Let the 4.5s inactivity timer + 320ms exit fade auto-hide controls.
            compose.mainClock.advanceTimeBy(4_900L)
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Back to audio player").assertDoesNotExist()
            compose.onNodeWithTag("video_idle_surface").assertIsFocused()

            // Pressing Up wakes controls cleanly without pausing playback.
            compose.onNodeWithTag("video_idle_surface").performKeyInput { pressKey(Key.DirectionUp) }
            flushKeyTick(350L)

            compose.onNodeWithContentDescription("Back to audio player").assertExists()
            compose.onNodeWithContentDescription("Queue").assertExists()
            compose.onNodeWithContentDescription("Pause").assertExists()
            assertTrue(player.isPlaying.value)
        } finally {
            compose.mainClock.autoAdvance = true
        }
    }

    private fun flushKeyTick(advanceMs: Long) {
        compose.runOnUiThread { androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications() }
        compose.mainClock.advanceTimeBy(advanceMs)
        compose.waitForIdle()
    }

    @Test fun remoteOkWakesAutoHiddenControlsWithoutTogglingPlaybackThenSecondOkPauses() {
        val song = testSong()
        compose.mainClock.autoAdvance = false
        try {
            player.setPlayingForTest(true)
            show { TvMusicVideoView(nav = nav, song = song, videoState = TvVideoState.Idle) }
            compose.mainClock.advanceTimeBy(100L)
            compose.waitForIdle()

            // Auto-hide after 4.5s + exit fade.
            compose.mainClock.advanceTimeBy(4_900L)
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Back to audio player").assertDoesNotExist()
            compose.onNodeWithTag("video_idle_surface").assertIsFocused()

            // First OK wakes controls without toggling Play/Pause.
            compose.onNodeWithTag("video_idle_surface").performKeyInput { pressKey(Key.DirectionCenter) }
            flushKeyTick(350L)

            compose.onNodeWithContentDescription("Back to audio player").assertExists()
            compose.onNodeWithContentDescription("Pause").assertExists()
            assertTrue(player.isPlaying.value)

            // Second OK acts on the focused Play/Pause button and pauses playback.
            compose.onNodeWithContentDescription("Pause").performKeyInput { pressKey(Key.DirectionCenter) }
            flushKeyTick(150L)
            assertFalse(player.isPlaying.value)
            compose.onNodeWithContentDescription("Play").assertExists()

            // While paused, controls remain visible past the idle timeout.
            compose.mainClock.advanceTimeBy(5_000L)
            compose.waitForIdle()
            compose.onNodeWithContentDescription("Back to audio player").assertExists()
        } finally {
            compose.mainClock.autoAdvance = true
        }
    }

    @Test fun readyStateShowsBufferingPillOverCoverBeforeFirstFrame() {
        val song = testSong()
        val stream = com.opentune.data.innertube.StreamResolver.VideoStream(
            videoId = song.videoId,
            url = "mock://video",
            width = 1920,
            height = 1080,
            kbps = 2900,
            mimeType = "video/mp4; codecs=\"avc1.640028\"",
            durationMs = 222_000L,
        )
        show { TvMusicVideoView(nav = nav, song = song, videoState = TvVideoState.Ready(song.videoId, stream)) }
        compose.waitForIdle()
        compose.onNodeWithText("Buffering music video…").assertExists()
    }

    @Test fun autoMinimizesToAudioWithLyricsOnUnavailableThenAutoMaximizesOnReadyVideo() {
        val song = testSong()
        val stream = com.opentune.data.innertube.StreamResolver.VideoStream(
            videoId = "mv2",
            url = "mock://video2",
            width = 1920,
            height = 1080,
            kbps = 2900,
            mimeType = "video/mp4; codecs=\"avc1.640028\"",
            durationMs = 222_000L,
            audioUrl = "mock://audio2",
            audioKbps = 128,
            audioMimeType = "audio/mp4",
        )
        try {
            player.setSessionLyricsEnabled(true)
            player.setLyricsStateForTest(TvLyricsState.Found(com.opentune.data.lyrics.Lyrics.Plain("verse line one", "test")))
            player.setSessionMusicVideoEnabled(true)
            player.setMusicVideoStateForTest(TvVideoState.Ready(song.videoId, stream))

            show { PlayerBody(nav, song) }
            compose.waitForIdle()
            assertTrue(player.showMusicVideoPlayer.value)
            compose.onNodeWithContentDescription("Back to audio player").assertExists()

            // Track has no music video -> minimizes back to audio view with lyrics visible.
            player.setMusicVideoStateForTest(TvVideoState.Unavailable(song.videoId))
            compose.mainClock.advanceTimeBy(400L)
            compose.waitForIdle()
            assertFalse(player.showMusicVideoPlayer.value)
            compose.onNodeWithContentDescription("Back to audio player").assertDoesNotExist()
            compose.onNodeWithContentDescription("Music video").assertExists()
            compose.onNodeWithText("verse line one").assertExists()

            // Next track has a video -> maximizes back into TvMusicVideoView automatically.
            player.setMusicVideoStateForTest(TvVideoState.Ready("song2", stream))
            compose.mainClock.advanceTimeBy(400L)
            compose.waitForIdle()
            assertTrue(player.showMusicVideoPlayer.value)
            compose.onNodeWithContentDescription("Back to audio player").assertExists()
        } finally {
            player.resetSessionLyricsOverride()
            player.setLyricsStateForTest(null)
            player.setMusicVideoStateForTest(null)
            player.resetSessionMusicVideoOverride()
        }
    }
}
