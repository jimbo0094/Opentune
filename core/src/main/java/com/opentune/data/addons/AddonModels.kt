package com.opentune.data.addons

import org.json.JSONObject
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.Locale

/** Fixed messages only: a server's response can contain signed URLs and credentials. */
enum class AddonStreamError(val description: String) {
    NO_STREAM("source could not resolve this recording"),
    ENCRYPTED("encrypted audio is not supported"),
    INVALID_URL("missing or invalid HTTPS audio URL"),
    UNSUPPORTED_CODEC("missing or unsupported audio codec"),
}
class AddonStreamException(val reason: AddonStreamError) : IllegalArgumentException(reason.description)

/** Declared capability names in OpenTune Add-on Protocol v2. */
object AddonCapability {
    const val AUDIO_SOURCE = "audio_source"
    const val METADATA = "metadata"
    const val RELATED = "related"
    const val VIDEO = "video"
    const val HOME = "home"
    const val PLAYLISTS = "playlists"
    const val PLAYLIST_READ = "playlist_read"
    const val PLAYLIST_ADD = "playlist_add"
    const val PLAYLIST_WRITE = "playlist_write"
    const val LYRICS = "lyrics"
    const val SEARCH_SUGGESTIONS = "search_suggestions"
    const val LIBRARY = "library"
    const val LIKES = "likes"
    const val HISTORY = "history"
    const val CANVAS = "canvas"
}

/** Namespaced item identifiers (`addon:<addonId>:<nativeId>`) for cross-source tracks/artists/albums. */
object AddonItemId {
    const val PREFIX = "addon:"

    fun encode(addonId: String, nativeId: String): String = "$PREFIX${addonId.trim()}:${nativeId.trim()}"

    fun isAddonId(id: String): Boolean = parse(id) != null

    /** Returns `(addonId, nativeId)` or `null` if [id] is not an add-on item identifier. */
    fun parse(id: String): Pair<String, String>? {
        if (!id.startsWith(PREFIX)) return null
        val rest = id.substring(PREFIX.length)
        val sep = rest.indexOf(':')
        if (sep <= 0 || sep >= rest.lastIndex) return null
        val addonId = rest.substring(0, sep)
        val nativeId = rest.substring(sep + 1)
        if (addonId.isBlank() || nativeId.isBlank()) return null
        return addonId to nativeId
    }
}

data class AddonAuthDescriptor(
    val type: String = "browser",
    val loginUrl: String? = null,
    val oauthStartUrl: String? = null,
    val cookieDomains: List<String> = emptyList(),
    val cookieName: String? = null,
    val refreshCookieName: String? = null,
    val refreshable: Boolean = false,
    val label: String? = null,
    val instructions: String? = null,
)

