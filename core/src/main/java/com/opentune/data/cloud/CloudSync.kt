package com.opentune.data.cloud

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import com.opentune.data.DebugLog as Log
import com.opentune.data.history.History
import com.opentune.data.history.PlayRecord
import com.opentune.data.library.LibraryStore
import com.opentune.data.library.LocalPlaylist
import com.opentune.data.library.SmartPlaylist
import com.opentune.data.library.SongRef
import com.opentune.data.model.Song
import com.opentune.data.settings.AppSettings
import com.opentune.data.settings.LyricsSettings
import com.opentune.data.settings.LyricsSource
import com.opentune.data.settings.LyricsSourceEntry
import com.opentune.data.settings.Recommender
import com.opentune.data.settings.TRANSPORT_FADE_MAX_MS
import com.opentune.data.settings.TRANSPORT_FADE_MIN_MS
import com.opentune.data.settings.TempoMatch
import com.opentune.data.settings.ThemeMode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

data class CloudLastPlayback(
    val songs: List<Song>,
    val index: Int,
    val positionSec: Int,
    val updatedAt: Long,
    val deviceId: String? = null,
)

data class CloudSyncUiState(
    val cursor: Long = 0L,
    val syncing: Boolean = false,
    val lastSyncedAt: Long? = null,
    val error: String? = null,
    val lastPlayback: CloudLastPlayback? = null,
)

/**
 * Bidirectional real-time delta sync between local stores (`LibraryStore`, `History`, `AppSettings`)
 * and NepTune Cloud Server (`/v1/sync` endpoints).
 */
object CloudSync {
    private const val TAG = "CloudSync"
    private const val PREFS_NAME = "neptune_cloud_sync"
    private const val K_CURSOR = "cursor"
    private const val HISTORY_MIN_LISTEN_MS = 12_000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val syncMutex = Mutex()
    private var prefs: SharedPreferences? = null

    @Volatile private var applyingRemote = false
    @Volatile private var initialized = false
    @Volatile private var lastRestoredUpdatedAt = 0L

    /** Invoked on the background dispatcher when a newer `last_playback` arrives from another device. */
    @Volatile var onRestoreLastPlayback: ((CloudLastPlayback) -> Unit)? = null

    private val _state = MutableStateFlow(CloudSyncUiState())
    val state: StateFlow<CloudSyncUiState> = _state.asStateFlow()

    // Snapshots for diffing local mutations into incremental push payloads
    private var lastLikedById: Map<String, SongRef> = emptyMap()
    private var lastPlaylistsById: Map<String, LocalPlaylist> = emptyMap()
    private var lastSmartById: Map<String, SmartPlaylist> = emptyMap()
    private val pushedHistoryKeys = HashSet<String>()

