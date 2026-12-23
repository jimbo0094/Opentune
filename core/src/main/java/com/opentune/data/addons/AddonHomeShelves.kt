package com.opentune.data.addons

import android.content.Context
import android.content.SharedPreferences
import com.opentune.data.model.Song
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

data class AddonHomeShelfOption(
    val key: String,
    val addon: AudioAddon,
    val shelfId: String,
    val title: String,
    val personalized: Boolean,
    val enabled: Boolean,
)

data class AddonHomeShelfContent(
    val key: String,
    val addonId: String,
    val addonName: String,
    val title: String,
    val iconUrl: String? = null,
    val songs: List<Song> = emptyList(),
    val playlists: List<AddonPlaylist> = emptyList(),
)

data class AddonHomeShelfPrefs(
    val disabled: Set<String> = emptySet(),
    val order: List<String> = emptyList(),
)

/**
 * Manages selectable and reorderable Home shelves provided by Protocol v2 `home` add-ons.
 * All shelves are enabled by default; users can disable individual shelves or change their order.
 */
object AddonHomeShelves {
    private const val TIMEOUT_MS = 10_000L
    private const val MAX_CACHED_SHELVES = 24
    private const val PREFS_KEY = "prefs"
    private const val CACHE_KEY = "cached_shelves"
    private var prefsStore: SharedPreferences? = null
    private val _prefs = MutableStateFlow(AddonHomeShelfPrefs())
    val prefs = _prefs.asStateFlow()
    private var allCachedShelves: List<AddonHomeShelfContent> = emptyList()
    private val _cachedShelves = MutableStateFlow<List<AddonHomeShelfContent>>(emptyList())
    val cachedShelves = _cachedShelves.asStateFlow()

    fun init(context: Context) {
        prefsStore = context.getSharedPreferences("addon_home_shelves", Context.MODE_PRIVATE)
        val raw = prefsStore?.getString(PREFS_KEY, null)
        _prefs.value = if (raw != null) {
            runCatching {
                val root = JSONObject(raw)
                val disabled = linkedSetOf<String>()
                root.optJSONArray("disabled")?.let { arr ->
                    for (i in 0 until arr.length()) arr.optString(i).takeIf(String::isNotBlank)?.let(disabled::add)
                }
                val order = mutableListOf<String>()
                root.optJSONArray("order")?.let { arr ->
                    for (i in 0 until arr.length()) arr.optString(i).takeIf(String::isNotBlank)?.let(order::add)
                }
                AddonHomeShelfPrefs(disabled = disabled, order = order)
            }.getOrDefault(AddonHomeShelfPrefs())
        } else {
            AddonHomeShelfPrefs()
        }
        val rawCache = prefsStore?.getString(CACHE_KEY, null)
        val loaded = if (rawCache != null) {
            runCatching { decodeShelves(rawCache) }.getOrDefault(emptyList())
        } else {
            emptyList()
        }
        loaded.forEach { shelf -> shelf.songs.forEach(AddonCatalog::rememberTrackMeta) }
        synchronized(this) {
            allCachedShelves = loaded
            _cachedShelves.value = applyPrefs(loaded, _prefs.value)
        }
    }

    @Synchronized fun setEnabled(key: String, enabled: Boolean) {
        val cur = _prefs.value
        val nextDisabled = if (enabled) cur.disabled - key else cur.disabled + key
        save(cur.copy(disabled = nextDisabled), notify = true)
    }

    @Synchronized fun hydrateFromVault(disabled: List<String>?, order: List<String>?) {
        val cur = _prefs.value
        val next = AddonHomeShelfPrefs(
            disabled = disabled?.toSet() ?: cur.disabled,
            order = order ?: cur.order,
        )
        if (next != cur) save(next, notify = false)
    }

