package com.opentune.data.covers

import com.opentune.data.Http
import com.opentune.data.model.highResArtwork
import com.opentune.data.model.highResArtworkFallback
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request

/**
 * Resolves a thumbnail URL to its highest-resolution reachable variant.
 *
 * Google / YouTube Music URLs (`=w1440-h1440-l95-rj`) and catalogue covers are
 * returned immediately with no network I/O. Only `ytimg.com` URLs upgraded to
 * `maxresdefault.jpg` are probed with a cached HTTP `HEAD` request so older
 * uploads that return 404 fall back cleanly to `hqdefault.jpg`.
 */
object ArtworkUrls {
    private const val MAX_CACHE_ENTRIES = 512
    private val reachableCache = ConcurrentHashMap<String, Boolean>()

    /**
     * Upgrades [url] via [highResArtwork] and, when a fallback applies
     * (`ytimg.com` `maxresdefault.jpg`), checks reachability via [probe] before
     * returning it — falling back to [highResArtworkFallback] (`hqdefault.jpg`)
     * when `maxresdefault.jpg` is unavailable.
     */
    suspend fun resolveHighRes(
        url: String?,
        probe: (suspend (String) -> Boolean?)? = null,
    ): String? {
        val primary = url.highResArtwork() ?: return null
        val fallback = primary.highResArtworkFallback() ?: return primary
        val cached = reachableCache[primary]
        if (cached != null) return if (cached) primary else fallback
        val result = if (probe != null) probe(primary) else probeHead(primary)
        if (result != null) {
            if (reachableCache.size >= MAX_CACHE_ENTRIES) {
                reachableCache.keys.take(reachableCache.size - MAX_CACHE_ENTRIES + 1).forEach(reachableCache::remove)
            }
            reachableCache[primary] = result
        }
        return if (result == true) primary else fallback
    }

    internal suspend fun probeHead(url: String): Boolean? = withContext(Dispatchers.IO) {
        runCatching {
            Http.client.newCall(Request.Builder().url(url).head().build()).execute().use { it.isSuccessful }
        }.getOrNull()
    }

    internal fun clearCache() {
        reachableCache.clear()
    }
}