    @OptIn(FlowPreview::class)
    fun init(context: Context) {
        if (initialized) return
        initialized = true
        val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs = p
        val savedCursor = p.getLong(K_CURSOR, 0L).coerceAtLeast(0L)
        _state.value = _state.value.copy(cursor = savedCursor)

        snapshotLocalBaseline()

        // React to auth becoming ready
        scope.launch {
            var wasAuthed = false
            CloudStore.state.collect { cloud ->
                if (cloud.authenticated && !wasAuthed) {
                    wasAuthed = true
                    syncNow(fullSnapshot = _state.value.cursor == 0L)
                } else if (!cloud.authenticated) {
                    wasAuthed = false
                }
            }
        }

        // Observe Liked songs
        scope.launch {
            LibraryStore.liked.drop(1).debounce(800).collect { current ->
                if (applyingRemote || !CloudStore.isAuthenticated) {
                    lastLikedById = current.associateBy { it.videoId }
                    return@collect
                }
                val prev = lastLikedById
                val next = current.associateBy { it.videoId }
                lastLikedById = next

                val now = System.currentTimeMillis()
                val added = next.values.filter { it.videoId !in prev }
                val removedIds = prev.keys.filter { it !in next }
                if (added.isEmpty() && removedIds.isEmpty()) return@collect

                val likedArr = buildJsonArray {
                    for (song in added) {
                        add(buildJsonObject {
                            put("videoId", song.videoId)
                            put("song", CloudClient.json.encodeToJsonElement(SongRef.serializer(), song))
                            put("likedAt", now)
                            put("updatedAt", now)
                            put("deletedAt", JsonNull)
                        })
                    }
                    for (vid in removedIds) {
                        add(buildJsonObject {
                            put("videoId", vid)
                            put("updatedAt", now)
                            put("deletedAt", now)
                        })
                    }
                }
                pushPayload(buildJsonObject { put("liked", likedArr) })
            }
        }

        // Observe Local Playlists
        scope.launch {
            LibraryStore.playlists.drop(1).debounce(1_200).collect { current ->
                if (applyingRemote || !CloudStore.isAuthenticated) {
                    lastPlaylistsById = current.associateBy { it.id }
                    return@collect
                }
                val prev = lastPlaylistsById
                val next = current.associateBy { it.id }
                lastPlaylistsById = next

                val now = System.currentTimeMillis()
                val upserts = next.values.filter { prev[it.id] != it }
                val removedIds = prev.keys.filter { it !in next }
                if (upserts.isEmpty() && removedIds.isEmpty()) return@collect

                val arr = buildJsonArray {
                    for (pl in upserts) {
                        add(buildJsonObject {
                            put("id", pl.id)
                            put("playlist", CloudClient.json.encodeToJsonElement(LocalPlaylist.serializer(), pl))
                            put("updatedAt", now)
                            put("deletedAt", JsonNull)
                        })
                    }
                    for (id in removedIds) {
                        add(buildJsonObject {
                            put("id", id)
                            put("updatedAt", now)
                            put("deletedAt", now)
                        })
                    }
                }
                pushPayload(buildJsonObject { put("playlists", arr) })
            }
        }

        // Observe Smart Playlists
        scope.launch {
            LibraryStore.smartPlaylists.drop(1).debounce(1_200).collect { current ->
                if (applyingRemote || !CloudStore.isAuthenticated) {
                    lastSmartById = current.associateBy { it.id }
                    return@collect
                }
                val prev = lastSmartById
                val next = current.associateBy { it.id }
                lastSmartById = next

                val now = System.currentTimeMillis()
                val upserts = next.values.filter { prev[it.id] != it }
                val removedIds = prev.keys.filter { it !in next }
                if (upserts.isEmpty() && removedIds.isEmpty()) return@collect

                val arr = buildJsonArray {
                    for (sp in upserts) {
                        add(buildJsonObject {
                            put("id", sp.id)
                            put("name", sp.name)
                            put("rules", CloudClient.json.encodeToJsonElement(sp.rules))
                            put("createdAt", sp.createdAt)
                            put("updatedAt", now)
                            put("deletedAt", JsonNull)
                        })
                    }
                    for (id in removedIds) {
                        add(buildJsonObject {
                            put("id", id)
                            put("updatedAt", now)
                            put("deletedAt", now)
                        })
                    }
                }
                pushPayload(buildJsonObject { put("smartPlaylists", arr) })
            }
        }

        // Observe listening History (push once a local listen reaches 12s)
        scope.launch {
            History.records.drop(1).debounce(1_500).collect { records ->
                if (applyingRemote || !CloudStore.isAuthenticated) {
                    records.take(100).forEach { pushedHistoryKeys.add(historyKey(it)) }
                    return@collect
                }
                val toPush = records.take(25).filter { r ->
                    !r.fromAccount && r.listenedMs >= HISTORY_MIN_LISTEN_MS && historyKey(r) !in pushedHistoryKeys
                }
                if (toPush.isEmpty()) return@collect
                toPush.forEach { pushedHistoryKeys.add(historyKey(it)) }
                if (pushedHistoryKeys.size > 2_000) {
                    val keep = records.take(500).mapTo(HashSet()) { historyKey(it) }
                    pushedHistoryKeys.retainAll(keep)
                }
                val arr = buildJsonArray {
                    for (r in toPush) {
                        add(CloudClient.json.encodeToJsonElement(PlayRecord.serializer(), r))
                    }
                }
                pushPayload(buildJsonObject { put("history", arr) })
            }
        }

        // Observe Settings (playback & theme)
        scope.launch {
            AppSettings.playback
                .map {
                    listOf(
                        it.autoplay,
                        it.recommender,
                        it.crossfadeSeconds,
                        it.loudnessNormalization,
                        it.automix,
                        it.automixSeconds,
                        it.tempoMatch,
                        it.automixAlwaysMix,
                        it.gaplessAlbums,
                        it.transportFade,
                        it.transportFadeMs,
                    )
                }
                .distinctUntilChanged()
                .drop(1)
                .debounce(2_000)
                .collect {
                    if (!applyingRemote && CloudStore.isAuthenticated) {
                        pushSettingsNow()
                    }
                }
        }
        scope.launch {
            AppSettings.theme.drop(1).debounce(2_000).collect {
                if (!applyingRemote && CloudStore.isAuthenticated) {
                    pushSettingsNow()
                }
            }
        }
        scope.launch {
            AppSettings.lyrics
                .map { Triple(it.ordered, it.preferWordSynced, it.paxsenixKey) }
                .distinctUntilChanged()
                .drop(1)
                .debounce(1_500)
                .collect {
                    if (!applyingRemote && CloudStore.isAuthenticated) {
                        pushSettingsNow()
                    }
                }
        }
    }