/** HTTP add-on wire protocol; no downloaded code is evaluated. */
data class AddonManifest(
    val id: String,
    val name: String,
    val version: String,
    val downloads: Boolean = true,
    val outputRequired: Boolean = false,
    val defaults: Map<String, String> = emptyMap(),
    val qualities: List<String> = emptyList(),
    val protocolVersion: Int = 1,
    val capabilities: Set<String> = setOf(AddonCapability.AUDIO_SOURCE),
    val upgradeable: Boolean = false,
    val login: Boolean = false,
    val loginRequired: Boolean = false,
    val description: String = "",
    val iconUrl: String? = null,
    val auth: AddonAuthDescriptor? = null,
) {
    val isV2: Boolean get() = protocolVersion >= 2
    fun hasCapability(capability: String): Boolean = capability in capabilities
    val supportsMetadata: Boolean get() = isV2 && hasCapability(AddonCapability.METADATA)
    val supportsAudioSource: Boolean get() = hasCapability(AddonCapability.AUDIO_SOURCE)
    val supportsRelated: Boolean get() = isV2 && hasCapability(AddonCapability.RELATED)
    val supportsVideo: Boolean get() = isV2 && hasCapability(AddonCapability.VIDEO)
    val supportsCanvas: Boolean get() = isV2 && hasCapability(AddonCapability.CANVAS)
    val supportsPlaylistRead: Boolean
        get() = isV2 && (
            hasCapability(AddonCapability.PLAYLIST_READ) ||
                hasCapability(AddonCapability.PLAYLIST_ADD) ||
                hasCapability(AddonCapability.PLAYLIST_WRITE) ||
                hasCapability(AddonCapability.PLAYLISTS)
            )
    val supportsPlaylistAdd: Boolean
        get() = isV2 && (hasCapability(AddonCapability.PLAYLIST_ADD) || hasCapability(AddonCapability.PLAYLIST_WRITE))
    val supportsPlaylistWrite: Boolean
        get() = isV2 && hasCapability(AddonCapability.PLAYLIST_WRITE)
    /** Legacy v1 add-ons are always lossless upgrade sources; v2 add-ons only if they opt in as upgradeable audio sources. */
    val isLosslessUpgradeSource: Boolean get() = !isV2 || (upgradeable && supportsAudioSource && !supportsMetadata)

    fun parameters(tier: String): Map<String, String> = defaults + ("quality" to matchTier(tier, qualities))
}
data class AddonTrack(
    val id: String,
    val title: String,
    val artist: String,
    val album: String?,
    val durationMs: Long,
    val artwork: String?,
    val streamUrl: String?,
    val format: String,
    val artistId: String? = null,
    val albumId: String? = null,
    val permalinkUrl: String? = null,
    val isrc: String? = null,
    val explicit: Boolean = false,
    val playable: Boolean = true,
)
data class AddonArtist(
    val id: String,
    val name: String,
    val artwork: String? = null,
    val description: String? = null,
    val followers: Long? = null,
    val trackCount: Int? = null,
)
data class AddonAlbum(
    val id: String,
    val title: String,
    val artist: String,
    val artistId: String? = null,
    val artwork: String? = null,
    val trackCount: Int? = null,
    val year: Int? = null,
)
data class AddonPlaylist(
    val id: String,
    val title: String,
    val author: String? = null,
    val authorId: String? = null,
    val description: String? = null,
    val artwork: String? = null,
    val trackCount: Int? = null,
    val permalinkUrl: String? = null,
    val isSystem: Boolean = false,
)
data class AddonAuthMe(
    val authenticated: Boolean,
    val userId: String? = null,
    val accountName: String? = null,
    val avatarUrl: String? = null,
    val hasGoPlus: Boolean = false,
    val expiresAt: Long? = null,
)
data class AddonAuthRefreshResult(
    val token: String,
    val refreshToken: String,
    val expiresAt: Long? = null,
)
data class AddonPlaylistDetail(
    val playlist: AddonPlaylist,
    val tracks: List<AddonTrack>,
)
data class AddonArtistDetail(
    val artist: AddonArtist,
    val spotlightTracks: List<AddonTrack> = emptyList(),
    val spotlightPlaylists: List<AddonPlaylist> = emptyList(),
    val topTracks: List<AddonTrack> = emptyList(),
    val albums: List<AddonAlbum> = emptyList(),
    val playlists: List<AddonPlaylist> = emptyList(),
)
data class AddonAlbumDetail(
    val album: AddonAlbum,
    val tracks: List<AddonTrack> = emptyList(),
)
data class AddonVideoStream(
    val videoId: String,
    val url: String,
    val width: Int = 0,
    val height: Int = 0,
    val mimeType: String = "video/mp4",
    val audioUrl: String? = null,
    val audioMimeType: String? = null,
)
data class AddonHomeShelfData(
    val title: String? = null,
    val tracks: List<AddonTrack> = emptyList(),
    val playlists: List<AddonPlaylist> = emptyList(),
)
data class AddonSearchResult(
    val tracks: List<AddonTrack> = emptyList(),
    val artists: List<AddonArtist> = emptyList(),
    val albums: List<AddonAlbum> = emptyList(),
    val nextCursor: String? = null,
)
data class AddonHomeShelfDescriptor(
    val id: String,
    val title: String,
    val personalized: Boolean = false,
)
data class AddonStream(val url: String, val codec: String, val transport: String?, val bits: Int?,
    val sampleRate: Int?, val kbps: Int?, val addonId: String = "", val provider: String = "",
    /** The add-on's id for the track and the tier it was asked at: what a new link for the same file is asked with. */
    val trackId: String = "", val tier: String = "") {
    val lossless get() = codec in setOf("flac", "alac", "pcm", "wav")
    val mimeType get() = when (transport) { "hls" -> "application/x-mpegURL"; "dash" -> "application/dash+xml"; else -> null }
    val extension get() = when (codec) { "flac" -> "flac"; "alac", "aac" -> "m4a"; "mp3" -> "mp3"; "opus" -> "ogg"; "pcm", "wav" -> "wav"; else -> null }
}
private fun JSONObject.text(key: String): String = opt(key)?.takeUnless { it == JSONObject.NULL }?.toString().orEmpty()

