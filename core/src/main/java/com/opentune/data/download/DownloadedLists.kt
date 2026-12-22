package com.opentune.data.download

import android.content.Context
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json

/**
 * Albums and playlists downloaded as a whole, so the library can show them
 * as lists of their downloaded songs. The audio itself is in [Downloads];
 * this keeps only which songs belong together, in their order.
 */
object DownloadedLists {
    @Serializable
    data class Saved(
        val id: String,
        val title: String,
        val subtitle: String = "",
        val thumbnailUrl: String? = null,
        val songIds: List<String>,
        val savedAt: Long = System.currentTimeMillis(),
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val serializer = ListSerializer(Saved.serializer())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var file: com.opentune.data.SavedFile? = null
    private val _lists = MutableStateFlow<List<Saved>>(emptyList())
    /** Newest first. */
    val lists: StateFlow<List<Saved>> = _lists.asStateFlow()

    fun init(context: Context) {
        val f = com.opentune.data.SavedFile(File(File(context.filesDir, "downloads").apply { mkdirs() }, "lists.json"), "DownloadedLists")
        file = f
        _lists.value = f.read(emptyList()) { json.decodeFromString(serializer, it) }
    }

    /** Keeps [id] as a downloaded list of [songIds]; downloading it again updates it and moves it to the top. */
    fun save(id: String, title: String, subtitle: String, thumbnailUrl: String?, songIds: List<String>) {
        val entry = Saved(id, title, subtitle, thumbnailUrl, songIds.distinct())
        publish(listOf(entry) + _lists.value.filterNot { it.id == id })
    }

    fun remove(id: String) = publish(_lists.value.filterNot { it.id == id })

    fun get(id: String): Saved? = _lists.value.firstOrNull { it.id == id }

    /**
     * Checks a freshly loaded playlist/album: if it is marked as a downloaded list,
     * enqueues any newly added songs automatically and updates the stored track list.
     */
    fun syncLoaded(
        context: Context,
        id: String,
        title: String,
        subtitle: String,
        thumbnailUrl: String?,
        songs: List<com.opentune.data.model.Song>,
    ) {
        val existing = get(id) ?: return
        val newSongs = songs.filter {
            com.opentune.data.isDownloadableTrackId(it.videoId) && Downloads.entryNow(it.videoId) == null
        }
        newSongs.forEach { Downloads.enqueue(context, it) }
        val updatedIds = songs.map { it.videoId }.distinct()
        if (updatedIds != existing.songIds || thumbnailUrl != existing.thumbnailUrl || title != existing.title) {
            save(id, title, subtitle, thumbnailUrl ?: existing.thumbnailUrl, updatedIds)
        }
    }

    /**
     * Background startup sync: checks all downloaded playlists (YouTube, SoundCloud, etc.)
     * for newly added songs — including songs added externally on SoundCloud or OpenTune Web —
     * and enqueues them for offline download automatically.
     */
    fun syncNewSongs(context: Context) {
        val app = context.applicationContext
        scope.launch {
            // Wait briefly so Cloud Vault & AddonStore finish hydrating tokens on startup.
            delay(6_000)
            if (!com.opentune.data.settings.AppSettings.isOnline()) return@launch
            val snapshot = _lists.value
            for (saved in snapshot) {
                if (!com.opentune.data.settings.AppSettings.isOnline()) break
                runCatching {
                    val col = com.opentune.data.MusicRepository.collection(saved.id)
                    syncLoaded(app, saved.id, col.title, col.subtitle, col.thumbnailUrl, col.songs)
                }
            }
        }
    }

    private fun publish(lists: List<Saved>) {
        _lists.value = lists
        // Whole or not at all: it was written straight over, and a save cut short lost every list.
        file?.let { f -> runCatching { f.write(json.encodeToString(serializer, lists)) } }
    }
}