    private fun snapshotLocalBaseline() {
        lastLikedById = LibraryStore.liked.value.associateBy { it.videoId }
        lastPlaylistsById = LibraryStore.playlists.value.associateBy { it.id }
        lastSmartById = LibraryStore.smartPlaylists.value.associateBy { it.id }
        History.records.value.take(500).forEach { pushedHistoryKeys.add(historyKey(it)) }
    }

    private fun historyKey(r: PlayRecord): String = "${r.videoId}:${r.playedAt}"

    fun reset() {
        saveCursor(0L)
        lastRestoredUpdatedAt = 0L
        _state.value = CloudSyncUiState()
    }

    private fun saveCursor(cursor: Long) {
        val next = cursor.coerceAtLeast(0L)
        prefs?.edit { putLong(K_CURSOR, next) }
        _state.value = _state.value.copy(cursor = next)
    }

    suspend fun syncNow(fullSnapshot: Boolean = false): Result<Unit> = withContext(Dispatchers.IO) {
        if (!CloudStore.isAuthenticated) return@withContext Result.success(Unit)
        syncMutex.withLock {
            _state.value = _state.value.copy(syncing = true, error = null)
            runCatching {
                val needSnapshot = fullSnapshot || _state.value.cursor == 0L || _state.value.lastSyncedAt == null
                if (needSnapshot) {
                    val snap = CloudClient.getSyncSnapshot()
                    applyDeltaEntries(
                        liked = snap.liked,
                        history = snap.history,
                        playlists = snap.playlists,
                        smartPlaylists = snap.smartPlaylists,
                        settings = snap.settings,
                    )
                    saveCursor(snap.cursor)
                } else {
                    pullDeltaLocked()
                }
                _state.value = _state.value.copy(syncing = false, lastSyncedAt = System.currentTimeMillis(), error = null)
            }.onFailure { err ->
                Log.w(TAG, "Cloud sync failed", err)
                _state.value = _state.value.copy(syncing = false, error = err.message ?: "Sync failed")
            }
        }
    }

