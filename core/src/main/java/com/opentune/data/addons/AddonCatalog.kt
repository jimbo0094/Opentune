package com.opentune.data.addons

import com.opentune.data.model.Song
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withTimeoutOrNull

/**
 * High-level coordinator for OpenTune Add-on Protocol v2 providers (such as SoundCloud).
 * Handles metadata search, primary stream resolution, and Radio / Up Next (`related`).
 */
object AddonCatalog {
    private const val SEARCH_TIMEOUT_MS = 10_000L
    private val trackMetaCache = java.util.concurrent.ConcurrentHashMap<String, Triple<String, String, Int>>()

    fun metadataAddons(): List<AudioAddon> = AddonStore.withCapability(AddonCapability.METADATA)

    fun addonForItem(songId: String): Pair<AudioAddon, String>? {
        val (addonId, nativeId) = AddonItemId.parse(songId) ?: return null
        val addon = AddonStore.byAddonId(addonId) ?: return null
        return addon to nativeId
    }

    /**
     * True when [songId] belongs to an add-on with `upgradeable == false`:
     * plays strictly from its own add-on without lossless upgrade attempts, and
     * Up Next / Radio uses only that add-on's `related` endpoint.
     */
    fun isIsolatedAddonTrack(songId: String): Boolean {
        val (addon, _) = addonForItem(songId) ?: return AddonItemId.isAddonId(songId)
        return !addon.manifest.upgradeable
    }

    fun isUpgradeableAddonTrack(songId: String): Boolean {
        val (addon, _) = addonForItem(songId) ?: return false
        return addon.manifest.upgradeable
    }

    /** True when [songId] belongs to an enabled Protocol v2 add-on whose manifest permits offline downloads. */
    fun isDownloadableAddonTrack(songId: String): Boolean {
        val (addon, _) = addonForItem(songId) ?: return false
        return addon.manifest.supportsAudioSource && addon.manifest.downloads
    }

    suspend fun search(
        addon: AudioAddon,
        query: String,
        type: String = "tracks",
        limit: Int = 20,
        cursor: String? = null,
    ): AddonSearchResult {
        if (!addon.manifest.supportsMetadata) return AddonSearchResult()
        val client = AddonClient.forBase(addon.base)
        return client.searchV2(query = query, type = type, limit = limit, cursor = cursor)
    }

    suspend fun searchTracks(addon: AudioAddon, query: String, limit: Int = 20): List<Song> {
        val result = search(addon, query, type = "tracks", limit = limit)
        return result.tracks.filter { it.playable }.map { toSong(addon, it) }
    }

    /** Queries all enabled Protocol v2 metadata add-ons in parallel. */
    suspend fun searchAllTracks(query: String, limit: Int = 20): List<Pair<AudioAddon, List<Song>>> = coroutineScope {
        val addons = metadataAddons()
        if (addons.isEmpty()) return@coroutineScope emptyList()
        addons.map { addon ->
            async {
                val songs = withTimeoutOrNull(SEARCH_TIMEOUT_MS) {
                    runCatching { searchTracks(addon, query, limit) }.getOrDefault(emptyList())
                }.orEmpty()
                addon to songs
            }
        }.awaitAll().filter { it.second.isNotEmpty() }
    }

