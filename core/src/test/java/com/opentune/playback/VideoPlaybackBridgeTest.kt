package com.opentune.playback

import com.opentune.data.innertube.StreamResolver
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class VideoPlaybackBridgeTest {

    @After fun tearDown() {
        VideoPlaybackBridge.onActiveSongChanged(null)
        VideoPlaybackBridge.setVideoModeEnabled(false)
    }

    @Test fun defaultsOffSoMobilePlaybackRemainsUntouched() {
        assertFalse(VideoPlaybackBridge.videoModeEnabled.value)
        assertFalse(VideoPlaybackBridge.shouldSuppressExternalAudioFor("song1"))
    }

    @Test fun preloadingNextSongDoesNotClobberActiveVideoState() {
        val stream1 = StreamResolver.VideoStream(
            videoId = "mv1",
            url = "https://example.com/v1.mp4",
            width = 1920,
            height = 1080,
            kbps = 2900,
            mimeType = "video/mp4",
            durationMs = 200_000L,
            audioUrl = "https://example.com/a1.m4a",
            audioKbps = 128,
            audioMimeType = "audio/mp4",
        )
        VideoPlaybackBridge.setVideoModeEnabled(true)
        VideoPlaybackBridge.onActiveSongChanged("song1")
        VideoPlaybackBridge.onSongResolved("song1", stream1)
        VideoPlaybackBridge.markFirstFrameDrawn("song1")

        // Preloading track 2 ahead of track 1 transition must not replace song1's Ready state.
        VideoPlaybackBridge.onLoading("song2")
        VideoPlaybackBridge.onSongResolved("song2", null)

        val current = VideoPlaybackBridge.trackState.value
        assertTrue(current is VideoModeTrackState.Ready)
        assertEquals("song1", (current as VideoModeTrackState.Ready).songId)
        assertTrue(current.frameDrawn)
        assertTrue(VideoPlaybackBridge.isActiveVideoFor("song1"))
        assertTrue(VideoPlaybackBridge.shouldSuppressExternalAudioFor("song1"))
    }

    @Test fun unavailableClearsExternalAudioSuppressionAndPreservesTrackIdentityInFallbackUri() {
        VideoPlaybackBridge.setVideoModeEnabled(true)
        VideoPlaybackBridge.onActiveSongChanged("songNoVideo")
        assertTrue(VideoPlaybackBridge.shouldSuppressExternalAudioFor("songNoVideo"))

        VideoPlaybackBridge.onSongResolved("songNoVideo", null)
        assertTrue(VideoPlaybackBridge.trackState.value is VideoModeTrackState.Unavailable)
        assertTrue(VideoPlaybackBridge.isKnownUnavailable("songNoVideo"))
        assertFalse(VideoPlaybackBridge.shouldSuppressExternalAudioFor("songNoVideo"))

        val fallback = VideoPlaybackBridge.videoFallbackUri("songNoVideo")
        assertEquals("songNoVideo", videoIdOf(fallback))
        assertTrue(VideoPlaybackBridge.isVideoFallbackUri(fallback))
        assertFalse(VideoPlaybackBridge.isVideoFallbackUri(streamUri("songNoVideo", upgraded = false)))
    }

    @Test fun ignoreTracksWithoutVideoProtectsGraceSongThenDropsSubsequentTracks() {
        VideoPlaybackBridge.setVideoModeEnabled(true)
        val graceId = "initialAudioOnly"
        // Even with ignore enabled, the first song the listener started video mode on finishes cleanly.
        assertFalse(VideoPlaybackBridge.shouldIgnoreNonVideoTrack(graceId, ignoreSettingEnabled = true, graceSongId = graceId))
        // Any later song without video is ignored when the setting is on, and kept when off.
        assertTrue(VideoPlaybackBridge.shouldIgnoreNonVideoTrack("nextAudioOnly", ignoreSettingEnabled = true, graceSongId = graceId))
        assertFalse(VideoPlaybackBridge.shouldIgnoreNonVideoTrack("nextAudioOnly", ignoreSettingEnabled = false, graceSongId = graceId))
        // After leaving the grace song (graceSongId == null), subsequent non-video tracks are dropped.
        assertTrue(VideoPlaybackBridge.shouldIgnoreNonVideoTrack(graceId, ignoreSettingEnabled = true, graceSongId = null))
    }
}