object AddonProtocol {
    /**
     * Add-ons are reached over HTTPS, except one running on this device itself (Termux, say, at
     * http://127.0.0.1:8787): that traffic never leaves the phone, so plain http is no weaker there.
     */
    fun url(raw: String): HttpUrl = requireNotNull(raw.toHttpUrlOrNull()?.takeIf {
        (it.isHttps || onThisDevice(it)) && it.username.isEmpty() && it.password.isEmpty() && it.fragment == null
    }) { "Enter an HTTPS add-on URL without a username, password or fragment (plain http only for one on this device, such as http://127.0.0.1:8787)." }

    /** An address that is this device: `localhost`, `127.x.x.x` or `::1`, whatever port. */
    fun localHost(host: String): Boolean = host == "localhost" || host == "::1" || LOOPBACK_V4.matches(host)
    private val LOOPBACK_V4 = Regex("""127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}""")

    /** A plain-http [url] to an add-on on this device. */
    fun onThisDevice(url: HttpUrl): Boolean = url.scheme == "http" && localHost(url.host)

    /**
     * Whether a request for [first] may be sent on to [next] by a redirect. An add-on out on the
     * internet must not be able to turn the app toward this device's own services, so a redirect
     * may only reach the device if the add-on was on it to begin with.
     */
    fun redirectAllowed(first: HttpUrl, next: HttpUrl): Boolean = !localHost(next.host) || localHost(first.host)
    fun normalize(raw: String): String {
        val input = url(raw.trim())
        val segments = input.encodedPath.trimEnd('/').split('/').toMutableList()
        if (segments.lastOrNull()?.endsWith(".json", true) == true) segments.removeAt(segments.lastIndex)
        return input.newBuilder().encodedPath(segments.joinToString("/").ifBlank { "/" }.trimEnd('/') + "/").build().toString()
    }
    fun endpoint(base: String, path: List<String>, params: Map<String, String> = emptyMap()): String =
        url(base).newBuilder().apply { path.forEach(::addPathSegment); params.forEach { (key, value) -> setQueryParameter(key, value) } }.build().toString()
    fun manifest(text: String): AddonManifest {
        val root = JSONObject(text)
        val id = root.text("id").trim().take(200)
        require(id.isNotBlank()) { "This URL did not return an add-on manifest." }
        val protocolVersion = root.optInt("protocolVersion", 1).coerceIn(1, 10)
        val capabilities = linkedSetOf<String>()
        root.optJSONArray("capabilities")?.let { array ->
            for (i in 0 until minOf(array.length(), 32)) {
                val cap = array.optString(i).trim().lowercase(Locale.ROOT)
                if (cap.isNotBlank()) capabilities += cap
            }
        }
        if (capabilities.isEmpty()) capabilities += AddonCapability.AUDIO_SOURCE
        val resources = root.optJSONArray("resources")
        if (protocolVersion < 2) {
            require(resources == null || resources.length() == 0 || (0 until resources.length()).any { resources.optString(it).equals("search", true) }) { "This add-on does not support searching music." }
        }
        val defaults = linkedMapOf<String, String>(); val qualities = mutableListOf<String>()
        root.optJSONArray("settings")?.let { array -> for (i in 0 until minOf(array.length(), 32)) {
            val setting = array.optJSONObject(i) ?: continue
            val key = setting.text("key").take(80).takeIf(String::isNotBlank) ?: continue
            val value = setting.opt("default")
            if (value is String || value is Number || value is Boolean) defaults[key] = value.toString().take(500)
            if (key == "quality") setting.optJSONArray("options")?.let { options -> for (j in 0 until minOf(options.length(), 32)) {
                options.optJSONObject(j)?.opt("value")?.takeIf { it is String || it is Number }?.toString()?.let(qualities::add)
            } }
        } }
        val iconUrl = root.text("iconUrl").trim().take(1024).takeIf(String::isNotBlank)
        val authObj = root.optJSONObject("auth")
        val authDescriptor = authObj?.let { a ->
            val domains = mutableListOf<String>()
            a.optJSONArray("cookieDomains")?.let { arr ->
                for (i in 0 until minOf(arr.length(), 8)) {
                    arr.optString(i).trim().takeIf(String::isNotBlank)?.let(domains::add)
                }
            }
            val loginUrl = a.text("loginUrl").trim().takeIf(String::isNotBlank)
            val oauthStartUrl = a.text("oauthStartUrl").trim().takeIf(String::isNotBlank)
            val cookieName = a.text("cookieName").trim().takeIf(String::isNotBlank)
            val refreshCookieName = a.text("refreshCookieName").trim().takeIf(String::isNotBlank)
            val refreshable = flag(a.opt("refreshable")) ?: false
            val type = a.text("type").trim().ifBlank { "browser" }
            val label = a.text("label").trim().takeIf(String::isNotBlank)
            val instructions = a.text("instructions").trim().take(2000).takeIf(String::isNotBlank)
            if (loginUrl != null || oauthStartUrl != null || cookieName != null || instructions != null) {
                AddonAuthDescriptor(
                    type = type,
                    loginUrl = loginUrl,
                    oauthStartUrl = oauthStartUrl,
                    cookieDomains = domains,
                    cookieName = cookieName,
                    refreshCookieName = refreshCookieName,
                    refreshable = refreshable,
                    label = label,
                    instructions = instructions,
                )
            } else null
        }
        return AddonManifest(
            id = id,
            name = root.text("name").ifBlank { id }.take(120),
            version = root.text("version").take(40),
            downloads = flag(root.opt("allowDownloads")) ?: true,
            outputRequired = flag(root.opt("checkValidLossless")) ?: false,
            defaults = defaults,
            qualities = qualities,
            protocolVersion = protocolVersion,
            capabilities = capabilities,
            upgradeable = flag(root.opt("upgradeable")) ?: false,
            login = flag(root.opt("login")) ?: false,
            loginRequired = flag(root.opt("loginRequired")) ?: false,
            description = root.text("description").take(500),
            iconUrl = iconUrl,
            auth = authDescriptor,
        )
    }