    suspend fun pullDelta(): Result<Unit> = withContext(Dispatchers.IO) {
        if (!CloudStore.isAuthenticated) return@withContext Result.success(Unit)
        syncMutex.withLock {
            _state.value = _state.value.copy(syncing = true, error = null)
            runCatching {
                pullDeltaLocked()
                _state.value = _state.value.copy(syncing = false, lastSyncedAt = System.currentTimeMillis(), error = null)
            }.onFailure { err ->
                Log.w(TAG, "Cloud delta pull failed", err)
                _state.value = _state.value.copy(syncing = false, error = err.message ?: "Sync pull failed")
            }
        }
    }

    /**
     * Quickly asks the server for any newer `last_playback` session within [timeoutMs],
     * used on-demand by Android Auto / Bluetooth play-intents before falling back to local cache.
     */
    suspend fun fetchLatestPlayback(timeoutMs: Long = 2_000L): CloudLastPlayback? {
        if (!CloudStore.isAuthenticated) return null
        return kotlinx.coroutines.withTimeoutOrNull(timeoutMs) {
            runCatching {
                if (_state.value.cursor == 0L || _state.value.lastPlayback == null) {
                    syncNow(fullSnapshot = _state.value.cursor == 0L)
                } else {
                    pullDelta()
                }
            }
            _state.value.lastPlayback
        }
    }

    private suspend fun pullDeltaLocked() {
        var since = _state.value.cursor
        var hasMore = true
        var guard = 0
        while (hasMore && guard < 10) {
            guard++
            val delta = CloudClient.pullSync(since, 500)
            applyDeltaEntries(
                liked = delta.liked,
                history = delta.history,
                playlists = delta.playlists,
                smartPlaylists = delta.smartPlaylists,
                settings = delta.settings,
            )
            since = delta.nextCursor
            hasMore = delta.hasMore
        }
        saveCursor(since)
    }

    suspend fun pushSettingsNow() = withContext(Dispatchers.IO) {
        if (!CloudStore.isAuthenticated || applyingRemote) return@withContext
        val now = System.currentTimeMillis()
        val pb = AppSettings.playback.value
        val theme = AppSettings.theme.value
        val modeName = when (theme.mode) {
            ThemeMode.LIGHT -> "light"
            ThemeMode.DARK -> "dark"
            ThemeMode.SYSTEM -> "system"
        }
        val lyrics = AppSettings.lyrics.value
        val payload = buildJsonObject {
            put("settings", buildJsonArray {
                add(buildJsonObject {
                    put("section", "playback")
                    put("payload", playbackSettingsPayload(pb))
                    put("updatedAt", now)
                })
                add(buildJsonObject {
                    put("section", "theme")
                    put("payload", buildJsonObject {
                        put("mode", modeName)
                    })
                    put("updatedAt", now)
                })
                add(buildJsonObject {
                    put("section", "lyrics")
                    put("payload", lyricsSettingsPayload(lyrics))
                    put("updatedAt", now)
                })
            })
        }
        pushPayload(payload)
    }

    internal fun lyricsSettingsPayload(lyrics: LyricsSettings): JsonObject {
        val ordered = lyrics.ordered
        return buildJsonObject {
            put("order", buildJsonArray { ordered.forEach { add(JsonPrimitive(it.source.id)) } })
            put("disabled", buildJsonArray { ordered.filterNot { it.enabled }.forEach { add(JsonPrimitive(it.source.id)) } })
            put("preferWordSynced", lyrics.preferWordSynced)
            put("paxsenixKey", lyrics.paxsenixKey)
        }
    }

