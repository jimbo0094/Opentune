package com.opentune.tv

import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.withTransform
import kotlinx.coroutines.delay
import kotlin.math.cos
import kotlin.math.sin

/**
 * Web-player-inspired drifting mesh gradient backdrop drawn from the playing cover's
 * colours. Moves softly while music plays, eases dimmer and slows when paused.
 */
@Composable
fun TvMeshBackdrop(
    artworkUrl: String?,
    playing: Boolean,
    modifier: Modifier = Modifier,
) {
    val palette = rememberCoverMeshPalette(artworkUrl)
    val blobBrushes = remember(palette) {
        BLOBS.indices.map { i ->
            val c = palette.blobs[i % palette.blobs.size]
            Brush.radialGradient(
                0.0f to c,
                0.35f to c.copy(alpha = 0.65f),
                0.70f to c.copy(alpha = 0.22f),
                1.0f to Color.Transparent,
                center = Offset.Zero,
                radius = 1f,
            )
        }
    }
    val time = remember { mutableFloatStateOf(0f) }
    val bright = remember { mutableFloatStateOf(if (playing) 1f else 0.72f) }

    LaunchedEffect(playing) {
        var last = 0L
        while (true) {
            withFrameNanos { now ->
                val dt = if (last == 0L) 0.033f else ((now - last) / 1e9f).coerceIn(0f, 0.1f)
                last = now
                // Drift slowly while playing; hold almost still when paused.
                val speed = if (playing) 1f else 0.18f
                time.floatValue += dt * speed
                val targetBright = if (playing) 1f else 0.72f
                bright.floatValue += (targetBright - bright.floatValue) * (dt * 1.6f).coerceAtMost(1f)
            }
            // Gently cap cadence so slow-moving ambient blobs don't saturate low-power TV GPUs.
            delay(33L)
        }
    }

    Canvas(modifier) {
        val w = size.width
        val h = size.height
        if (w <= 0f || h <= 0f) return@Canvas
        drawRect(palette.base)
        val t = time.floatValue
        val dim = bright.floatValue
        val side = maxOf(w, h)
        val a = (0.78f * dim).coerceIn(0f, 1f)
        for (i in BLOBS.indices) {
            val spec = BLOBS[i]
            val x = w * (spec.x + 0.14f * sin(t * spec.sx + spec.px))
            val y = h * (spec.y + 0.16f * cos(t * spec.sy + spec.py))
            val r = (side * spec.reach * (0.90f + 0.12f * sin(t * spec.sr + spec.pr))).coerceAtLeast(1f)
            withTransform({
                translate(x, y)
                scale(r, r)
            }) {
                drawCircle(
                    brush = blobBrushes[i],
                    radius = 1f,
                    center = Offset.Zero,
                    alpha = a,
                    blendMode = BlendMode.Screen,
                )
            }
        }
        // Gentle darkening scrim so white lyrics and controls always have clean contrast.
        drawRect(Color.Black.copy(alpha = 0.26f))
    }
}

private class BlobSpec(
    val x: Float,
    val y: Float,
    val reach: Float,
    val px: Float,
    val py: Float,
    val pr: Float,
    val sx: Float,
    val sy: Float,
    val sr: Float,
)

private val BLOBS = listOf(
    BlobSpec(0.22f, 0.28f, 0.72f, 0.4f, 1.1f, 0.2f, 0.11f, 0.08f, 0.06f),
    BlobSpec(0.78f, 0.24f, 0.68f, 2.1f, 0.5f, 1.4f, 0.09f, 0.12f, 0.07f),
    BlobSpec(0.32f, 0.78f, 0.76f, 3.8f, 2.7f, 2.9f, 0.08f, 0.10f, 0.05f),
    BlobSpec(0.74f, 0.74f, 0.74f, 5.1f, 4.0f, 4.3f, 0.12f, 0.09f, 0.08f),
)