    /** Resolves an absolute or relative manifest `iconUrl` against the add-on's base URL. */
    fun resolveIconUrl(base: String, rawIconUrl: String?): String? {
        val raw = rawIconUrl?.trim()?.takeIf(String::isNotBlank) ?: return null
        return runCatching {
            val baseUrl = url(base)
            val resolved = baseUrl.resolve(raw) ?: return null
            url(resolved.toString()).toString()
        }.getOrNull()
    }

    private fun parseTrack(t: JSONObject): AddonTrack? {
        val id = t.text("id"); val title = t.text("title")
        if (id.isBlank() || id.length > 1000 || title.isBlank()) return null
        return AddonTrack(
            id = id,
            title = title.take(500),
            artist = t.text("artist").take(500),
            album = t.text("album").takeIf(String::isNotBlank),
            durationMs = (t.optDouble("duration", 0.0).takeIf { it.isFinite() && it in 0.0..86400.0 }?.times(1000)?.toLong() ?: 0),
            artwork = t.text("artworkURL").ifBlank { t.text("albumArtworkURL") }.takeIf(String::isNotBlank),
            streamUrl = t.text("streamURL").takeIf(String::isNotBlank),
            format = t.text("format"),
            artistId = t.text("artistId").takeIf(String::isNotBlank),
            albumId = t.text("albumId").takeIf(String::isNotBlank),
            permalinkUrl = t.text("permalinkUrl").takeIf(String::isNotBlank),
            isrc = t.text("isrc").takeIf(String::isNotBlank)?.take(32),
            explicit = flag(t.opt("explicit")) ?: false,
            playable = flag(t.opt("playable")) ?: true,
        )
    }