    /**
     * Persists the active playback queue and position on NepTune Cloud (`last_playback`)
     * using the cross-platform Web/Android/TV Track schema so any device can resume.
     */
    suspend fun pushLastPlayback(songs: List<Song>, index: Int, positionMs: Long) = withContext(Dispatchers.IO) {
        if (!CloudStore.isAuthenticated || applyingRemote || songs.isEmpty()) return@withContext
        val safeIdx = index.coerceIn(0, songs.lastIndex)
        val start = (safeIdx - 5).coerceAtLeast(0)
        val window = songs.subList(start, minOf(songs.size, start + 30))
        val relIdx = (safeIdx - start).coerceIn(0, window.lastIndex)
        val now = System.currentTimeMillis()
        val tracksArr = buildJsonArray {
            for (song in window) {
                val durSec = parseDurationSec(song.durationText)
                add(buildJsonObject {
                    put("videoId", song.videoId)
                    put("title", song.title)
                    put("artists", buildJsonArray {
                        if (song.artist.isNotBlank()) {
                            add(buildJsonObject { put("name", song.artist) })
                        }
                    })
                    if (!song.thumbnailUrl.isNullOrBlank()) put("thumbnail", song.thumbnailUrl)
                    if (durSec != null && durSec > 0) put("durationSec", durSec)
                    if (!song.albumName.isNullOrBlank()) {
                        put("album", buildJsonObject { put("name", song.albumName) })
                    }
                })
            }
        }
        val payload = buildJsonObject {
            put("settings", buildJsonArray {
                add(buildJsonObject {
                    put("section", "last_playback")
                    put("payload", buildJsonObject {
                        put("deviceId", CloudStore.state.value.deviceId)
                        put("tracks", tracksArr)
                        put("index", relIdx)
                        put("positionSec", (positionMs / 1000L).coerceAtLeast(0L).toInt())
                        put("updatedAt", now)
                    })
                    put("updatedAt", now)
                })
            })
        }
        pushPayload(payload)
    }

    /** Pushes the entire current local library (likes, playlists, smart playlists, settings) to NepTune Cloud. */
    suspend fun pushLocalLibrary(): Result<Unit> = withContext(Dispatchers.IO) {
        if (!CloudStore.isAuthenticated) return@withContext Result.failure(IllegalStateException("Not signed in"))
        runCatching {
            val now = System.currentTimeMillis()
            val likedArr = buildJsonArray {
                for (song in LibraryStore.liked.value) {
                    add(buildJsonObject {
                        put("videoId", song.videoId)
                        put("song", CloudClient.json.encodeToJsonElement(SongRef.serializer(), song))
                        put("likedAt", now)
                        put("updatedAt", now)
                        put("deletedAt", JsonNull)
                    })
                }
            }
            val playlistsArr = buildJsonArray {
                for (pl in LibraryStore.playlists.value) {
                    add(buildJsonObject {
                        put("id", pl.id)
                        put("playlist", CloudClient.json.encodeToJsonElement(LocalPlaylist.serializer(), pl))
                        put("updatedAt", now)
                        put("deletedAt", JsonNull)
                    })
                }
            }
            val smartArr = buildJsonArray {
                for (sp in LibraryStore.smartPlaylists.value) {
                    add(buildJsonObject {
                        put("id", sp.id)
                        put("name", sp.name)
                        put("rules", CloudClient.json.encodeToJsonElement(sp.rules))
                        put("createdAt", sp.createdAt)
                        put("updatedAt", now)
                        put("deletedAt", JsonNull)
                    })
                }
            }
            pushPayload(buildJsonObject {
                if (likedArr.isNotEmpty()) put("liked", likedArr)
                if (playlistsArr.isNotEmpty()) put("playlists", playlistsArr)
                if (smartArr.isNotEmpty()) put("smartPlaylists", smartArr)
            })
            pushSettingsNow()
        }
    }

    private suspend fun pushPayload(payload: JsonObject) {
        if (payload.isEmpty() || !CloudStore.isAuthenticated) return
        runCatching {
            val res = CloudClient.pushSync(payload)
            if (res.latestSeq > _state.value.cursor) {
                saveCursor(res.latestSeq)
            }
            _state.value = _state.value.copy(lastSyncedAt = System.currentTimeMillis(), error = null)
        }.onFailure { err ->
            Log.w(TAG, "Cloud sync push failed", err)
        }
    }

