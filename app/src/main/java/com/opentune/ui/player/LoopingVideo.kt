package com.opentune.ui.player

import android.view.TextureView
import androidx.annotation.OptIn
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import androidx.media3.common.util.UnstableApi
import com.opentune.playback.MotionVideoPool
import com.opentune.playback.VideoLetterboxBars
import com.opentune.playback.cropMotionTextureView

/**
 * A silent clip on a loop, filling its box and cropped to it: Apple's
 * animated covers (HLS) and Spotify's Canvas (MP4). The first time a clip is
 * shown it fades in on its first frame, so until then whatever is under it
 * shows; shown again while its player is still around (the cover flying to
 * the lyrics, say), it's there at once. It plays only while [playing] and the
 * app is in front, and tries [fallbackUrl] once if [url] won't play. Its
 * player takes no audio focus and has no sound track.
 */
@OptIn(UnstableApi::class)
@Composable
internal fun LoopingVideo(
    url: String,
    playing: Boolean,
    modifier: Modifier = Modifier,
    fallbackUrl: String? = null,
    /** The largest picture worth fetching, in pixels each way (see MotionQuality). */
    maxPx: Int = 1080,
    /** The most bits a second worth spending on a silent loop. */
    maxBitrate: Int = 4_000_000,
    /** Told of the view the picture is drawn in (null once it's gone), for a frost made from its frames. */
    onView: ((TextureView?) -> Unit)? = null,
) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val entry = remember(url, maxPx, maxBitrate) { MotionVideoPool.acquire(context, url, fallbackUrl, maxPx, maxBitrate) }
    val drawn by entry.drawn.collectAsState()
    val size by entry.size.collectAsState()
    // Black bands some clips carry in the picture itself (a wide video padded to a tall
    // frame): found from a few frames, then cropped away with the rest.
    var bars by remember(url) { mutableStateOf(VideoLetterboxBars.NONE) }
    var view by remember { mutableStateOf<TextureView?>(null) }
    val alreadyDrawn = remember(entry) { entry.drawn.value }
    val fade by animateFloatAsState(if (drawn) 1f else 0f, if (alreadyDrawn) tween(0) else tween(700), label = "loopingVideo")
    val lifecycleState by lifecycle.currentStateAsState()
    val active = playing && lifecycleState.isAtLeast(Lifecycle.State.STARTED)
    DisposableEffect(entry, active) {
        if (active) MotionVideoPool.want(entry, true)
        onDispose { if (active) MotionVideoPool.want(entry, false) }
    }
    LaunchedEffect(url, drawn) {
        if (!drawn) return@LaunchedEffect
        var found: VideoLetterboxBars? = null
        for (wait in listOf(400L, 1_200L, 2_000L)) {
            kotlinx.coroutines.delay(wait)
            val frame = view?.takeIf { it.isAvailable }?.getBitmap(48, 96) ?: continue
            val seen = VideoLetterboxBars.of(frame)
            frame.recycle()
            found = found?.let { it.min(seen) } ?: seen
            bars = found
        }
    }
    DisposableEffect(entry) {
        onDispose {
            view?.let { MotionVideoPool.hide(entry, it) }
            onView?.invoke(null)
            MotionVideoPool.release(entry)
        }
    }
    AndroidView(
        factory = { c ->
            TextureView(c).also { v ->
                MotionVideoPool.show(entry, v)
                v.addOnLayoutChangeListener { l, _, _, _, _, _, _, _, _ -> cropMotionTextureView(l as TextureView, entry.size.value, bars) }
                view = v
                onView?.invoke(v)
            }
        },
        update = { v -> cropMotionTextureView(v, size, bars) },
        modifier = modifier.graphicsLayer { alpha = fade },
    )
}