    fun matchTrack(text: String): AddonTrack? {
        val root = JSONObject(text)
        val trackObj = root.optJSONObject("track") ?: return null
        return parseTrack(trackObj)
    }

    fun search(text: String): List<AddonTrack> {
        val tracks = JSONObject(text).optJSONArray("tracks") ?: error("The add-on returned an invalid search response.")
        return (0 until minOf(tracks.length(), 100)).mapNotNull { i ->
            tracks.optJSONObject(i)?.let(::parseTrack)
        }
    }

    fun searchV2(text: String): AddonSearchResult {
        val root = JSONObject(text)
        val tracks = root.optJSONArray("tracks")?.let { arr ->
            (0 until minOf(arr.length(), 100)).mapNotNull { arr.optJSONObject(it)?.let(::parseTrack) }
        }.orEmpty()
        val artists = root.optJSONArray("artists")?.let { arr ->
            (0 until minOf(arr.length(), 50)).mapNotNull { i ->
                val a = arr.optJSONObject(i) ?: return@mapNotNull null
                val id = a.text("id"); val name = a.text("name")
                if (id.isBlank() || name.isBlank()) return@mapNotNull null
                AddonArtist(
                    id = id,
                    name = name.take(300),
                    artwork = a.text("artworkURL").takeIf(String::isNotBlank),
                    description = a.text("description").takeIf(String::isNotBlank)?.take(1000),
                    followers = a.optLong("followers", -1L).takeIf { it >= 0L },
                    trackCount = a.optInt("trackCount", -1).takeIf { it >= 0 },
                )
            }
        }.orEmpty()
        val albums = root.optJSONArray("albums")?.let { arr ->
            (0 until minOf(arr.length(), 50)).mapNotNull { i ->
                val al = arr.optJSONObject(i) ?: return@mapNotNull null
                val id = al.text("id"); val title = al.text("title")
                if (id.isBlank() || title.isBlank()) return@mapNotNull null
                AddonAlbum(
                    id = id,
                    title = title.take(300),
                    artist = al.text("artist").take(300),
                    artistId = al.text("artistId").takeIf(String::isNotBlank),
                    artwork = al.text("artworkURL").takeIf(String::isNotBlank),
                    trackCount = al.optInt("trackCount", -1).takeIf { it >= 0 },
                    year = al.optInt("year", -1).takeIf { it in 1900..2100 },
                )
            }
        }.orEmpty()
        val nextCursor = root.text("nextCursor").takeIf(String::isNotBlank)
        return AddonSearchResult(tracks = tracks, artists = artists, albums = albums, nextCursor = nextCursor)
    }

    fun track(text: String): AddonTrack {
        val root = JSONObject(text)
        val obj = root.optJSONObject("track") ?: root
        return parseTrack(obj) ?: error("The add-on returned an invalid track response.")
    }

    fun related(text: String): List<AddonTrack> = search(text)

    fun homeShelves(text: String): List<AddonHomeShelfDescriptor> {
        val arr = JSONObject(text).optJSONArray("shelves") ?: return emptyList()
        return (0 until minOf(arr.length(), 40)).mapNotNull { i ->
            val obj = arr.optJSONObject(i) ?: return@mapNotNull null
            val id = obj.text("id").trim()
            val title = obj.text("title").trim()
            if (id.isBlank() || title.isBlank()) return@mapNotNull null
            AddonHomeShelfDescriptor(
                id = id.take(120),
                title = title.take(160),
                personalized = flag(obj.opt("personalized")) ?: false,
            )
        }
    }

    fun homeShelfTracks(text: String): List<AddonTrack> = search(text)

    private fun parsePlaylist(p: JSONObject): AddonPlaylist? {
        val id = p.text("id").trim()
        val title = p.text("title").trim()
        if (id.isBlank() || id.length > 1000 || title.isBlank()) return null
        return AddonPlaylist(
            id = id,
            title = title.take(300),
            author = p.text("author").takeIf(String::isNotBlank)?.take(200),
            authorId = p.text("authorId").takeIf(String::isNotBlank),
            description = p.text("description").takeIf(String::isNotBlank)?.take(1000),
            artwork = p.text("artworkURL").takeIf(String::isNotBlank),
            trackCount = p.optInt("trackCount", -1).takeIf { it >= 0 },
            permalinkUrl = p.text("permalinkUrl").takeIf(String::isNotBlank),
            isSystem = flag(p.opt("isSystem")) ?: false,
        )
    }