    @Synchronized fun move(key: String, offset: Int, availableKeys: List<String>) {
        val cur = _prefs.value
        val base = orderedKeys(availableKeys, cur.order).toMutableList()
        val idx = base.indexOf(key)
        if (idx < 0) return
        val target = (idx + offset).coerceIn(0, base.lastIndex)
        if (target == idx) return
        base.add(target, base.removeAt(idx))
        save(cur.copy(order = base))
    }

    private fun save(next: AddonHomeShelfPrefs, notify: Boolean = true) {
        val json = JSONObject()
            .put("disabled", JSONArray(next.disabled.toList()))
            .put("order", JSONArray(next.order))
            .toString()
        prefsStore?.edit()?.putString(PREFS_KEY, json)?.apply()
        _prefs.value = next
        _cachedShelves.value = applyPrefs(allCachedShelves, next)
        if (notify) AddonStore.onChanged()
    }

    private fun applyPrefs(
        raw: List<AddonHomeShelfContent>,
        prefs: AddonHomeShelfPrefs,
        allowedAddonIds: Set<String>? = null,
    ): List<AddonHomeShelfContent> {
        if (raw.isEmpty()) return emptyList()
        val filtered = raw.filter { shelf ->
            shelf.key !in prefs.disabled && (allowedAddonIds == null || shelf.addonId in allowedAddonIds)
        }
        if (filtered.isEmpty()) return emptyList()
        val byKey = filtered.associateBy { it.key }
        return orderedKeys(filtered.map { it.key }, prefs.order).mapNotNull { byKey[it] }
    }

    fun orderedKeys(availableKeys: List<String>, preferredOrder: List<String>): List<String> {
        val availableSet = availableKeys.toSet()
        val kept = preferredOrder.filter { it in availableSet }
        val keptSet = kept.toSet()
        val remaining = availableKeys.filterNot { it in keptSet }
        return kept + remaining
    }

    fun homeAddons(): List<AudioAddon> = AddonStore.withCapability(AddonCapability.HOME)

    /** Discovers all available Home shelves from enabled `home` add-ons, arranged in the user's order. */
    suspend fun fetchAvailable(): List<AddonHomeShelfOption> = coroutineScope {
        val addons = homeAddons()
        if (addons.isEmpty()) return@coroutineScope emptyList()
        val raw = addons.map { addon ->
            async {
                val descriptors = withTimeoutOrNull(TIMEOUT_MS) {
                    runCatching { AddonClient.forBase(addon.base).homeShelves() }.getOrDefault(emptyList())
                }.orEmpty()
                descriptors.map { d ->
                    val key = "${addon.manifest.id}:${d.id}"
                    AddonHomeShelfOption(
                        key = key,
                        addon = addon,
                        shelfId = d.id,
                        title = d.title,
                        personalized = d.personalized,
                        enabled = true,
                    )
                }
            }
        }.awaitAll().flatten()

        val currentPrefs = _prefs.value
        val byKey = raw.associateBy { it.key }
        orderedKeys(raw.map { it.key }, currentPrefs.order).mapNotNull { k ->
            byKey[k]?.copy(enabled = k !in currentPrefs.disabled)
        }
    }

