package com.opentune.tv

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
import com.opentune.data.covers.AppleMotionArt
import com.opentune.playback.MotionVideoPool
import com.opentune.playback.VideoLetterboxBars
import com.opentune.playback.cropMotionTextureView

/**
 * Silent, center-cropped Apple Music Motion Artwork player overlay for the TV player cover.
 * Uses [MotionVideoPool] on a [TextureView] so parent rounded-corner clipping applies cleanly
 * and the still cover beneath stays visible until the first animated frame renders.
 */
@OptIn(UnstableApi::class)
@Composable
internal fun TvMotionCover(
    motion: AppleMotionArt.Motion,
    playing: Boolean,
    maxPx: Int,
    maxBitrate: Int,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val entry = remember(motion.url, maxPx, maxBitrate) {
        MotionVideoPool.acquire(context, motion.url, motion.fallbackUrl, maxPx, maxBitrate)
    }
    val drawn by entry.drawn.collectAsState()
    val size by entry.size.collectAsState()
    var bars by remember(motion.url) { mutableStateOf(VideoLetterboxBars.NONE) }
    var view by remember { mutableStateOf<TextureView?>(null) }
    val alreadyDrawn = remember(entry) { entry.drawn.value }
    val fade by animateFloatAsState(
        targetValue = if (drawn) 1f else 0f,
        animationSpec = if (alreadyDrawn) tween(0) else tween(700),
        label = "tvMotionCover",
    )
    val lifecycleState by lifecycle.currentStateAsState()
    val active = playing && lifecycleState.isAtLeast(Lifecycle.State.STARTED)

    DisposableEffect(entry, active) {
        if (active) MotionVideoPool.want(entry, true)
        onDispose { if (active) MotionVideoPool.want(entry, false) }
    }

    LaunchedEffect(motion.url, drawn) {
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
            MotionVideoPool.release(entry)
        }
    }

    AndroidView(
        factory = { c ->
            TextureView(c).also { v ->
                MotionVideoPool.show(entry, v)
                v.addOnLayoutChangeListener { l, _, _, _, _, _, _, _, _ ->
                    cropMotionTextureView(l as TextureView, entry.size.value, bars)
                }
                view = v
            }
        },
        update = { v -> cropMotionTextureView(v, size, bars) },
        modifier = modifier.graphicsLayer { alpha = fade },
    )
}
