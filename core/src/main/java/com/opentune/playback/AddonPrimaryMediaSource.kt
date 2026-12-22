package com.opentune.playback

import android.content.Context
import android.util.Log
import androidx.annotation.OptIn
import androidx.core.net.toUri
import androidx.media3.common.MediaItem
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.source.CompositeMediaSource
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.ForwardingTimeline
import androidx.media3.exoplayer.source.MediaPeriod
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.upstream.Allocator
import com.opentune.data.addons.AddonCatalog
import com.opentune.data.addons.AddonHttp
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Resolves a Protocol v2 add-on track (`addon:<addonId>:<nativeId>`) asynchronously
 * before creating the underlying Media3 source, so HLS (`.m3u8`), DASH (`.mpd`), and
 * progressive streams each get the exact MediaSource type they require.
 */
@OptIn(UnstableApi::class)
internal class AddonPrimaryMediaSource(
    private val context: Context,
    private val scope: CoroutineScope,
    private val songId: String,
    private val originalItem: MediaItem,
) : CompositeMediaSource<Int>() {

    private var activeChild: MediaSource? = null
    private var resolveJob: Job? = null
    @Volatile private var released = false
    @Volatile private var prepareError: IOException? = null

    override fun getMediaItem(): MediaItem = originalItem

    override fun prepareSourceInternal(mediaTransferListener: TransferListener?) {
        super.prepareSourceInternal(mediaTransferListener)
        released = false
        prepareError = null

        val callbackHandler = Util.createHandlerForCurrentOrMainLooper()
        resolveJob = scope.launch(Dispatchers.IO) {
            val meta = originalItem.mediaMetadata
            val result = runCatching {
                AddonCatalog.resolvePrimaryStream(
                    songId = songId,
                    title = meta.title?.toString(),
                    artist = meta.artist?.toString(),
                )
            }
            val error = result.exceptionOrNull()
            if (error is CancellationException) throw error
            callbackHandler.post {
                if (released) return@post
                val stream = result.getOrNull()
                if (stream == null) {
                    Log.w(TAG, "Failed to resolve add-on stream for $songId", error)
                    prepareError = (error as? IOException)
                        ?: IOException(error?.message ?: "Could not resolve add-on stream for $songId", error)
                    return@post
                }
                val http = OkHttpDataSource.Factory(AddonHttp.mediaClient)
                val dataFactory = DefaultDataSource.Factory(context, http)
                val resolvedItem = MediaItem.Builder()
                    .setUri(stream.url.toUri())
                    .apply { stream.mimeType?.let(::setMimeType) }
                    .build()
                val child = DefaultMediaSourceFactory(dataFactory).createMediaSource(resolvedItem)
                attachChild(child)
            }
        }
    }

    override fun maybeThrowSourceInfoRefreshError() {
        prepareError?.let { throw it }
        super.maybeThrowSourceInfoRefreshError()
    }

    private fun attachChild(child: MediaSource) {
        if (released || activeChild != null) return
        activeChild = child
        prepareChildSource(0, child)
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
    ): MediaPeriod = requireNotNull(activeChild) { "AddonPrimaryMediaSource child not ready" }
        .createPeriod(id, allocator, startPositionUs)

    override fun releasePeriod(mediaPeriod: MediaPeriod) {
        activeChild?.releasePeriod(mediaPeriod)
    }

    override fun releaseSourceInternal() {
        released = true
        resolveJob?.cancel()
        resolveJob = null
        activeChild = null
        prepareError = null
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

    companion object {
        private const val TAG = "AddonPrimaryMediaSource"
    }
}
