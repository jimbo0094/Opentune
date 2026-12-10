package com.opentune.playback

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.os.Handler
import android.os.Looper
import android.view.TextureView
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.database.StandaloneDatabaseProvider
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor
import androidx.media3.datasource.cache.SimpleCache
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Shared silent-loop ExoPlayer pool and disk cache used by both mobile and TV
 * to render Apple Music Motion Artwork (HLS) and Canvas clips smoothly.
 */
@OptIn(UnstableApi::class)
object MotionVideoPool {
    class Entry(val key: String, val player: ExoPlayer) {
        var users = 0
        private val _drawn = MutableStateFlow(false)
        /** True once this player has rendered its first video frame. */
        val drawn: StateFlow<Boolean> = _drawn.asStateFlow()
        private val _size = MutableStateFlow(VideoSize.UNKNOWN)
        val size: StateFlow<VideoSize> = _size.asStateFlow()
        val views = ArrayList<TextureView>()
        var linger: Runnable? = null

        internal fun markDrawn() {
            _drawn.value = true
        }

        internal fun updateSize(videoSize: VideoSize) {
            _size.value = videoSize
        }
    }

    private val entries = HashMap<String, Entry>()
    private val wanted = HashMap<Entry, Int>()
    private val main = Handler(Looper.getMainLooper())
    private const val LINGER_MS = 2_500L

    fun acquire(
        context: Context,
        url: String,
        fallbackUrl: String?,
        maxPx: Int,
        maxBitrate: Int,
    ): Entry {
        val key = "$url|$maxPx|$maxBitrate"
        entries[key]?.let { e ->
            e.linger?.let(main::removeCallbacks)
            e.linger = null
            e.users++
            return e
        }
        val app = context.applicationContext
        val player = ExoPlayer.Builder(app)
            .setRenderersFactory(
                DefaultRenderersFactory(app).setEnableDecoderFallback(true),
            )
            .setMediaSourceFactory(DefaultMediaSourceFactory(MotionLoopCache.dataSource(app)))
            .build()
        val entry = Entry(key, player)
        player.apply {
            volume = 0f
            repeatMode = Player.REPEAT_MODE_ONE
            trackSelectionParameters = trackSelectionParameters.buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, true)
                .clearViewportSizeConstraints()
                .setMaxVideoSize(maxPx, maxPx)
                .setMaxVideoBitrate(maxBitrate)
                .setForceHighestSupportedBitrate(true)
                .build()
            var retried = false
            addListener(object : Player.Listener {
                override fun onRenderedFirstFrame() = entry.markDrawn()
                override fun onVideoSizeChanged(videoSize: VideoSize) = entry.updateSize(videoSize)
                override fun onPlayerError(error: PlaybackException) {
                    if (retried || fallbackUrl == null) return
                    retried = true
                    setMediaItem(MediaItem.fromUri(fallbackUrl))
                    prepare()
                }
            })
            setMediaItem(MediaItem.fromUri(url))
            prepare()
        }
        entry.users = 1
        entries[key] = entry
        return entry
    }

    fun release(entry: Entry) {
        entry.users--
        if (entry.users > 0) return
        val r = Runnable {
            if (entry.users > 0) return@Runnable
            entries.remove(entry.key)
            entry.player.release()
        }
        entry.linger = r
        main.postDelayed(r, LINGER_MS)
    }

    fun show(entry: Entry, view: TextureView) {
        entry.views.remove(view)
        entry.views.add(view)
        entry.player.setVideoTextureView(view)
    }

    fun hide(entry: Entry, view: TextureView) {
        val wasShowing = entry.views.lastOrNull() === view
        entry.views.remove(view)
        if (!wasShowing) return
        entry.player.clearVideoTextureView(view)
        entry.views.lastOrNull()?.let { entry.player.setVideoTextureView(it) }
    }

    fun want(entry: Entry, on: Boolean) {
        val n = (wanted[entry] ?: 0) + if (on) 1 else -1
        if (n <= 0) wanted.remove(entry) else wanted[entry] = n
        entry.player.playWhenReady = n > 0
    }
}

/** Disk cache for looping motion artwork clips. */
@OptIn(UnstableApi::class)
object MotionLoopCache {
    private const val MAX_BYTES = 150L * 1024 * 1024
    @Volatile private var cache: SimpleCache? = null

    fun dataSource(context: Context): androidx.media3.datasource.DataSource.Factory {
        val app = context.applicationContext
        val c = cache ?: synchronized(this) {
            cache ?: SimpleCache(
                File(app.cacheDir, "video-loops"),
                LeastRecentlyUsedCacheEvictor(MAX_BYTES),
                StandaloneDatabaseProvider(app),
            ).also { cache = it }
        }
        return CacheDataSource.Factory()
            .setCache(c)
            .setUpstreamDataSourceFactory(DefaultDataSource.Factory(app))
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
    }
}

/** Shares of the video frame occupied by near-black letterbox edges on each side. */
data class VideoLetterboxBars(val top: Float, val bottom: Float, val left: Float, val right: Float) {
    fun min(other: VideoLetterboxBars) = VideoLetterboxBars(
        top = minOf(top, other.top),
        bottom = minOf(bottom, other.bottom),
        left = minOf(left, other.left),
        right = minOf(right, other.right),
    )

    companion object {
        val NONE = VideoLetterboxBars(0f, 0f, 0f, 0f)
        private const val MOST = 0.3f

        fun of(frame: Bitmap): VideoLetterboxBars {
            val w = frame.width
            val h = frame.height
            val px = IntArray(w * h).also { frame.getPixels(it, 0, w, 0, 0, w, h) }
            fun dark(c: Int): Boolean {
                val r = (c shr 16) and 0xFF
                val g = (c shr 8) and 0xFF
                val b = c and 0xFF
                return r < 24 && g < 24 && b < 24
            }
            fun rowDark(y: Int) = (0 until w).count { dark(px[y * w + it]) } >= w * 0.97f
            fun colDark(x: Int) = (0 until h).count { dark(px[it * w + x]) } >= h * 0.97f
            fun run(n: Int, darkAt: (Int) -> Boolean): Int {
                var i = 0
                while (i < n && darkAt(i)) i++
                return i
            }
            fun share(count: Int, n: Int) = (count.toFloat() / n).let { if (it > MOST || count >= n) 0f else it }
            return VideoLetterboxBars(
                top = share(run(h) { rowDark(it) }, h),
                bottom = share(run(h) { rowDark(h - 1 - it) }, h),
                left = share(run(w) { colDark(it) }, w),
                right = share(run(w) { colDark(w - 1 - it) }, w),
            )
        }
    }
}

/** Applies center-crop scaling to [view], removing any detected [bars] around the picture. */
fun cropMotionTextureView(view: TextureView, video: VideoSize, bars: VideoLetterboxBars) {
    val w = view.width.toFloat()
    val h = view.height.toFloat()
    val vw = video.width * video.pixelWidthHeightRatio
    val vh = video.height.toFloat()
    if (w <= 0f || h <= 0f || vw <= 0f || vh <= 0f) return
    val cw = vw * (1f - bars.left - bars.right)
    val ch = vh * (1f - bars.top - bars.bottom)
    val scale = maxOf(w / cw, h / ch)
    val dx = (bars.left - bars.right) / 2f * vw * scale
    val dy = (bars.top - bars.bottom) / 2f * vh * scale
    view.setTransform(Matrix().apply {
        setScale(vw * scale / w, vh * scale / h, w / 2f, h / 2f)
        postTranslate(-dx, -dy)
    })
}
