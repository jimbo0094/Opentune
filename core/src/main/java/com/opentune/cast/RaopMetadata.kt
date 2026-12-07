package com.opentune.cast

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import com.opentune.data.Http
import com.opentune.data.download.Downloads
import com.opentune.data.model.MAX_ART_PX
import com.opentune.data.model.highResArtworkCandidates
import com.opentune.data.subsonic.Subsonic
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.util.Locale
import okhttp3.Request

/**
 * Encodes RAOP metadata payloads: DMAP tags (`application/x-dmap-tagged`),
 * scaled cover artwork (`image/jpeg` / `image/png`), progress parameters, and
 * AirPlay dB volume mapping.
 */
object RaopMetadata {
    internal const val MAX_ART_DIM = 1200
    private const val MAX_RAW_ART_BYTES = 768 * 1024
    private const val MIN_AUDIBLE_DB = -30.0f
    const val MUTE_DB = -144.0f

    /** Encodes track title, artist, album, persistent ID and duration as a DMAP `mlit` container. */
    fun encodeDmap(media: CastMedia): ByteArray {
        val inner = ByteArrayOutputStream()
        val out = DataOutputStream(inner)
        writeStringTag(out, "minm", media.title)
        if (media.artist.isNotBlank()) writeStringTag(out, "asar", media.artist)
        media.album?.takeIf { it.isNotBlank() }?.let { writeStringTag(out, "asal", it) }
        writeLongTag(out, "mper", persistentId(media.id))
        if (media.durationMs > 0L) {
            writeIntTag(out, "astm", media.durationMs.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
        }
        out.flush()
        val payload = inner.toByteArray()
        val container = ByteArrayOutputStream(8 + payload.size)
        val wrapped = DataOutputStream(container)
        wrapped.writeBytes("mlit")
        wrapped.writeInt(payload.size)
        wrapped.write(payload)
        wrapped.flush()
        return container.toByteArray()
    }

    /** Formats RAOP `progress: start/curr/end` using unsigned 32-bit RTP timestamps. */
    fun formatProgress(startRtp: Long, currentRtp: Long, endRtp: Long): String {
        val s = startRtp and 0xFFFF_FFFFL
        val c = currentRtp and 0xFFFF_FFFFL
        val e = endRtp and 0xFFFF_FFFFL
        return "progress: $s/$c/$e\r\n"
    }

    /** Maps normalised UI volume [0..1] to RAOP dB (`-144.0` for mute, `-30.0..0.0` audible). */
    fun volumeToDb(level: Float): Float {
        if (!level.isFinite() || level <= 0.001f) return MUTE_DB
        return (MIN_AUDIBLE_DB + level.coerceIn(0f, 1f) * -MIN_AUDIBLE_DB).coerceIn(MIN_AUDIBLE_DB, 0.0f)
    }

    /** Formats RAOP `volume: <dB>` parameter line. */
    fun formatVolume(level: Float): String =
        String.format(Locale.US, "volume: %.6f\r\n", volumeToDb(level))

    /** Loads and optionally downscales cover artwork for `SET_PARAMETER`. */
    fun loadArtwork(context: Context?, media: CastMedia): Pair<String, ByteArray>? {
        val raw = readRawArtwork(context, media) ?: return null
        if (raw.isEmpty()) return null
        return prepareImage(raw)
    }

    /** Ordered high-resolution HTTP(S) cover URLs to try for AirPlay artwork. */
    internal fun artworkCandidates(url: String?): List<String> {
        val clean = url?.takeIf { it.isNotBlank() } ?: return emptyList()
        val resolved = Subsonic.resolveCover(clean, MAX_ART_PX) ?: return emptyList()
        return resolved.highResArtworkCandidates()
    }

    private fun readRawArtwork(context: Context?, media: CastMedia): ByteArray? {
        runCatching { Downloads.artFor(media.id)?.takeIf { it.isFile && it.length() > 0 }?.readBytes() }
            .getOrNull()?.let { return it }

        val url = media.imageUrl?.takeIf { it.isNotBlank() } ?: return null
        return when {
            url.startsWith("file://") -> runCatching {
                Uri.parse(url).path?.let(::File)?.takeIf { it.isFile }?.readBytes()
            }.getOrNull()
            url.startsWith("content://") -> runCatching {
                context?.contentResolver?.openInputStream(Uri.parse(url))?.use { it.readBytes() }
            }.getOrNull()
            url.startsWith("http://") || url.startsWith("https://") || Subsonic.isCoverRef(url) -> {
                for (candidate in artworkCandidates(url)) {
                    val bytes = runCatching {
                        Http.client.newCall(Request.Builder().url(candidate).build()).execute().use { resp ->
                            if (!resp.isSuccessful) null else resp.body?.bytes()?.takeIf { it.isNotEmpty() }
                        }
                    }.getOrNull()
                    if (bytes != null) return bytes
                }
                null
            }
            else -> null
        }
    }

    internal fun prepareImage(raw: ByteArray): Pair<String, ByteArray>? {
        val detectedType = detectMime(raw)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        runCatching { BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds) }
        val w = bounds.outWidth
        val h = bounds.outHeight
        if (w <= 0 || h <= 0) {
            return detectedType?.let { it to raw }
        }
        if (detectedType != null && w <= MAX_ART_DIM && h <= MAX_ART_DIM && raw.size <= MAX_RAW_ART_BYTES) {
            return detectedType to raw
        }
        var sample = 1
        while (w / sample > MAX_ART_DIM * 2 || h / sample > MAX_ART_DIM * 2) sample *= 2
        val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
        val bitmap = runCatching { BitmapFactory.decodeByteArray(raw, 0, raw.size, decodeOpts) }.getOrNull()
            ?: return detectedType?.let { it to raw }
        return try {
            val scaled = if (bitmap.width > MAX_ART_DIM || bitmap.height > MAX_ART_DIM) {
                val ratio = MAX_ART_DIM.toFloat() / maxOf(bitmap.width, bitmap.height)
                val nw = (bitmap.width * ratio).toInt().coerceAtLeast(1)
                val nh = (bitmap.height * ratio).toInt().coerceAtLeast(1)
                Bitmap.createScaledBitmap(bitmap, nw, nh, true)
            } else {
                bitmap
            }
            try {
                val out = ByteArrayOutputStream()
                scaled.compress(Bitmap.CompressFormat.JPEG, 90, out)
                "image/jpeg" to out.toByteArray()
            } finally {
                if (scaled !== bitmap) scaled.recycle()
            }
        } finally {
            bitmap.recycle()
        }
    }

    private fun detectMime(bytes: ByteArray): String? = when {
        bytes.size >= 3 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte() -> "image/jpeg"
        bytes.size >= 4 && bytes[0] == 0x89.toByte() && bytes[1] == 0x50.toByte() && bytes[2] == 0x4E.toByte() && bytes[3] == 0x47.toByte() -> "image/png"
        else -> null
    }

    private fun writeStringTag(out: DataOutputStream, tag: String, value: String) {
        val bytes = value.toByteArray(Charsets.UTF_8)
        out.writeBytes(tag)
        out.writeInt(bytes.size)
        out.write(bytes)
    }

    private fun writeIntTag(out: DataOutputStream, tag: String, value: Int) {
        out.writeBytes(tag)
        out.writeInt(4)
        out.writeInt(value)
    }

    private fun writeLongTag(out: DataOutputStream, tag: String, value: Long) {
        out.writeBytes(tag)
        out.writeInt(8)
        out.writeLong(value)
    }

    private fun persistentId(id: String): Long {
        var h = -0x340d631b7bdddcdbL
        for (b in id.toByteArray(Charsets.UTF_8)) {
            h = (h xor (b.toLong() and 0xFF)) * 0x100000001b3L
        }
        return if (h == 0L) 1L else h
    }
}
