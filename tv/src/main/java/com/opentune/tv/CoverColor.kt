package com.opentune.tv

import android.content.Context
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import coil3.SingletonImageLoader
import coil3.request.ImageRequest
import coil3.request.SuccessResult
import coil3.request.allowHardware
import coil3.toBitmap
import com.materialkolor.hct.Hct
import com.materialkolor.quantize.QuantizerCelebi
import com.opentune.data.model.artworkAt
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Two colours of a cover, made dark enough to sit behind white text: [top] the
 * colour that fills the most of it, [bottom] a second, further from the first.
 * Both keep the cover's own hue; only how light they are is set.
 */
class CoverColors(val top: Color, val bottom: Color, val accent: Color = TvColors.Accent) {
    companion object {
        val Neutral = CoverColors(Color(0xFF1B1B24), Color(0xFF0B0B0F), TvColors.Accent)
    }
}

/** Multi-colour palette extracted from a cover for the drifting mesh backdrop. */
class CoverMeshPalette(val base: Color, val blobs: List<Color>) {
    companion object {
        val Neutral = CoverMeshPalette(
            base = Color(0xFF1E1D20),
            blobs = listOf(Color(0xFF343238), Color(0xFF28262C), Color(0xFF3E3A40), Color(0xFF232227)),
        )
    }
}

private val cache = ConcurrentHashMap<String, IntArray>()

/** The colours of the cover at [url], easing from one song's to the next; neutral until it's read. */
@Composable
fun rememberCoverColors(url: String?): CoverColors {
    val context = LocalContext.current
    val key = remember(url) { url.artworkAt(160) }
    var picked by remember(key) { mutableStateOf(key?.let(cache::get)?.let(::colorsOf) ?: CoverColors.Neutral) }
    LaunchedEffect(key) {
        if (key == null) return@LaunchedEffect
        cache[key]?.let { picked = colorsOf(it); return@LaunchedEffect }
        val argb = read(context, key) ?: return@LaunchedEffect
        cache[key] = argb
        picked = colorsOf(argb)
    }
    val spec = tween<Color>(900)
    val top by animateColorAsState(picked.top, spec, label = "coverTop")
    val bottom by animateColorAsState(picked.bottom, spec, label = "coverBottom")
    val accent by animateColorAsState(picked.accent, spec, label = "coverAccent")
    return remember(top, bottom, accent) { CoverColors(top, bottom, accent) }
}

/** A 4-blob mesh palette derived from [url], easing smoothly between songs. */
@Composable
fun rememberCoverMeshPalette(url: String?): CoverMeshPalette {
    val context = LocalContext.current
    val key = remember(url) { url.artworkAt(160) }
    var picked by remember(key) { mutableStateOf(key?.let(cache::get)?.let(::meshOf) ?: CoverMeshPalette.Neutral) }
    LaunchedEffect(key) {
        if (key == null) return@LaunchedEffect
        cache[key]?.let { picked = meshOf(it); return@LaunchedEffect }
        val argb = read(context, key) ?: return@LaunchedEffect
        cache[key] = argb
        picked = meshOf(argb)
    }
    val spec = tween<Color>(1_200)
    val base by animateColorAsState(picked.base, spec, label = "meshBase")
    val b0 by animateColorAsState(picked.blobs[0], spec, label = "meshB0")
    val b1 by animateColorAsState(picked.blobs[1], spec, label = "meshB1")
    val b2 by animateColorAsState(picked.blobs[2], spec, label = "meshB2")
    val b3 by animateColorAsState(picked.blobs[3], spec, label = "meshB3")
    return remember(base, b0, b1, b2, b3) { CoverMeshPalette(base, listOf(b0, b1, b2, b3)) }
}

private fun colorsOf(argb: IntArray): CoverColors {
    val hcts = argb.map { Hct.fromInt(it) }
    val first = hcts.firstOrNull() ?: return CoverColors.Neutral
    val second = hcts.getOrNull(1) ?: Hct.from((first.hue + 30) % 360, first.chroma, first.tone)
    fun at(c: Hct, tone: Double, chroma: Double) = Color(Hct.from(c.hue, minOf(c.chroma, chroma), tone).toInt())
    return CoverColors(
        top = at(first, 26.0, 60.0),
        bottom = at(second, 10.0, 30.0),
        accent = at(first, 76.0, 64.0),
    )
}

private fun meshOf(argb: IntArray): CoverMeshPalette {
    val hcts = argb.map { Hct.fromInt(it) }
    val first = hcts.firstOrNull() ?: return CoverMeshPalette.Neutral
    fun at(c: Hct, tone: Double, chroma: Double) = Color(Hct.from(c.hue, minOf(c.chroma, chroma), tone).toInt())
    val base = at(first, 14.0, 26.0)
    val blobs = List(4) { idx ->
        val src = hcts.getOrElse(idx) { i ->
            val f = hcts[i % hcts.size]
            Hct.from((f.hue + (idx * 28.0)) % 360.0, f.chroma, f.tone)
        }
        at(src, when (idx) { 0 -> 30.0; 1 -> 24.0; 2 -> 28.0; else -> 20.0 }, 52.0)
    }
    return CoverMeshPalette(base, blobs)
}

/** The cover's main colours, the ones that fill most of it first, or null if it can't be loaded. */
private suspend fun read(context: Context, url: String): IntArray? {
    val request = ImageRequest.Builder(context).data(url).size(96).allowHardware(false).build()
    val bitmap = (SingletonImageLoader.get(context).execute(request) as? SuccessResult)
        ?.let { runCatching { it.image.toBitmap() }.getOrNull() } ?: return null
    return withContext(Dispatchers.Default) {
        runCatching {
            val pixels = IntArray(bitmap.width * bitmap.height)
            bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
            val counts = QuantizerCelebi.quantize(pixels, 12)
            val total = counts.values.sum().toFloat().coerceAtLeast(1f)
            val picked = mutableListOf<Hct>()
            counts.entries
                .filter { it.value / total >= 0.008f }
                .map { Hct.fromInt(it.key) to it.value / total }
                // Colour counts as well as area: a punchy accent beats dark slate/charcoal.
                .sortedByDescending { (hct, share) -> share * (1f + hct.chroma.toFloat() / 8f) }
                .forEach { (hct, _) ->
                    if (picked.size < 4 && picked.none { kotlin.math.abs(it.hue - hct.hue) < 26 }) picked += hct
                }
            picked.map { it.toInt() }.toIntArray().takeIf { it.isNotEmpty() }
        }.getOrNull()
    }
}