    private fun applyDeltaEntries(
        liked: List<CloudSyncLikedEntry>,
        history: List<CloudSyncHistoryEntry>,
        playlists: List<CloudSyncPlaylistEntry>,
        smartPlaylists: List<CloudSyncSmartPlaylistEntry>,
        settings: List<CloudSyncSettingEntry>,
    ) {
        applyingRemote = true
        try {
            val likedAdditions = mutableListOf<SongRef>()
            val likedRemovals = mutableSetOf<String>()
            for (item in liked) {
                if (item.deletedAt != null) {
                    likedRemovals.add(item.videoId)
                } else if (item.song != null) {
                    likedAdditions.add(item.song)
                }
            }

            val playlistUpserts = mutableListOf<LocalPlaylist>()
            val playlistRemovals = mutableSetOf<String>()
            for (item in playlists) {
                if (item.deletedAt != null) {
                    playlistRemovals.add(item.id)
                } else if (item.playlist != null) {
                    playlistUpserts.add(item.playlist)
                }
            }

            val smartUpserts = mutableListOf<SmartPlaylist>()
            val smartRemovals = mutableSetOf<String>()
            for (item in smartPlaylists) {
                if (item.deletedAt != null) {
                    smartRemovals.add(item.id)
                } else if (item.name != null && item.rules != null) {
                    smartUpserts.add(
                        SmartPlaylist(
                            id = item.id,
                            name = item.name,
                            rules = item.rules,
                            createdAt = item.createdAt ?: item.updatedAt,
                        )
                    )
                }
            }

            LibraryStore.mergeFromCloud(
                likedAdditions = likedAdditions,
                likedRemovals = likedRemovals,
                playlistUpserts = playlistUpserts,
                playlistRemovals = playlistRemovals,
                smartUpserts = smartUpserts,
                smartRemovals = smartRemovals,
            )

            val historyRecords = history.mapNotNull { entry ->
                if (entry.deletedAt != null) null else entry.record
            }
            if (historyRecords.isNotEmpty()) {
                historyRecords.forEach { pushedHistoryKeys.add(historyKey(it)) }
                History.mergeCloudRecords(historyRecords)
            }

            applyRemoteSettings(settings)
            snapshotLocalBaseline()
        } finally {
            applyingRemote = false
        }
    }

    private fun applyRemoteSettings(entries: List<CloudSyncSettingEntry>) {
        val myDeviceId = CloudStore.state.value.deviceId
        for (entry in entries) {
            val p = entry.payload
            when (entry.section) {
                "playback" -> {
                    val cur = AppSettings.playback.value
                    val merged = mergeRemotePlaybackSettings(p, cur)
                    if (merged != cur) {
                        AppSettings.updatePlayback {
                            mergeRemotePlaybackSettings(p, it)
                        }
                    }
                }
                "theme" -> {
                    val cur = AppSettings.theme.value
                    val mode = when (p["mode"]?.jsonPrimitive?.content) {
                        "light" -> ThemeMode.LIGHT
                        "dark" -> ThemeMode.DARK
                        "system" -> ThemeMode.SYSTEM
                        else -> cur.mode
                    }
                    if (mode != cur.mode) {
                        AppSettings.updateTheme { it.copy(mode = mode) }
                    }
                }
                "lyrics" -> {
                    val cur = AppSettings.lyrics.value
                    val merged = mergeRemoteLyricsSettings(p, cur)
                    if (merged != cur) {
                        AppSettings.updateLyrics { merged }
                    }
                }
                "last_playback" -> {
                    val fromDevice = p["deviceId"]?.jsonPrimitive?.content
                    val tracksEl = p["tracks"] as? JsonArray ?: continue
                    val songs = tracksEl.mapNotNull { parseLastPlaybackTrack(it as? JsonObject) }
                    if (songs.isEmpty()) continue
                    val idx = (p["index"]?.jsonPrimitive?.intOrNull ?: 0).coerceIn(0, songs.lastIndex)
                    val posSec = (p["positionSec"]?.jsonPrimitive?.doubleOrNull ?: 0.0).toInt().coerceAtLeast(0)
                    val updatedAt = p["updatedAt"]?.jsonPrimitive?.longOrNull ?: entry.updatedAt
                    val localUpdatedAt = com.opentune.playback.QueueStore.load()?.updatedAt ?: 0L
                    if (!fromDevice.isNullOrBlank() && fromDevice == myDeviceId && localUpdatedAt >= updatedAt) continue
                    val session = CloudLastPlayback(songs, idx, posSec, updatedAt, fromDevice)
                    _state.value = _state.value.copy(lastPlayback = session)
                    if (updatedAt > localUpdatedAt) {
                        com.opentune.playback.QueueStore.saveFromCloud(
                            songs = songs,
                            index = idx,
                            positionMs = posSec * 1000L,
                            updatedAt = updatedAt,
                        )
                    }
                    if (updatedAt > lastRestoredUpdatedAt && updatedAt > localUpdatedAt) {
                        lastRestoredUpdatedAt = updatedAt
                        onRestoreLastPlayback?.invoke(session)
                    }
                }
            }
        }
    }

