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
    private var prefsStore: SharedPreferences? = null
    private val _prefs = MutableStateFlow(AddonHomeShelfPrefs())
    val prefs = _prefs.asStateFlow()

    fun init(context: Context) {
        prefsStore = context.getSharedPreferences("addon_home_shelves", Context.MODE_PRIVATE)
        val raw = prefsStore?.getString("prefs", null) ?: return
        _prefs.value = runCatching {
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
        prefsStore?.edit()?.putString("prefs", json)?.apply()
        _prefs.value = next
        if (notify) AddonStore.onChanged()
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

    /** Fetches tracks & playlists for all enabled add-on Home shelves in the user's chosen order. */
    suspend fun fetchEnabledShelves(limit: Int = 16): List<AddonHomeShelfContent> = coroutineScope {
        val enabled = fetchAvailable().filter { it.enabled }
        if (enabled.isEmpty()) return@coroutineScope emptyList()
        enabled.map { option ->
            async {
                val data = withTimeoutOrNull(TIMEOUT_MS) {
                    runCatching { AddonClient.forBase(option.addon.base).homeShelf(option.shelfId, limit) }
                        .getOrNull()
                } ?: return@async null
                val songs = data.tracks.filter { it.playable }.map { AddonCatalog.toSong(option.addon, it) }
                val playlists = data.playlists
                if (songs.isEmpty() && playlists.isEmpty()) null
                else AddonHomeShelfContent(
                    key = option.key,
                    addonId = option.addon.manifest.id,
                    addonName = option.addon.manifest.name,
                    title = data.title ?: option.title,
                    iconUrl = AddonProtocol.resolveIconUrl(option.addon.base, option.addon.manifest.iconUrl),
                    songs = songs,
                    playlists = playlists,
                )
            }
        }.awaitAll().filterNotNull()
    }
}
