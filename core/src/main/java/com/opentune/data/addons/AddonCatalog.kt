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
    private data class TrackMeta(
        val title: String,
        val artist: String,
        val album: String? = null,
        val durationSec: Int = 0,
        val isrc: String? = null,
    )
    private val trackMetaCache = java.util.concurrent.ConcurrentHashMap<String, TrackMeta>()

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
        album: String? = null,
        durationSec: Int = 0,
        isrc: String? = null,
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

        // Non-streaming catalog add-on: match against enabled audio_source + metadata add-ons.
        val cached = trackMetaCache[songId]
        val effTitle = title?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.title
        val effArtist = artist?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.artist
        val effAlbum = album?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.album
        val effDur = if (durationSec > 0) durationSec else (cached?.durationSec ?: 0)
        val effIsrc = isrc?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.isrc
        val query = listOfNotNull(effTitle, effArtist).joinToString(" ")
        require(query.isNotEmpty() || !effIsrc.isNullOrBlank()) {
            "${addon.manifest.name} does not provide audio streams directly"
        }
        val audioAddons = AddonStore.withCapability(AddonCapability.AUDIO_SOURCE)
            .filter { it.manifest.protocolVersion >= 2 && it.manifest.supportsMetadata }
            .sortedByDescending { it.manifest.upgradeable }
        for (audioAddon in audioAddons) {
            val stream = runCatching {
                val client = AddonClient.forBase(audioAddon.base)
                // 1. Prefer the add-on's dedicated /match endpoint (ISRC-first + strict server-side scoring)
                var picked = runCatching {
                    client.matchTrack(
                        title = effTitle,
                        artist = effArtist,
                        album = effAlbum,
                        durationSec = effDur,
                        isrc = effIsrc,
                    )
                }.getOrNull()?.takeIf { it.playable }

                // 2. Fallback to /search with strict client-side scoring when /match is unavailable
                if (picked == null && query.isNotEmpty()) {
                    val candidates = client.searchV2(query, type = "tracks", limit = 10).tracks.filter { it.playable }
                    picked = pickStrictCandidate(candidates, effTitle.orEmpty(), effArtist.orEmpty(), effAlbum, effDur)
                }

                val matched = picked ?: return@runCatching null
                client.stream(matched.id, audioAddon.manifest, tier, fresh = fresh).copy(
                    addonId = audioAddon.key,
                    provider = audioAddon.manifest.name,
                    trackId = matched.id,
                    tier = tier,
                )
            }.getOrNull()
            if (stream != null) return stream
        }
        error("No enabled audio source add-on could play \"${query.ifEmpty { effIsrc.orEmpty() }}\"")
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
        maxHeight: Int = DeviceVideoCapabilities.current.maxHeight,
        codecs: String? = DeviceVideoCapabilities.current.codecsCsv,
        fresh: Boolean = false,
        title: String? = null,
        artist: String? = null,
        album: String? = null,
        durationSec: Int = 0,
        isrc: String? = null,
    ): AddonVideoStream? {
        val (addon, nativeId) = videoAddonFor(songId) ?: return null
        val cached = trackMetaCache[songId]
        val effTitle = title?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.title
        val effArtist = artist?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.artist
        val effAlbum = album?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.album
        val effDur = if (durationSec > 0) durationSec else (cached?.durationSec ?: 0)
        val effIsrc = isrc?.trim()?.takeIf { it.isNotEmpty() } ?: cached?.isrc
        if (nativeId == "lookup" && effTitle.isNullOrBlank() && effIsrc.isNullOrBlank()) return null
        return runCatching {
            AddonClient.forBase(addon.base).video(
                id = nativeId,
                maxHeight = maxHeight,
                codecs = codecs,
                fresh = fresh,
                title = effTitle,
                artist = effArtist,
                album = effAlbum,
                durationSec = effDur,
                isrc = effIsrc,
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
        val prev = trackMetaCache[song.videoId]
        val parsedDur = parseDurationSec(song.durationText)
        trackMetaCache[song.videoId] = TrackMeta(
            title = song.title,
            artist = song.artist,
            album = song.albumName?.takeIf { it.isNotBlank() } ?: prev?.album,
            durationSec = if (parsedDur > 0) parsedDur else (prev?.durationSec ?: 0),
            isrc = prev?.isrc,
        )
    }

    fun toSong(addon: AudioAddon, track: AddonTrack): Song {
        val videoId = AddonItemId.encode(addon.manifest.id, track.id)
        val artist = track.artist.ifBlank { addon.manifest.name }
        if (trackMetaCache.size > 2000) trackMetaCache.clear()
        val prev = trackMetaCache[videoId]
        val durSec = (track.durationMs / 1000L).toInt()
        trackMetaCache[videoId] = TrackMeta(
            title = track.title,
            artist = artist,
            album = track.album?.takeIf { it.isNotBlank() } ?: prev?.album,
            durationSec = if (durSec > 0) durSec else (prev?.durationSec ?: 0),
            isrc = track.isrc?.takeIf { it.isNotBlank() } ?: prev?.isrc,
        )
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

    private val unwantedVariantTerms = listOf(
        "karaoke", "cover", "tribute", "lyric", "lyrics", "sped up", "slowed",
        "nightcore", "8d", "live", "acoustic", "remix", "instrumental", "mashup",
        "lofi", "lo fi", "reverb",
    )

    private fun normalizeMatch(raw: String): String =
        java.text.Normalizer.normalize(raw.lowercase(java.util.Locale.ROOT), java.text.Normalizer.Form.NFKD)
            .replace(Regex("[\\u0300-\\u036f]"), "")
            .replace("&", " and ")
            .replace(Regex("[^a-z0-9\\s]"), " ")
            .replace(Regex("\\s+"), " ")
            .trim()

    private fun stripDecorations(raw: String): String = raw
        .replace(Regex("\\s*[\\(\\[]\\s*(?:feat\\.?|ft\\.?|with)\\b[^\\)\\]]*[\\)\\]]", RegexOption.IGNORE_CASE), " ")
        .replace(Regex("\\s*[-–—]\\s*(?:remaster(?:ed)?(?:\\s+\\d{4})?|radio edit|single version|album version|explicit|clean|bonus track).*$", RegexOption.IGNORE_CASE), " ")
        .replace(Regex("\\s*[\\(\\[]\\s*(?:remaster(?:ed)?(?:\\s+\\d{4})?|radio edit|single version|album version|explicit|clean|bonus track)\\s*[\\)\\]]", RegexOption.IGNORE_CASE), " ")
        .replace(Regex("\\s+(?:feat\\.?|ft\\.?)\\s+.+$", RegexOption.IGNORE_CASE), " ")
        .trim()

    private fun hasPhrase(haystack: String, phrase: String): Boolean =
        haystack.isNotEmpty() && phrase.isNotEmpty() && " $haystack ".contains(" $phrase ")

    internal fun pickStrictCandidate(
        candidates: List<AddonTrack>,
        targetTitle: String,
        targetArtist: String,
        targetAlbum: String?,
        targetDurationSec: Int,
    ): AddonTrack? {
        val wantTitleFull = normalizeMatch(targetTitle)
        val wantTitleClean = normalizeMatch(stripDecorations(targetTitle)).ifEmpty { wantTitleFull }
        if (wantTitleClean.isEmpty()) return null
        val wantTitleTokens = wantTitleClean.split(' ').filter { it.isNotEmpty() }
        val wantArtistNorm = normalizeMatch(targetArtist.replace(Regex("\\s*-\\s*topic$", RegexOption.IGNORE_CASE), ""))
        val wantArtists = targetArtist
            .replace(Regex("\\s*-\\s*topic$", RegexOption.IGNORE_CASE), "")
            .split(Regex("\\s*(?:,|;|/|\\s+&\\s+|\\s+feat\\.?\\s+|\\s+ft\\.?\\s+|\\s+with\\s+|\\s+x\\s+)\\s*", RegexOption.IGNORE_CASE))
            .map(::normalizeMatch)
            .filter { it.length >= 2 }
        val wantAlbumNorm = targetAlbum?.let { normalizeMatch(stripDecorations(it)) }.orEmpty()

        var best: AddonTrack? = null
        var bestScore = Int.MIN_VALUE

        for (cand in candidates) {
            val candTitleFull = normalizeMatch(cand.title)
            val candTitleClean = normalizeMatch(stripDecorations(cand.title)).ifEmpty { candTitleFull }
            if (candTitleClean.isEmpty()) continue

            if (unwantedVariantTerms.any { term -> hasPhrase(candTitleFull, term) && !hasPhrase(wantTitleFull, term) }) {
                continue
            }

            val candTitleTokens = candTitleClean.split(' ').filter { it.isNotEmpty() }
            val candTokenSet = candTitleTokens.toSet()
            val matchedTokens = wantTitleTokens.count { it in candTokenSet }
            val coverage = matchedTokens.toDouble() / wantTitleTokens.size.coerceAtLeast(1)

            var score = when {
                candTitleClean == wantTitleClean -> 100
                candTitleFull == wantTitleFull -> 95
                coverage >= 0.7 && (hasPhrase(candTitleClean, wantTitleClean) || hasPhrase(wantTitleClean, candTitleClean)) -> 70
                coverage >= 0.75 -> 55
                else -> continue
            }
            score -= ((candTitleTokens.size - matchedTokens).coerceAtLeast(0) * 4).coerceAtMost(24)

            if (wantArtistNorm.isNotEmpty()) {
                val candArtistNorm = normalizeMatch(cand.artist.replace(Regex("\\s*-\\s*topic$", RegexOption.IGNORE_CASE), ""))
                val matchesArtist = { a: String -> hasPhrase(candArtistNorm, a) || hasPhrase(candTitleFull, a) }
                score += when {
                    candArtistNorm == wantArtistNorm -> 60
                    wantArtists.isNotEmpty() && wantArtists.all(matchesArtist) -> 50
                    wantArtists.isNotEmpty() && matchesArtist(wantArtists.first()) -> 35
                    wantArtists.any(matchesArtist) -> 20
                    else -> continue
                }
            }

            val candDur = (cand.durationMs / 1000L).toInt()
            if (targetDurationSec > 0 && candDur > 0) {
                val diff = kotlin.math.abs(candDur - targetDurationSec)
                score += when {
                    diff <= 3 -> 30
                    diff <= 6 -> 20
                    diff <= 12 -> 5
                    diff > 180 -> continue
                    diff > 60 -> -45
                    diff > 25 -> -25
                    else -> 0
                }
            }

            if (wantAlbumNorm.isNotEmpty() && !cand.album.isNullOrBlank()) {
                val candAlbumNorm = normalizeMatch(stripDecorations(cand.album))
                if (candAlbumNorm == wantAlbumNorm) score += 15
                else if (hasPhrase(candAlbumNorm, wantAlbumNorm) || hasPhrase(wantAlbumNorm, candAlbumNorm)) score += 8
            }

            if (score >= 50 && score > bestScore) {
                bestScore = score
                best = cand
            }
        }
        return best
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
