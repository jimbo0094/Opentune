package com.opentune.playback

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.SurfaceView
import android.view.TextureView
import androidx.core.net.toUri
import androidx.media3.exoplayer.ExoPlayer
import com.opentune.data.innertube.StreamResolver
import java.lang.ref.WeakReference
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Playback-wide state of the active song in TV Music Video mode. */
sealed interface VideoModeTrackState {
    data object Idle : VideoModeTrackState
    data class Loading(val songId: String) : VideoModeTrackState
    data class Ready(
        val songId: String,
        val stream: StreamResolver.VideoStream,
        val frameDrawn: Boolean = false,
    ) : VideoModeTrackState
    data class Unavailable(val songId: String) : VideoModeTrackState
}

/**
 * Shared coordinator between TV UI ([TvPlayer] / [TvMusicVideoView]) and [PlaybackService].
 * Keeps Music Video playback, video-audio Track state, SurfaceView/TextureView attachment, and
 * external Hi-Res/Automix suppression strictly synchronized in-process without touching mobile.
 */
object VideoPlaybackBridge {
    private val mainHandler = Handler(Looper.getMainLooper())

    private val _videoModeEnabled = MutableStateFlow(false)
    val videoModeEnabled: StateFlow<Boolean> = _videoModeEnabled.asStateFlow()

    private val _trackState = MutableStateFlow<VideoModeTrackState>(VideoModeTrackState.Idle)
    val trackState: StateFlow<VideoModeTrackState> = _trackState.asStateFlow()

    @Volatile private var boundPlayer: WeakReference<ExoPlayer>? = null
    @Volatile private var boundSurfaceView: WeakReference<SurfaceView>? = null
    @Volatile private var boundSurface: WeakReference<TextureView>? = null
    @Volatile private var activeSongId: String? = null

    fun setVideoModeEnabled(enabled: Boolean) {
        if (_videoModeEnabled.value == enabled) return
        _videoModeEnabled.value = enabled
        if (!enabled) {
            _trackState.value = VideoModeTrackState.Idle
            syncSurface()
        }
    }

    fun bindPlayer(player: ExoPlayer?) {
        boundPlayer = player?.let(::WeakReference)
        syncSurface()
    }

    fun attachSurfaceView(view: SurfaceView?) {
        boundSurfaceView = view?.let(::WeakReference)
        syncSurface()
    }

    fun detachSurfaceView(view: SurfaceView?) {
        val current = boundSurfaceView?.get()
        if (current !== view) return
        boundSurfaceView = null
        val player = boundPlayer?.get()
        if (player != null) {
            runOnMain { runCatching { player.clearVideoSurfaceView(view) } }
        }
    }

    fun attachTextureView(view: TextureView?) {
        boundSurface = view?.let(::WeakReference)
        syncSurface()
    }

    fun detachTextureView(view: TextureView?) {
        val current = boundSurface?.get()
        if (current !== view) return
        boundSurface = null
        val player = boundPlayer?.get()
        if (player != null) {
            runOnMain { runCatching { player.clearVideoTextureView(view) } }
        }
    }

    fun onLoading(songId: String) {
        if (!_videoModeEnabled.value) return
        val active = activeSongId
        if (active != null && active != songId) return
        _trackState.value = VideoModeTrackState.Loading(songId)
    }

    fun onSongResolved(songId: String, stream: StreamResolver.VideoStream?) {
        if (!_videoModeEnabled.value) return
        val active = activeSongId
        if (active != null && active != songId) return
        _trackState.value = if (stream != null) {
            val prev = _trackState.value as? VideoModeTrackState.Ready
            VideoModeTrackState.Ready(
                songId = songId,
                stream = stream,
                frameDrawn = prev?.songId == songId && prev.stream.url == stream.url && prev.frameDrawn,
            )
        } else {
            VideoModeTrackState.Unavailable(songId)
        }
        syncSurface()
    }

    fun markUnavailable(songId: String) {
        if (!_videoModeEnabled.value) return
        if (activeSongId != null && activeSongId != songId) return
        _trackState.value = VideoModeTrackState.Unavailable(songId)
        syncSurface()
    }

    fun onActiveSongChanged(songId: String?) {
        activeSongId = songId
        if (!_videoModeEnabled.value || songId == null) {
            _trackState.value = VideoModeTrackState.Idle
            syncSurface()
            return
        }
        val current = _trackState.value
        val cachedStream = StreamResolver.peekCachedVideo(songId)
        when {
            current is VideoModeTrackState.Ready && current.songId == songId -> Unit
            current is VideoModeTrackState.Unavailable && current.songId == songId -> Unit
            cachedStream != null -> {
                _trackState.value = VideoModeTrackState.Ready(songId, cachedStream, frameDrawn = false)
            }
            StreamResolver.isVideoCachedUnavailable(songId) -> {
                _trackState.value = VideoModeTrackState.Unavailable(songId)
            }
            else -> _trackState.value = VideoModeTrackState.Loading(songId)
        }
        syncSurface()
    }

    fun markFirstFrameDrawn(songId: String) {
        val current = _trackState.value
        if (current is VideoModeTrackState.Ready && current.songId == songId && !current.frameDrawn) {
            _trackState.value = current.copy(frameDrawn = true)
        }
    }

    fun isActiveVideoFor(songId: String?): Boolean {
        if (songId == null || !_videoModeEnabled.value) return false
        val current = _trackState.value
        return current is VideoModeTrackState.Ready && current.songId == songId
    }

    fun activeStream(songId: String?): StreamResolver.VideoStream? {
        if (songId == null || !_videoModeEnabled.value) return null
        val current = _trackState.value as? VideoModeTrackState.Ready ?: return null
        return current.stream.takeIf { current.songId == songId }
    }

    fun isKnownUnavailable(songId: String?): Boolean {
        if (songId == null) return false
        val current = _trackState.value
        if (current is VideoModeTrackState.Unavailable && current.songId == songId) return true
        return StreamResolver.isVideoCachedUnavailable(songId)
    }

    fun shouldSuppressExternalAudioFor(songId: String?): Boolean =
        songId != null && _videoModeEnabled.value && !isKnownUnavailable(songId)

    fun shouldIgnoreNonVideoTrack(songId: String?, ignoreSettingEnabled: Boolean, graceSongId: String?): Boolean =
        songId != null && _videoModeEnabled.value && ignoreSettingEnabled && songId != graceSongId

    fun videoFallbackUri(videoId: String): Uri =
        "opentune://track/$videoId?videoFallback=audio".toUri()

    fun isVideoFallbackUri(uri: Uri?): Boolean =
        uri?.getQueryParameter("videoFallback") == "audio"

    private fun syncSurface() {
        val player = boundPlayer?.get() ?: return
        val sv = boundSurfaceView?.get()
        val tv = boundSurface?.get()
        val state = _trackState.value
        val active = _videoModeEnabled.value && state !is VideoModeTrackState.Unavailable
        runOnMain {
            runCatching {
                when {
                    active && sv != null -> player.setVideoSurfaceView(sv)
                    active && tv != null -> player.setVideoTextureView(tv)
                    else -> player.clearVideoSurface()
                }
            }
        }
    }

    private fun runOnMain(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) block() else mainHandler.post(block)
    }
}