    internal fun mergeRemoteLyricsSettings(p: JsonObject, cur: LyricsSettings): LyricsSettings {
        val disabledIds = (p["disabled"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            ?.mapNotNull(LyricsSource::fromId)
            ?.toSet()
        val orderedIds = (p["order"] as? JsonArray)
            ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            ?.mapNotNull(LyricsSource::fromId)
            ?.distinct()
        val nextSources = if (orderedIds != null || disabledIds != null) {
            val baseOrder = if (!orderedIds.isNullOrEmpty()) {
                val missing = cur.ordered.map { it.source }.filter { it !in orderedIds }
                orderedIds + missing
            } else {
                cur.ordered.map { it.source }
            }
            val currentEnabled = cur.ordered.associate { it.source to it.enabled }
            baseOrder.map { src ->
                val enabled = disabledIds?.let { src !in it } ?: currentEnabled[src] ?: src.defaultEnabled
                LyricsSourceEntry(src, enabled)
            }
        } else {
            cur.sources
        }
        val preferWord = (p["preferWordSynced"] as? JsonPrimitive)?.booleanOrNull
            ?: (p["preferSyllables"] as? JsonPrimitive)?.booleanOrNull
            ?: cur.preferWordSynced
        val paxKey = (p["paxsenixKey"] as? JsonPrimitive)?.contentOrNull ?: cur.paxsenixKey
        return cur.copy(
            sources = nextSources,
            preferWordSynced = preferWord,
            paxsenixKey = paxKey,
        )
    }

    internal fun playbackSettingsPayload(pb: com.opentune.data.settings.PlaybackSettings): JsonObject {
        val recommenderName = pb.recommenderAddonId.trim().ifBlank {
            when (pb.recommender) {
                Recommender.SPOTIFY -> "spotify"
                else -> "youtube"
            }
        }
        val tempoMatchName = when (pb.tempoMatch) {
            TempoMatch.OFF -> "off"
            TempoMatch.GENTLE -> "gentle"
            TempoMatch.FULL -> "full"
        }
        return buildJsonObject {
            put("autoplay", pb.autoplay)
            put("recommender", recommenderName)
            put("crossfadeSeconds", pb.crossfadeSeconds)
            put("loudnessNormalization", pb.loudnessNormalization)
            put("automix", pb.automix)
            put("automixSeconds", pb.automixSeconds)
            put("tempoMatch", tempoMatchName)
            put("automixAlwaysMix", pb.automixAlwaysMix)
            put("gaplessAlbums", pb.gaplessAlbums)
            put("transportFade", pb.transportFade)
            put("transportFadeMs", pb.transportFadeMs)
        }
    }

    internal fun mergeRemotePlaybackSettings(
        p: JsonObject,
        cur: com.opentune.data.settings.PlaybackSettings,
    ): com.opentune.data.settings.PlaybackSettings {
        val autoplay = (p["autoplay"] as? JsonPrimitive)?.booleanOrNull ?: cur.autoplay
        val rawRec = (p["recommender"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        val recAddonId = rawRec ?: cur.recommenderAddonId
        val rec = when (rawRec?.lowercase()) {
            "spotify" -> Recommender.SPOTIFY
            "youtube" -> Recommender.YOUTUBE
            else -> cur.recommender
        }
        val crossfade = ((p["crossfadeSeconds"] as? JsonPrimitive)?.intOrNull ?: cur.crossfadeSeconds).coerceIn(0, 12)
        val norm = (p["loudnessNormalization"] as? JsonPrimitive)?.booleanOrNull ?: cur.loudnessNormalization
        val automix = (p["automix"] as? JsonPrimitive)?.booleanOrNull ?: cur.automix
        val automixSeconds = ((p["automixSeconds"] as? JsonPrimitive)?.intOrNull ?: cur.automixSeconds).coerceIn(0, 12)
        val tempoMatch = when ((p["tempoMatch"] as? JsonPrimitive)?.contentOrNull) {
            "off" -> TempoMatch.OFF
            "gentle" -> TempoMatch.GENTLE
            "full" -> TempoMatch.FULL
            else -> cur.tempoMatch
        }
        val automixAlwaysMix = (p["automixAlwaysMix"] as? JsonPrimitive)?.booleanOrNull ?: cur.automixAlwaysMix
        val gaplessAlbums = (p["gaplessAlbums"] as? JsonPrimitive)?.booleanOrNull ?: cur.gaplessAlbums
        val transportFade = (p["transportFade"] as? JsonPrimitive)?.booleanOrNull ?: cur.transportFade
        val transportFadeMs = ((p["transportFadeMs"] as? JsonPrimitive)?.intOrNull ?: cur.transportFadeMs)
            .coerceIn(TRANSPORT_FADE_MIN_MS, TRANSPORT_FADE_MAX_MS)
        return cur.copy(
            autoplay = autoplay,
            recommender = rec,
            recommenderAddonId = recAddonId,
            crossfadeSeconds = crossfade,
            loudnessNormalization = norm,
            automix = automix,
            automixSeconds = automixSeconds,
            tempoMatch = tempoMatch,
            automixAlwaysMix = automixAlwaysMix,
            gaplessAlbums = gaplessAlbums,
            transportFade = transportFade,
            transportFadeMs = transportFadeMs,
        )
    }

    internal fun parseLastPlaybackTrack(obj: JsonObject?): Song? {
        if (obj == null) return null
        val videoId = obj["videoId"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() } ?: return null
        val title = obj["title"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() } ?: return null
        val artist = obj["artists"]?.let { el ->
            runCatching {
                el.jsonArray.mapNotNull { it.jsonObject["name"]?.jsonPrimitive?.content }.joinToString(", ")
            }.getOrNull()
        }?.takeIf { it.isNotBlank() }
            ?: obj["artist"]?.jsonPrimitive?.content.orEmpty()
        val thumb = obj["thumbnail"]?.jsonPrimitive?.content
            ?: obj["thumbnailUrl"]?.jsonPrimitive?.content
        val durSec = obj["durationSec"]?.jsonPrimitive?.doubleOrNull?.toInt()
        val durationText = obj["durationText"]?.jsonPrimitive?.content
            ?: durSec?.takeIf { it > 0 }?.let { "%d:%02d".format(it / 60, it % 60) }
        val album = runCatching { obj["album"]?.jsonObject?.get("name")?.jsonPrimitive?.content }.getOrNull()
            ?: obj["albumName"]?.jsonPrimitive?.content
        return Song(
            videoId = videoId,
            title = title,
            artist = artist,
            thumbnailUrl = thumb,
            durationText = durationText,
            albumName = album,
        )
    }

    private fun parseDurationSec(durationText: String?): Int? {
        val parts = durationText?.split(":")?.mapNotNull { it.trim().toIntOrNull() } ?: return null
        if (parts.isEmpty()) return null
        return parts.fold(0) { acc, n -> acc * 60 + n }.takeIf { it > 0 }
    }
}