    /**
     * Fetches fresh content for all enabled add-on Home shelves in the background,
     * preserving previously cached shelves whenever an add-on or shelf temporarily fails.
     * Updates [cachedShelves] and persists the snapshot to disk.
     */
    suspend fun refreshEnabledShelves(limit: Int = 16): List<AddonHomeShelfContent> = coroutineScope {
        val addons = homeAddons()
        val activeAddonIds = addons.map { it.manifest.id }.toSet()
        if (addons.isEmpty()) {
            synchronized(this@AddonHomeShelves) {
                allCachedShelves = emptyList()
                _cachedShelves.value = emptyList()
                prefsStore?.edit()?.remove(CACHE_KEY)?.apply()
            }
            return@coroutineScope emptyList()
        }

        val prevByKey = synchronized(this@AddonHomeShelves) { allCachedShelves.associateBy { it.key } }
        val prevByAddon = prevByKey.values.groupBy { it.addonId }

        val discovered = addons.map { addon ->
            async {
                val descriptors = withTimeoutOrNull(TIMEOUT_MS) {
                    runCatching { AddonClient.forBase(addon.base).homeShelves() }.getOrNull()
                }
                addon to descriptors
            }
        }.awaitAll()

        val currentPrefs = _prefs.value
        val refreshedByKey = linkedMapOf<String, AddonHomeShelfContent>()
        val pendingFetches = mutableListOf<AddonHomeShelfOption>()

        for ((addon, descriptors) in discovered) {
            if (descriptors == null) {
                // Transient failure for this add-on: keep its previously cached shelves.
                prevByAddon[addon.manifest.id].orEmpty().forEach { refreshedByKey[it.key] = it }
                continue
            }
            for (d in descriptors) {
                val key = "${addon.manifest.id}:${d.id}"
                if (key in currentPrefs.disabled) {
                    // Keep disabled shelf cached if we already had it so toggling it back on is instant.
                    prevByKey[key]?.let { refreshedByKey[key] = it }
                    continue
                }
                pendingFetches += AddonHomeShelfOption(
                    key = key,
                    addon = addon,
                    shelfId = d.id,
                    title = d.title,
                    personalized = d.personalized,
                    enabled = true,
                )
            }
        }

        val fetched = pendingFetches.map { option ->
            async {
                val data = withTimeoutOrNull(TIMEOUT_MS) {
                    runCatching { AddonClient.forBase(option.addon.base).homeShelf(option.shelfId, limit) }
                        .getOrNull()
                }
                if (data == null) {
                    // Preserve cached shelf on transient timeout/error.
                    option.key to prevByKey[option.key]
                } else {
                    val songs = data.tracks.filter { it.playable }.map { AddonCatalog.toSong(option.addon, it) }
                    val playlists = data.playlists
                    val content = if (songs.isEmpty() && playlists.isEmpty()) null else AddonHomeShelfContent(
                        key = option.key,
                        addonId = option.addon.manifest.id,
                        addonName = option.addon.manifest.name,
                        title = data.title ?: option.title,
                        iconUrl = AddonProtocol.resolveIconUrl(option.addon.base, option.addon.manifest.iconUrl),
                        songs = songs,
                        playlists = playlists,
                    )
                    option.key to content
                }
            }
        }.awaitAll()

        for ((key, content) in fetched) {
            if (content != null) refreshedByKey[key] = content
        }

        val nextAll = refreshedByKey.values.toList().take(MAX_CACHED_SHELVES)
        val visible = synchronized(this@AddonHomeShelves) {
            allCachedShelves = nextAll
            val ordered = applyPrefs(nextAll, _prefs.value, allowedAddonIds = activeAddonIds)
            _cachedShelves.value = ordered
            prefsStore?.edit()?.putString(CACHE_KEY, encodeShelves(nextAll))?.apply()
            ordered
        }
        visible
    }

    /** Fetches tracks & playlists for all enabled add-on Home shelves in the user's chosen order. */
    suspend fun fetchEnabledShelves(limit: Int = 16): List<AddonHomeShelfContent> = refreshEnabledShelves(limit)