    fun homeShelf(text: String): AddonHomeShelfData {
        val root = JSONObject(text)
        val title = root.optJSONObject("shelf")?.text("title")?.takeIf(String::isNotBlank)
        val tracks = root.optJSONArray("tracks")?.let { arr ->
            (0 until minOf(arr.length(), 60)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parseTrack) }
        }.orEmpty()
        val playlists = root.optJSONArray("playlists")?.let { arr ->
            (0 until minOf(arr.length(), 40)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parsePlaylist) }
        }.orEmpty()
        return AddonHomeShelfData(title = title, tracks = tracks, playlists = playlists)
    }

    fun authMe(text: String): AddonAuthMe {
        val root = JSONObject(text)
        val exp = root.optLong("expiresAt", -1L).takeIf { it > 0L }
        return AddonAuthMe(
            authenticated = flag(root.opt("authenticated")) ?: false,
            userId = root.text("userId").takeIf(String::isNotBlank),
            accountName = root.text("accountName").takeIf(String::isNotBlank)?.take(160),
            avatarUrl = root.text("avatarUrl").takeIf(String::isNotBlank),
            hasGoPlus = flag(root.opt("hasGoPlus")) ?: false,
            expiresAt = exp,
        )
    }

    fun authRefresh(text: String, fallbackRefreshToken: String): AddonAuthRefreshResult {
        val root = JSONObject(text)
        val token = root.text("token").trim()
        require(token.isNotBlank()) { "Add-on refresh did not return a new token." }
        val refreshToken = root.text("refreshToken").trim().ifBlank { fallbackRefreshToken }
        val exp = root.optLong("expiresAt", -1L).takeIf { it > 0L }
        return AddonAuthRefreshResult(token = token, refreshToken = refreshToken, expiresAt = exp)
    }

    fun playlist(text: String): AddonPlaylistDetail {
        val root = JSONObject(text)
        val plObj = root.optJSONObject("playlist") ?: error("Missing playlist object")
        val pl = parsePlaylist(plObj) ?: error("Invalid playlist object")
        val tracks = root.optJSONArray("tracks")?.let { arr ->
            (0 until minOf(arr.length(), 200)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parseTrack) }
        }.orEmpty()
        return AddonPlaylistDetail(playlist = pl, tracks = tracks)
    }

    fun artist(text: String): AddonArtistDetail {
        val root = JSONObject(text)
        val aObj = root.optJSONObject("artist") ?: error("Missing artist object")
        val id = aObj.text("id").trim()
        val name = aObj.text("name").trim()
        if (id.isBlank() || name.isBlank()) error("Invalid artist object")
        val artist = AddonArtist(
            id = id,
            name = name.take(300),
            artwork = aObj.text("artworkURL").takeIf(String::isNotBlank),
            description = aObj.text("description").takeIf(String::isNotBlank)?.take(1000),
            followers = aObj.optLong("followers", -1L).takeIf { it >= 0L },
            trackCount = aObj.optInt("trackCount", -1).takeIf { it >= 0 },
        )
        val topTracks = root.optJSONArray("topTracks")?.let { arr ->
            (0 until minOf(arr.length(), 50)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parseTrack) }
        }.orEmpty()
        val albums = root.optJSONArray("albums")?.let { arr ->
            (0 until minOf(arr.length(), 40)).mapNotNull { i ->
                val al = arr.optJSONObject(i) ?: return@mapNotNull null
                val alId = al.text("id"); val alTitle = al.text("title")
                if (alId.isBlank() || alTitle.isBlank()) return@mapNotNull null
                AddonAlbum(
                    id = alId,
                    title = alTitle.take(300),
                    artist = al.text("artist").take(300),
                    artistId = al.text("artistId").takeIf(String::isNotBlank),
                    artwork = al.text("artworkURL").takeIf(String::isNotBlank),
                    trackCount = al.optInt("trackCount", -1).takeIf { it >= 0 },
                    year = al.optInt("year", -1).takeIf { it in 1900..2100 },
                )
            }
        }.orEmpty()
        val playlists = root.optJSONArray("playlists")?.let { arr ->
            (0 until minOf(arr.length(), 40)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parsePlaylist) }
        }.orEmpty()
        val spotlightObj = root.optJSONObject("spotlight")
        val spotlightTracks = spotlightObj?.optJSONArray("tracks")?.let { arr ->
            (0 until minOf(arr.length(), 20)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parseTrack) }
        }.orEmpty()
        val spotlightPlaylists = spotlightObj?.optJSONArray("playlists")?.let { arr ->
            (0 until minOf(arr.length(), 20)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parsePlaylist) }
        }.orEmpty()
        return AddonArtistDetail(
            artist = artist,
            spotlightTracks = spotlightTracks,
            spotlightPlaylists = spotlightPlaylists,
            topTracks = topTracks,
            albums = albums,
            playlists = playlists,
        )
    }

    fun album(text: String): AddonAlbumDetail {
        val root = JSONObject(text)
        val al = root.optJSONObject("album") ?: error("Missing album object")
        val id = al.text("id").trim()
        val title = al.text("title").trim()
        if (id.isBlank() || title.isBlank()) error("Invalid album object")
        val album = AddonAlbum(
            id = id,
            title = title.take(300),
            artist = al.text("artist").take(300),
            artistId = al.text("artistId").takeIf(String::isNotBlank),
            artwork = al.text("artworkURL").takeIf(String::isNotBlank),
            trackCount = al.optInt("trackCount", -1).takeIf { it >= 0 },
            year = al.optInt("year", -1).takeIf { it in 1900..2100 },
        )
        val tracks = root.optJSONArray("tracks")?.let { arr ->
            (0 until minOf(arr.length(), 150)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parseTrack) }
        }.orEmpty()
        return AddonAlbumDetail(album = album, tracks = tracks)
    }

    fun video(text: String): AddonVideoStream {
        val root = JSONObject(text)
        if (root.text("error").isNotBlank()) throw AddonStreamException(AddonStreamError.NO_STREAM)
        val rawVideoUrl = root.text("videoUrl").ifBlank { root.text("url") }
        val videoUrl = try { url(rawVideoUrl).toString() }
            catch (_: IllegalArgumentException) { throw AddonStreamException(AddonStreamError.INVALID_URL) }
        val rawAudioUrl = root.text("audioUrl").takeIf(String::isNotBlank)
        val audioUrl = rawAudioUrl?.let { runCatching { url(it).toString() }.getOrNull() }
        return AddonVideoStream(
            videoId = root.text("videoId").ifBlank { root.text("id") },
            url = videoUrl,
            width = root.optInt("width", 0).coerceAtLeast(0),
            height = root.optInt("height", 0).coerceAtLeast(0),
            mimeType = root.text("videoMimeType").ifBlank { root.text("mimeType") }.ifBlank { "video/mp4" },
            audioUrl = audioUrl,
            audioMimeType = root.text("audioMimeType").takeIf(String::isNotBlank),
        )
    }

    fun libraryPlaylists(text: String): List<AddonPlaylist> {
        val arr = JSONObject(text).optJSONArray("playlists") ?: return emptyList()
        return (0 until minOf(arr.length(), 60)).mapNotNull { i -> arr.optJSONObject(i)?.let(::parsePlaylist) }
    }
    fun stream(text: String): AddonStream {
        val r = JSONObject(text)
        if (r.text("error").isNotBlank()) throw AddonStreamException(AddonStreamError.NO_STREAM)
        val encrypted = r.opt("encrypted")
        if (encrypted != null && encrypted != JSONObject.NULL && encrypted.toString().lowercase(Locale.ROOT) !in setOf("false", "none", "", "0"))
            throw AddonStreamException(AddonStreamError.ENCRYPTED)
        val address = try { url(r.text("url")).toString() }
            catch (_: IllegalArgumentException) { throw AddonStreamException(AddonStreamError.INVALID_URL) }
        val description = listOf("format", "quality", "streamQuality", "audioQuality").joinToString(" ") { r.text(it) }.lowercase()
        val codec = codecHint(r, address)
        if (codec !in AUDIO_CODECS) throw AddonStreamException(AddonStreamError.UNSUPPORTED_CODEC)
        val kind = r.text("transport").ifBlank { r.text("manifest") }.ifBlank { r.text("mediaType") }.ifBlank { r.text("format") }.lowercase()
        val transport = when {
            kind in setOf("hls", "m3u8", "application/x-mpegurl", "application/vnd.apple.mpegurl") || url(address).encodedPath.endsWith(".m3u8", true) -> "hls"
            kind in setOf("dash", "mpd", "application/dash+xml") || url(address).encodedPath.endsWith(".mpd", true) -> "dash"
            else -> null
        }
        fun number(key: String) = r.optDouble(key, 0.0).takeIf { it.isFinite() && it > 0 }
        val rate = number("sampleRate") ?: Regex("([\\d.]+)\\s*khz").find(description)?.groupValues?.get(1)?.toDoubleOrNull()
        val bits = number("bitDepth")?.toInt() ?: Regex("(\\d{1,2})\\s*-?\\s*bit").find(description)?.groupValues?.get(1)?.toIntOrNull()
        val bitrate = number("bitrate")
        return AddonStream(address, codec, transport, bits?.takeIf { it in 8..32 }, rate?.let { if (it < 1000) (it * 1000).toInt() else it.toInt() }?.takeIf { it in 8000..768000 }, bitrate?.let { if (it > 3000) (it / 1000).toInt() else it.toInt() })
    }

    private val AUDIO_CODECS = setOf("flac", "alac", "wav", "pcm", "aac", "mp3", "opus")
    private fun normalizedCodec(value: String): String = value.trim().lowercase(Locale.ROOT)
        .substringBefore(';').trim().removePrefix("audio/").removePrefix("x-")
        .let { if (it == "mpeg") "mp3" else it }

    /** A quality label is only a hint; AddonResolver still measures the FLAC header and duration. */
    private fun codecHint(r: JSONObject, address: String): String {
        // Explicit codec/format metadata beats a marketing label, including an unsupported codec.
        normalizedCodec(r.text("codec").ifBlank { r.text("fileCodec") }).takeIf(String::isNotBlank)?.let { return it }
        for (key in listOf("container", "format", "mimeType")) {
            normalizedCodec(r.text(key)).takeIf { it in AUDIO_CODECS }?.let { return it }
        }
        // Use a concrete file extension before a vague lossless claim; never treat an MP3 as FLAC.
        url(address).pathSegments.last().substringAfterLast('.', "").lowercase(Locale.ROOT)
            .takeIf { it in AUDIO_CODECS }?.let { return it }
        for (key in listOf("quality", "streamQuality", "audioQuality", "format")) {
            val label = r.text(key).trim().lowercase(Locale.ROOT).replace('_', ' ').replace('-', ' ')
            if (Regex("^(?:hi res\\s+)?(?:flac|lossless)\\b").containsMatchIn(label)) return "flac"
            if (Regex("^alac\\b").containsMatchIn(label)) return "alac"
        }
        return ""
    }
    fun flag(value: Any?): Boolean? = when (value?.toString()?.lowercase()) { "true", "1" -> true; "false", "0" -> false; else -> null }
}

/** Same tier negotiation as BitChord: exact option first, then a semantic match. */
fun matchTier(tier: String, options: List<String>): String {
    options.firstOrNull { it.equals(tier, true) }?.let { return it }
    if (tier == "HI_RES_LOSSLESS") {
        return options.firstOrNull { option -> listOf("hi_res", "hi-res", "hires", "master", "max", "best").any { it in option.lowercase() } }
            ?: matchTier("LOSSLESS", options)
    }
    val words = when (tier.uppercase()) { "LOSSLESS" -> listOf("lossless", "flac", "hi_res", "hi-res", "hires", "master"); "LOW" -> listOf("low", "128", "96", "64"); else -> listOf("high", "320", "256") }
    return options.firstOrNull { option -> words.any { it in option.lowercase() } } ?: options.firstOrNull() ?: tier
}