    /**
     * Resolves a primary playable stream for an `addon:<addonId>:<nativeId>` track.
     * If the owning add-on does not declare `audio_source` (e.g. Spotify), matches the track
     * by `(title, artist, durationSec)` against enabled Protocol v2 `audio_source` add-ons.
     */
    suspend fun resolvePrimaryStream(
        songId: String,
        tier: String = "HIGH",
        fresh: Boolean = false,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): AddonStream {
        val (addon, nativeId) = addonForItem(songId)
            ?: error("Add-on for track $songId is not installed or enabled")
        if (addon.manifest.supportsAudioSource) {
            val client = AddonClient.forBase(addon.base)
            val stream = client.stream(nativeId, addon.manifest, tier, fresh = fresh)
            return stream.copy(
                addonId = addon.key,
                provider = addon.manifest.name,
                trackId = nativeId,
                tier = tier,
            )
        }

        // Non-streaming catalog add-on (e.g. Spotify): search enabled audio_source + metadata add-ons.
        val cached = trackMetaCache[songId]
        val effTitle = title?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.first
        val effArtist = artist?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.second
        val effDur = if (durationSec > 0) durationSec else (cached?.third ?: 0)
        val query = listOfNotNull(effTitle, effArtist).joinToString(" ")
        require(query.isNotEmpty()) { "${addon.manifest.name} does not provide audio streams directly" }
        val audioAddons = AddonStore.withCapability(AddonCapability.AUDIO_SOURCE)
            .filter { it.manifest.protocolVersion >= 2 && it.manifest.supportsMetadata }
            .sortedByDescending { it.manifest.upgradeable }
        for (audioAddon in audioAddons) {
            val stream = runCatching {
                val client = AddonClient.forBase(audioAddon.base)
                val candidates = client.searchV2(query, type = "tracks", limit = 5).tracks.filter { it.playable }
                val picked = (if (effDur > 0) candidates.firstOrNull {
                    val d = (it.durationMs / 1000L).toInt()
                    d > 0 && kotlin.math.abs(d - effDur) <= 6
                } else null)
                    ?: candidates.firstOrNull()
                    ?: return@runCatching null
                client.stream(picked.id, audioAddon.manifest, tier, fresh = fresh).copy(
                    addonId = audioAddon.key,
                    provider = audioAddon.manifest.name,
                    trackId = picked.id,
                    tier = tier,
                )
            }.getOrNull()
            if (stream != null) return stream
        }
        error("No enabled audio source add-on could play \"$query\"")
    }

    /** Returns all enabled Protocol v2 add-ons that declare `related` and can recommend globally (`upgradeable: true`). */
    fun relatedAddons(): List<AudioAddon> =
        AddonStore.withCapability(AddonCapability.RELATED).filter {
            it.manifest.protocolVersion >= 2 && it.manifest.upgradeable
        }

    private fun parseDurationSec(text: String?): Int {
        if (text.isNullOrBlank()) return 0
        val parts = text.trim().split(":").mapNotNull { it.toIntOrNull() }
        return when (parts.size) {
            2 -> parts[0] * 60 + parts[1]
            3 -> parts[0] * 3600 + parts[1] * 60 + parts[2]
            else -> 0
        }
    }

    /** Fetches Radio / Up Next continuations from the track's own add-on (`GET /related/{id}`). */
    suspend fun related(songId: String, limit: Int = 20): List<Song> {
        val (addon, nativeId) = addonForItem(songId) ?: return emptyList()
        if (!addon.manifest.supportsRelated) return emptyList()
        val client = AddonClient.forBase(addon.base)
        val tracks = runCatching { client.related(nativeId, limit) }.getOrDefault(emptyList())
        return tracks.filter { it.playable }.map { toSong(addon, it) }
    }

    /**
     * Fetches AutoPlay recommendations from a specific Protocol v2 `related` add-on (e.g. `youtube`, `spotify`, `soundcloud`),
     * passing `title`, `artist`, and `duration` so cross-add-on seeds work seamlessly.
     */
    suspend fun relatedFrom(addonId: String, song: Song, limit: Int = 20): List<Song> {
        val addon = relatedAddons().firstOrNull { it.manifest.id.equals(addonId.trim(), ignoreCase = true) }
            ?: return emptyList()
        val parsed = AddonItemId.parse(song.videoId)
        val nativeId = when {
            parsed != null && parsed.first.equals(addon.manifest.id, ignoreCase = true) -> parsed.second
            parsed == null -> song.videoId
            else -> "lookup"
        }
        val client = AddonClient.forBase(addon.base)
        val tracks = runCatching {
            client.related(
                trackId = nativeId,
                limit = limit,
                title = song.title,
                artist = song.artist,
                durationSec = parseDurationSec(song.durationText),
            )
        }.getOrDefault(emptyList())
        return tracks.filter { it.playable }.map { toSong(addon, it) }
    }

    /** Returns all enabled Protocol v2 add-ons that declare `canvas` (and are signed in when login is required). */
    fun canvasAddons(): List<AudioAddon> =
        AddonStore.withCapability(AddonCapability.CANVAS).filter { addon ->
            addon.manifest.isV2 && (!addon.manifest.login || !AddonStore.authTokenFor(addon.manifest.id).isNullOrBlank())
        }

