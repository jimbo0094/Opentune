package com.opentune.data.addons

import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.os.Build
import java.util.Locale

/**
 * Inspects the playing device's hardware video decoders via [MediaCodecList] so Protocol v2
 * `video` add-ons can serve the highest resolution (up to 4K 2160p) in the most efficient
 * hardware-accelerated codec the device actually supports (`hevc`, `av01`, `vp9`, `avc1`).
 */
object DeviceVideoCapabilities {
    data class Profile(
        val maxHeight: Int,
        val codecsCsv: String,
    )

    private data class CodecProbe(
        val token: String,
        val mime: String,
        val efficiencyRank: Int,
    )

    private val PROBES = listOf(
        CodecProbe(token = "hevc", mime = "video/hevc", efficiencyRank = 4),
        CodecProbe(token = "av01", mime = "video/av01", efficiencyRank = 3),
        CodecProbe(token = "vp9", mime = "video/x-vnd.on2.vp9", efficiencyRank = 2),
        CodecProbe(token = "avc1", mime = "video/avc", efficiencyRank = 1),
    )

    private const val DEFAULT_CODECS_CSV = "hevc,vp9,av01,avc1"

    val current: Profile by lazy { detect() }

    private fun detect(): Profile = runCatching {
        val infos = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        if (infos.isNullOrEmpty()) return Profile(maxHeight = 2160, codecsCsv = DEFAULT_CODECS_CSV)

        val maxHwHeightByToken = LinkedHashMap<String, Int>()
        for (probe in PROBES) {
            var bestHeight = 0
            for (info in infos) {
                if (info.isEncoder) continue
                if (!isHardwareDecoder(info)) continue
                val supported = info.supportedTypes.any { it.equals(probe.mime, ignoreCase = true) }
                if (!supported) continue
                val caps = runCatching { info.getCapabilitiesForType(probe.mime)?.videoCapabilities }.getOrNull()
                val height = when {
                    caps == null -> 1080
                    runCatching { caps.isSizeSupported(3840, 2160) }.getOrDefault(false) -> 2160
                    else -> caps.supportedHeights?.upper ?: 1080
                }
                if (height > bestHeight) bestHeight = height
            }
            if (bestHeight > 0) {
                maxHwHeightByToken[probe.token] = bestHeight.coerceAtMost(2160)
            }
        }

        if (maxHwHeightByToken.isEmpty()) {
            return Profile(maxHeight = 2160, codecsCsv = DEFAULT_CODECS_CSV)
        }

        val maxDeviceHeight = (maxHwHeightByToken.values.maxOrNull() ?: 2160).coerceIn(720, 2160)
        // Put codecs that hardware-decode the device's top resolution first (ordered by modern codec efficiency),
        // followed by remaining hardware-supported codecs as lower-resolution fallbacks.
        val ordered = PROBES
            .filter { maxHwHeightByToken.containsKey(it.token) }
            .sortedWith(
                compareByDescending<CodecProbe> { (maxHwHeightByToken[it.token] ?: 0) >= maxDeviceHeight }
                    .thenByDescending { maxHwHeightByToken[it.token] ?: 0 }
                    .thenByDescending { it.efficiencyRank },
            )
            .map { it.token }

        Profile(
            maxHeight = maxDeviceHeight,
            codecsCsv = ordered.ifEmpty { listOf("hevc", "vp9", "avc1") }.joinToString(","),
        )
    }.getOrElse {
        Profile(maxHeight = 2160, codecsCsv = DEFAULT_CODECS_CSV)
    }

    private fun isHardwareDecoder(info: MediaCodecInfo): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            if (info.isSoftwareOnly) return false
            if (info.isHardwareAccelerated) return true
        }
        val name = info.name.lowercase(Locale.ROOT)
        if (
            name.startsWith("omx.google.") ||
            name.startsWith("c2.android.") ||
            name.startsWith("omx.ffmpeg.") ||
            name.contains(".sw.") ||
            name.endsWith(".sw")
        ) {
            return false
        }
        return true
    }
}
