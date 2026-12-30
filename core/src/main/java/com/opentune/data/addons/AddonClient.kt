package com.opentune.data.addons

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.ConcurrentHashMap

/**
 * Each source coalesces identical requests and caches successful responses, never failures.
 * Different requests go out side by side: one song's search no longer waits behind another's.
 * A rate limit is held per song by [AddonResolver], not here for every song at once.
 */
class AddonClient(
    val base: String,
    private val fetch: suspend (String) -> String = { url -> AddonHttp.text(url, AddonStore.authTokenForBase(base)) },
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private data class Cached(val at: Long, val text: String)
    private val cache = ConcurrentHashMap<String, Cached>()
    private val locks = ConcurrentHashMap<String, Mutex>()
    private suspend fun get(path: List<String>, params: Map<String, String>, ttl: Long, fresh: Boolean = false, validate: (String) -> Unit): String {
        val url = AddonProtocol.endpoint(base, path, params)
        val authScope = AddonStore.authTokenForBase(base)?.hashCode()?.toString() ?: "pub"
        val cacheKey = "$url#$authScope"
        if (locks.size > 512) locks.clear()
        return locks.computeIfAbsent(cacheKey) { Mutex() }.withLock {
            // A fresh ask always goes out: a cached answer, even one from this same moment, is the old link.
            if (!fresh) cache[cacheKey]?.takeIf { now() - it.at < ttl }?.let { return@withLock it.text }
            val text = fetch(url)
            validate(text)
            if (cache.size > 128) cache.clear()
            cache[cacheKey] = Cached(now(), text); text
        }
    }
    suspend fun manifest(fresh: Boolean = false): AddonManifest = AddonProtocol.manifest(get(listOf("manifest.json"), emptyMap(), 600_000, fresh) { AddonProtocol.manifest(it) })
    suspend fun authMe(token: String): AddonAuthMe {
        val url = AddonProtocol.endpoint(base, listOf("auth", "me"), emptyMap())
        return AddonProtocol.authMe(AddonHttp.text(url, token))
    }
    suspend fun authRefresh(currentToken: String?, refreshToken: String): AddonAuthRefreshResult {
        val url = AddonProtocol.endpoint(base, listOf("auth", "refresh"), emptyMap())
        val body = org.json.JSONObject().apply {
            put("refreshToken", refreshToken)
            if (!currentToken.isNullOrBlank()) put("token", currentToken)
        }.toString()
        return AddonProtocol.authRefresh(AddonHttp.postText(url, body, currentToken), refreshToken)
    }
    suspend fun search(query: String, manifest: AddonManifest, tier: String): List<AddonTrack> =
        AddonProtocol.search(get(listOf("search"), manifest.parameters(tier) + ("q" to query), 600_000) { AddonProtocol.search(it) })
    suspend fun searchV2(query: String, type: String = "tracks", limit: Int = 20, cursor: String? = null): AddonSearchResult {
        val params = linkedMapOf("q" to query, "type" to type, "limit" to limit.coerceIn(1, 50).toString())
        if (!cursor.isNullOrBlank()) params["cursor"] = cursor
        return AddonProtocol.searchV2(get(listOf("search"), params, 300_000) { AddonProtocol.searchV2(it) })
    }
    suspend fun matchTrack(
        title: String? = null,
        artist: String? = null,
        album: String? = null,
        durationSec: Int = 0,
        isrc: String? = null,
    ): AddonTrack? {
        val params = linkedMapOf<String, String>()
        if (!title.isNullOrBlank()) params["title"] = title.trim()
        if (!artist.isNullOrBlank()) params["artist"] = artist.trim()
        if (!album.isNullOrBlank()) params["album"] = album.trim()
        if (durationSec > 0) params["duration"] = durationSec.toString()
        if (!isrc.isNullOrBlank()) params["isrc"] = isrc.trim()
        if (params.isEmpty()) return null
        return AddonProtocol.matchTrack(get(listOf("match"), params, 300_000) { AddonProtocol.matchTrack(it) })
    }
    suspend fun track(id: String): AddonTrack =
        AddonProtocol.track(get(listOf("track", id), emptyMap(), 300_000) { AddonProtocol.track(it) })
    suspend fun related(
        trackId: String,
        limit: Int = 20,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): List<AddonTrack> {
        val params = linkedMapOf("limit" to limit.coerceIn(1, 50).toString())
        if (!title.isNullOrBlank()) params["title"] = title
        if (!artist.isNullOrBlank()) params["artist"] = artist
        if (durationSec > 0) params["duration"] = durationSec.toString()
        return AddonProtocol.related(get(listOf("related", trackId), params, 300_000) { AddonProtocol.related(it) })
    }
    suspend fun canvas(
        trackId: String,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): String? {
        val params = linkedMapOf<String, String>()
        if (!title.isNullOrBlank()) params["title"] = title.trim()
        if (!artist.isNullOrBlank()) params["artist"] = artist.trim()
        if (durationSec > 0) params["duration"] = durationSec.toString()
        val text = get(listOf("canvas", trackId), params, 3_600_000) { org.json.JSONObject(it) }
        val url = org.json.JSONObject(text).optString("url").trim()
        return url.takeIf { it.startsWith("https://", ignoreCase = true) }
    }
    suspend fun homeShelves(): List<AddonHomeShelfDescriptor> =
        AddonProtocol.homeShelves(get(listOf("home", "shelves"), emptyMap(), 120_000) { AddonProtocol.homeShelves(it) })
    suspend fun homeShelfTracks(shelfId: String, limit: Int = 20): List<AddonTrack> =
        AddonProtocol.homeShelfTracks(get(listOf("home", "shelves", shelfId), mapOf("limit" to limit.coerceIn(1, 50).toString()), 120_000) { AddonProtocol.homeShelfTracks(it) })
    suspend fun homeShelf(shelfId: String, limit: Int = 20): AddonHomeShelfData =
        AddonProtocol.homeShelf(get(listOf("home", "shelves", shelfId), mapOf("limit" to limit.coerceIn(1, 50).toString()), 120_000) { AddonProtocol.homeShelf(it) })
    suspend fun playlist(id: String, fresh: Boolean = false): AddonPlaylistDetail =
        AddonProtocol.playlist(get(listOf("playlist", id), emptyMap(), if (id == "likes" || id == "liked") 0L else 60_000L, fresh) { AddonProtocol.playlist(it) })
    suspend fun artist(id: String, limit: Int = 25): AddonArtistDetail =
        AddonProtocol.artist(get(listOf("artist", id), mapOf("limit" to limit.coerceIn(1, 50).toString()), 180_000) { AddonProtocol.artist(it) })
    suspend fun album(id: String): AddonAlbumDetail =
        AddonProtocol.album(get(listOf("album", id), emptyMap(), 180_000) { AddonProtocol.album(it) })
    suspend fun video(
        id: String,
        maxHeight: Int = DeviceVideoCapabilities.current.maxHeight,
        codecs: String? = DeviceVideoCapabilities.current.codecsCsv,
        fresh: Boolean = false,
        title: String? = null,
        artist: String? = null,
        album: String? = null,
        durationSec: Int = 0,
        isrc: String? = null,
    ): AddonVideoStream {
        val params = linkedMapOf("maxHeight" to maxHeight.coerceIn(240, 2160).toString())
        if (!codecs.isNullOrBlank()) params["codecs"] = codecs.trim()
        if (!title.isNullOrBlank()) params["title"] = title.trim()
        if (!artist.isNullOrBlank()) params["artist"] = artist.trim()
        if (!album.isNullOrBlank()) params["album"] = album.trim()
        if (durationSec > 0) params["duration"] = durationSec.toString()
        if (!isrc.isNullOrBlank()) params["isrc"] = isrc.trim()
        return AddonProtocol.video(get(listOf("video", id), params, 300_000, fresh) { AddonProtocol.video(it) })
    }
    suspend fun libraryPlaylists(limit: Int = 30, fresh: Boolean = false): List<AddonPlaylist> =
        AddonProtocol.libraryPlaylists(get(listOf("library", "playlists"), mapOf("limit" to limit.coerceIn(1, 50).toString()), 60_000, fresh) { AddonProtocol.libraryPlaylists(it) })
    suspend fun createPlaylist(
        title: String,
        trackIds: List<String> = emptyList(),
        description: String = "",
        trackTitle: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): AddonPlaylist? {
        val token = AddonStore.authTokenForBase(base) ?: return null
        val url = AddonProtocol.endpoint(base, listOf("playlists"), emptyMap())
        val body = org.json.JSONObject().apply {
            put("title", title.trim())
            if (description.isNotBlank()) put("description", description.trim())
            if (trackIds.isNotEmpty()) put("trackIds", org.json.JSONArray(trackIds))
            if (!trackTitle.isNullOrBlank()) put("trackTitle", trackTitle.trim())
            if (!artist.isNullOrBlank()) put("artist", artist.trim())
            if (durationSec > 0) put("duration", durationSec)
        }.toString()
        val text = AddonHttp.postText(url, body, token)
        cache.clear()
        val pl = org.json.JSONObject(text).optJSONObject("playlist") ?: return null
        return AddonPlaylist(
            id = pl.optString("id"),
            title = pl.optString("title", title.trim()),
            description = pl.optString("description").takeIf(String::isNotBlank),
            author = pl.optString("author").takeIf(String::isNotBlank),
            authorId = pl.optString("authorId").takeIf(String::isNotBlank),
            artwork = pl.optString("artworkURL").takeIf(String::isNotBlank),
            trackCount = pl.optInt("trackCount", trackIds.size),
        )
    }
    suspend fun addTrackToPlaylist(
        playlistId: String,
        trackId: String,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): Boolean {
        val token = AddonStore.authTokenForBase(base) ?: return false
        val url = AddonProtocol.endpoint(base, listOf("playlist", playlistId, "tracks"), emptyMap())
        val body = org.json.JSONObject().apply {
            put("trackId", trackId)
            if (!title.isNullOrBlank()) put("title", title.trim())
            if (!artist.isNullOrBlank()) put("artist", artist.trim())
            if (durationSec > 0) put("duration", durationSec)
        }.toString()
        return AddonHttp.mutate("POST", url, body, token).also { if (it) cache.clear() }
    }
    suspend fun removeTrackFromPlaylist(playlistId: String, trackId: String): Boolean {
        val token = AddonStore.authTokenForBase(base) ?: return false
        val url = AddonProtocol.endpoint(base, listOf("playlist", playlistId, "tracks", trackId), emptyMap())
        return AddonHttp.mutate("DELETE", url, null, token).also { if (it) cache.clear() }
    }
    suspend fun deletePlaylist(playlistId: String): Boolean {
        val token = AddonStore.authTokenForBase(base) ?: return false
        val url = AddonProtocol.endpoint(base, listOf("playlist", playlistId), emptyMap())
        return AddonHttp.mutate("DELETE", url, null, token).also { if (it) cache.clear() }
    }
    suspend fun reportPlayed(trackId: String, playedSeconds: Int): Boolean {
        val token = AddonStore.authTokenForBase(base) ?: return false
        val url = AddonProtocol.endpoint(base, listOf("history", "played"), emptyMap())
        val body = org.json.JSONObject().put("trackId", trackId).put("playedSeconds", playedSeconds).toString()
        return AddonHttp.mutate("POST", url, body, token)
    }
    suspend fun setLiked(trackId: String, liked: Boolean): Boolean {
        val token = AddonStore.authTokenForBase(base) ?: return false
        val url = AddonProtocol.endpoint(base, listOf("library", "likes", trackId), emptyMap())
        return AddonHttp.mutate(if (liked) "POST" else "DELETE", url, null, token).also { if (it) cache.clear() }
    }
    /** [fresh]: a new link, not the one handed out before (which may have expired). */
    suspend fun stream(id: String, manifest: AddonManifest, tier: String, fresh: Boolean = false): AddonStream =
        AddonProtocol.stream(get(listOf("stream", id), manifest.parameters(tier), 300_000, fresh) { AddonProtocol.stream(it) })
    companion object {
        private val clients = ConcurrentHashMap<String, AddonClient>()
        fun forBase(base: String): AddonClient = clients.getOrPut(base) { AddonClient(base) }
        fun clear() { clients.clear() }
    }
}