    internal fun encodeShelves(shelves: List<AddonHomeShelfContent>): String {
        val arr = JSONArray()
        for (shelf in shelves) {
            val songsArr = JSONArray()
            for (s in shelf.songs) {
                songsArr.put(
                    JSONObject()
                        .put("videoId", s.videoId)
                        .put("title", s.title)
                        .put("artist", s.artist)
                        .apply {
                            s.thumbnailUrl?.let { put("thumbnailUrl", it) }
                            s.durationText?.let { put("durationText", it) }
                            s.artistId?.let { put("artistId", it) }
                            s.albumId?.let { put("albumId", it) }
                            s.albumName?.let { put("albumName", it) }
                            s.isExplicit?.let { put("isExplicit", it) }
                            s.queueSource?.let { put("queueSource", it) }
                        },
                )
            }
            val playlistsArr = JSONArray()
            for (p in shelf.playlists) {
                playlistsArr.put(
                    JSONObject()
                        .put("id", p.id)
                        .put("title", p.title)
                        .apply {
                            p.author?.let { put("author", it) }
                            p.authorId?.let { put("authorId", it) }
                            p.description?.let { put("description", it) }
                            p.artwork?.let { put("artwork", it) }
                            p.trackCount?.let { put("trackCount", it) }
                            p.permalinkUrl?.let { put("permalinkUrl", it) }
                            if (p.isSystem) put("isSystem", true)
                        },
                )
            }
            arr.put(
                JSONObject()
                    .put("key", shelf.key)
                    .put("addonId", shelf.addonId)
                    .put("addonName", shelf.addonName)
                    .put("title", shelf.title)
                    .apply { shelf.iconUrl?.let { put("iconUrl", it) } }
                    .put("songs", songsArr)
                    .put("playlists", playlistsArr),
            )
        }
        return arr.toString()
    }

    internal fun decodeShelves(raw: String): List<AddonHomeShelfContent> {
        val arr = JSONArray(raw)
        val out = mutableListOf<AddonHomeShelfContent>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val key = o.optString("key").takeIf(String::isNotBlank) ?: continue
            val addonId = o.optString("addonId").takeIf(String::isNotBlank) ?: continue
            val songs = mutableListOf<Song>()
            o.optJSONArray("songs")?.let { sa ->
                for (j in 0 until sa.length()) {
                    val s = sa.optJSONObject(j) ?: continue
                    val videoId = s.optString("videoId").takeIf(String::isNotBlank) ?: continue
                    songs += Song(
                        videoId = videoId,
                        title = s.optString("title"),
                        artist = s.optString("artist"),
                        thumbnailUrl = s.optString("thumbnailUrl").takeIf(String::isNotBlank),
                        durationText = s.optString("durationText").takeIf(String::isNotBlank),
                        artistId = s.optString("artistId").takeIf(String::isNotBlank),
                        albumId = s.optString("albumId").takeIf(String::isNotBlank),
                        albumName = s.optString("albumName").takeIf(String::isNotBlank),
                        isExplicit = if (s.has("isExplicit")) s.optBoolean("isExplicit") else null,
                        queueSource = s.optString("queueSource").takeIf(String::isNotBlank),
                    )
                }
            }
            val playlists = mutableListOf<AddonPlaylist>()
            o.optJSONArray("playlists")?.let { pa ->
                for (j in 0 until pa.length()) {
                    val p = pa.optJSONObject(j) ?: continue
                    val id = p.optString("id").takeIf(String::isNotBlank) ?: continue
                    playlists += AddonPlaylist(
                        id = id,
                        title = p.optString("title"),
                        author = p.optString("author").takeIf(String::isNotBlank),
                        authorId = p.optString("authorId").takeIf(String::isNotBlank),
                        description = p.optString("description").takeIf(String::isNotBlank),
                        artwork = p.optString("artwork").takeIf(String::isNotBlank),
                        trackCount = if (p.has("trackCount")) p.optInt("trackCount") else null,
                        permalinkUrl = p.optString("permalinkUrl").takeIf(String::isNotBlank),
                        isSystem = p.optBoolean("isSystem", false),
                    )
                }
            }
            if (songs.isNotEmpty() || playlists.isNotEmpty()) {
                out += AddonHomeShelfContent(
                    key = key,
                    addonId = addonId,
                    addonName = o.optString("addonName", addonId),
                    title = o.optString("title"),
                    iconUrl = o.optString("iconUrl").takeIf(String::isNotBlank),
                    songs = songs,
                    playlists = playlists,
                )
            }
        }
        return out
    }
}