    /** Fetches a looping Canvas video URL for [song] from enabled Protocol v2 `canvas` add-ons. */
    suspend fun fetchCanvas(song: Song, durationSec: Int = 0): String? {
        val addons = canvasAddons()
        if (addons.isEmpty()) return null
        val parsed = AddonItemId.parse(song.videoId)
        val effDur = if (durationSec > 0) durationSec else parseDurationSec(song.durationText)
        for (addon in addons) {
            val nativeId =
                if (parsed != null && parsed.first.equals(addon.manifest.id, ignoreCase = true)) parsed.second
                else "lookup"
            val url = runCatching {
                AddonClient.forBase(addon.base).canvas(
                    trackId = nativeId,
                    title = song.title,
                    artist = song.artist,
                    durationSec = effDur,
                )
            }.getOrNull()
            if (!url.isNullOrBlank()) return url
        }
        return null
    }

    /** Fetches a Protocol v2 add-on playlist (`GET /playlist/{nativeId}`). */
    suspend fun fetchPlaylist(itemId: String, fresh: Boolean = false): Pair<AudioAddon, AddonPlaylistDetail>? {
        val (addon, rawNativeId) = addonForItem(itemId) ?: return null
        val nativeId = rawNativeId.removePrefix("playlist:")
        val mustRefresh = fresh || nativeId == "likes" || nativeId == "liked"
        val detail = runCatching { AddonClient.forBase(addon.base).playlist(nativeId, fresh = mustRefresh) }.getOrNull() ?: return null
        return addon to detail
    }

    /** Returns all enabled, accessible Protocol v2 add-ons that declare the `video` capability. */
    fun videoAddons(): List<AudioAddon> = AddonStore.withCapability(AddonCapability.VIDEO)

    /** True when at least one enabled Protocol v2 add-on declares the `video` capability. */
    fun hasVideoAddon(): Boolean = videoAddons().isNotEmpty()

    /**
     * Finds the enabled Protocol v2 `video` add-on and track ID to use for [songId]:
     * - If [songId] belongs to an add-on that declares `video`, use that add-on directly.
     * - If [songId] belongs to an isolated (`upgradeable == false`) non-video add-on, return null.
     * - Otherwise (upgradeable catalog add-on or non-addon track), fall back to the first enabled
     *   `upgradeable == true` add-on declaring `video` (using `"lookup"` for foreign add-on IDs).
     */
    private fun videoAddonFor(songId: String): Pair<AudioAddon, String>? {
        val owner = addonForItem(songId)
        if (owner != null) {
            val (addon, nativeId) = owner
            if (addon.manifest.supportsVideo) return addon to nativeId
            if (!addon.manifest.upgradeable) return null
            val fallback = videoAddons().firstOrNull { it.manifest.upgradeable } ?: return null
            return fallback to "lookup"
        }
        val fallback = videoAddons().firstOrNull { it.manifest.upgradeable } ?: return null
        return fallback to songId
    }

    /** True when an enabled Protocol v2 `video` add-on can serve a music video for [songId]. */
    fun supportsVideo(songId: String): Boolean = videoAddonFor(songId) != null

    /** Resolves a music video stream from the appropriate Protocol v2 `video` add-on (`GET /video/{id}`). */
    suspend fun resolveVideo(
        songId: String,
        maxHeight: Int = 1080,
        fresh: Boolean = false,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): AddonVideoStream? {
        val (addon, nativeId) = videoAddonFor(songId) ?: return null
        val cached = trackMetaCache[songId]
        val effTitle = title?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.first
        val effArtist = artist?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.second
        val effDur = if (durationSec > 0) durationSec else (cached?.third ?: 0)
        if (nativeId == "lookup" && effTitle.isNullOrBlank()) return null
        return runCatching {
            AddonClient.forBase(addon.base).video(
                id = nativeId,
                maxHeight = maxHeight,
                fresh = fresh,
                title = effTitle,
                artist = effArtist,
                durationSec = effDur,
            )
        }.getOrNull()
    }

    /** Fetches a Protocol v2 add-on artist page (`GET /artist/{nativeId}`). */
    suspend fun fetchArtist(itemId: String, limit: Int = 25): Pair<AudioAddon, AddonArtistDetail>? {
        val (addon, rawNativeId) = addonForItem(itemId) ?: return null
        val nativeId = rawNativeId.removePrefix("artist:").removePrefix("user:")
        val detail = runCatching { AddonClient.forBase(addon.base).artist(nativeId, limit) }.getOrNull() ?: return null
        return addon to detail
    }

