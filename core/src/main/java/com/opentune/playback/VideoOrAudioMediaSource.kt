package com.opentune.playback

import android.content.Context
import androidx.annotation.OptIn
import androidx.core.net.toUri
import androidx.media3.common.MediaItem
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.source.CompositeMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.ForwardingTimeline
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.MergingMediaSource
import androidx.media3.exoplayer.upstream.Allocator
import com.opentune.data.innertube.StreamResolver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Resolves [songId] in TV Music Video mode cleanly off the main thread:
 * - If a music video stream exists (or was preloaded 60s ahead), merges the widescreen video with
 *   its own sample-locked audio track via [MergingMediaSource], skipping external Hi-Res searches.
 * - If no music video exists, seamlessly prepares [audioFallbackFactory] so regular Hi-Res / YouTube
 *   audio playback runs unchanged and the UI can minimize back to audio view for this track.
 */
@OptIn(UnstableApi::class)
internal class VideoOrAudioMediaSource(
    private val context: Context,
    private val scope: CoroutineScope,
    private val songId: String,
    private val originalItem: MediaItem,
    private val audioFallbackFactory: MediaSource.Factory,
    private val onLoading: (String) -> Unit,
    private val onResolved: (String, StreamResolver.VideoStream?) -> Unit,
) : CompositeMediaSource<Int>() {

    private var activeChild: MediaSource? = null
    private var resolveJob: Job? = null
    @Volatile private var released = false

    override fun getMediaItem(): MediaItem = originalItem

    override fun prepareSourceInternal(mediaTransferListener: TransferListener?) {
        super.prepareSourceInternal(mediaTransferListener)
        released = false

        val cached = StreamResolver.peekCachedVideo(songId)
        if (cached != null) {
            onResolved(songId, cached)
            attachChild(buildVideoSource(cached))
            return
        }
        if (StreamResolver.isVideoCachedUnavailable(songId)) {
            onResolved(songId, null)
            attachChild(audioFallbackFactory.createMediaSource(originalItem))
            return
        }

        onLoading(songId)
        val callbackHandler = Util.createHandlerForCurrentOrMainLooper()
        val meta = originalItem.mediaMetadata
        resolveJob = scope.launch(Dispatchers.IO) {
            val resolved = runCatching {
                StreamResolver.resolveMusicVideo(
                    videoId = songId,
                    title = meta.title?.toString(),
                    artist = meta.artist?.toString(),
                )
            }
                .onFailure { if (it is CancellationException) throw it }
                .getOrNull()
            callbackHandler.post {
                if (released) return@post
                onResolved(songId, resolved)
                val child = if (resolved != null) {
                    buildVideoSource(resolved)
                } else {
                    audioFallbackFactory.createMediaSource(originalItem)
                }
                attachChild(child)
            }
        }
    }

    private fun attachChild(child: MediaSource) {
        if (released || activeChild != null) return
        activeChild = child
        prepareChildSource(0, child)
    }

    private fun buildVideoSource(stream: StreamResolver.VideoStream): MediaSource {
        val factory = DefaultMediaSourceFactory(VideoStreamSources.factory(context))
        val videoMime = stream.mimeType.substringBefore(';').trim().takeIf { it.startsWith("video/") }
        val videoItem = MediaItem.Builder()
            .setUri(stream.url.toUri())
            .setCustomCacheKey(VideoStreamSources.videoCacheKey(stream))
            .apply { if (videoMime != null) setMimeType(videoMime) }
            .build()
        val videoSource = factory.createMediaSource(videoItem)
        val audioUrl = stream.audioUrl ?: return videoSource
        val audioMime = stream.audioMimeType?.substringBefore(';')?.trim()?.takeIf { it.startsWith("audio/") }
        val audioItem = MediaItem.Builder()
            .setUri(audioUrl.toUri())
            .setCustomCacheKey(VideoStreamSources.audioCacheKey(stream))
            .apply { if (audioMime != null) setMimeType(audioMime) }
            .build()
        val audioSource = factory.createMediaSource(audioItem)
        return MergingMediaSource(videoSource, audioSource)
    }

    override fun onChildSourceInfoRefreshed(
        childId: Int,
        mediaSource: MediaSource,
        newTimeline: Timeline,
    ) {
        refreshSourceInfo(PreservingMediaItemTimeline(newTimeline, originalItem))
    }

    override fun createPeriod(
        id: MediaSource.MediaPeriodId,
        allocator: Allocator,
        startPositionUs: Long,
    ): MediaPeriod = requireNotNull(activeChild) { "VideoOrAudioMediaSource child not ready" }
        .createPeriod(id, allocator, startPositionUs)

    override fun releasePeriod(mediaPeriod: MediaPeriod) {
        activeChild?.releasePeriod(mediaPeriod)
    }

    override fun releaseSourceInternal() {
        released = true
        resolveJob?.cancel()
        resolveJob = null
        activeChild = null
        super.releaseSourceInternal()
    }

    private class PreservingMediaItemTimeline(
        timeline: Timeline,
        private val item: MediaItem,
    ) : ForwardingTimeline(timeline) {
        override fun getWindow(
            windowIndex: Int,
            window: Window,
            defaultPositionProjectionUs: Long,
        ): Window = super.getWindow(windowIndex, window, defaultPositionProjectionUs).apply {
            mediaItem = item
        }
    }
}