    /** Fetches a Protocol v2 add-on album page (`GET /album/{nativeId}`). */
    suspend fun fetchAlbum(itemId: String): Pair<AudioAddon, AddonAlbumDetail>? {
        val (addon, rawNativeId) = addonForItem(itemId) ?: return null
        val nativeId = rawNativeId.removePrefix("album:")
        val detail = runCatching { AddonClient.forBase(addon.base).album(nativeId) }.getOrNull() ?: return null
        return addon to detail
    }

    /** Fetches library playlists from all enabled, signed-in Protocol v2 add-ons with `library` or `playlists`. */
    suspend fun fetchLibraryPlaylists(limit: Int = 30): List<Pair<AudioAddon, AddonPlaylist>> = coroutineScope {
        val addons = AddonStore.sortByPlaylistOrder(
            AddonStore.addons.value.filter { addon ->
                AddonStore.isAccessible(addon) &&
                    addon.manifest.isV2 &&
                    (addon.manifest.hasCapability(AddonCapability.LIBRARY) || addon.manifest.supportsPlaylistRead) &&
                    !AddonStore.authTokenFor(addon.manifest.id).isNullOrBlank()
            },
        )
        if (addons.isEmpty()) return@coroutineScope emptyList()
        addons.map { addon ->
            async {
                val list = withTimeoutOrNull(SEARCH_TIMEOUT_MS) {
                    runCatching { AddonClient.forBase(addon.base).libraryPlaylists(limit) }.getOrDefault(emptyList())
                }.orEmpty()
                list.map { addon to it }
            }
        }.awaitAll().flatten()
    }

    /** Reports a played track to its Protocol v2 add-on (`POST /history/played`) when signed in. */
    suspend fun reportPlayed(songId: String, playedSeconds: Int) {
        val (addon, nativeId) = addonForItem(songId) ?: return
        if (!addon.manifest.isV2 || !addon.manifest.hasCapability(AddonCapability.HISTORY)) return
        if (AddonStore.authTokenFor(addon.manifest.id).isNullOrBlank()) return
        runCatching { AddonClient.forBase(addon.base).reportPlayed(nativeId, playedSeconds) }
    }

    /** Syncs a like/unlike to the track's Protocol v2 add-on (`POST`/`DELETE /library/likes/:id`). */
    suspend fun setLiked(songId: String, liked: Boolean) {
        val (addon, nativeId) = addonForItem(songId) ?: return
        if (!addon.manifest.isV2 || !addon.manifest.hasCapability(AddonCapability.LIKES)) return
        if (AddonStore.authTokenFor(addon.manifest.id).isNullOrBlank()) return
        runCatching { AddonClient.forBase(addon.base).setLiked(nativeId, liked) }
    }

    internal fun rememberTrackMeta(song: Song) {
        if (!AddonItemId.isAddonId(song.videoId)) return
        if (trackMetaCache.size > 2000) trackMetaCache.clear()
        trackMetaCache[song.videoId] = Triple(song.title, song.artist, parseDurationSec(song.durationText))
    }

    fun toSong(addon: AudioAddon, track: AddonTrack): Song {
        val videoId = AddonItemId.encode(addon.manifest.id, track.id)
        val artist = track.artist.ifBlank { addon.manifest.name }
        if (trackMetaCache.size > 2000) trackMetaCache.clear()
        trackMetaCache[videoId] = Triple(track.title, artist, (track.durationMs / 1000L).toInt())
        return Song(
            videoId = videoId,
            title = track.title,
            artist = artist,
            thumbnailUrl = track.artwork,
            durationText = formatDuration(track.durationMs),
            artistId = track.artistId?.let { AddonItemId.encode(addon.manifest.id, "artist:$it") },
            albumId = track.albumId?.let { AddonItemId.encode(addon.manifest.id, "album:$it") },
            albumName = track.album,
            isExplicit = track.explicit,
            queueSource = addon.manifest.name,
        )
    }

    private fun formatDuration(durationMs: Long): String? {
        if (durationMs <= 0L) return null
        val totalSeconds = durationMs / 1000L
        val hours = totalSeconds / 3600L
        val minutes = (totalSeconds % 3600L) / 60L
        val seconds = totalSeconds % 60L
        return if (hours > 0L) String.format("%d:%02d:%02d", hours, minutes, seconds)
        else String.format("%d:%02d", minutes, seconds)
    }
}
