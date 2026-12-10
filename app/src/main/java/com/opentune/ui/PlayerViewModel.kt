package com.opentune.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.opentune.data.lyrics.Lyrics
import com.opentune.data.lyrics.LyricsRepository
import com.opentune.data.model.Song
import com.opentune.data.together.Together
import com.opentune.playback.PlayerConnection
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import com.opentune.data.settings.AppSettings
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import com.opentune.data.model.artworkAt

sealed interface LyricsState {
    data object Loading : LyricsState
    data class Found(val lyrics: Lyrics) : LyricsState
    data object NotFound : LyricsState
}

/** Playback state and actions shared by every screen, plus the current track's lyrics. */
class PlayerViewModel(application: Application) : AndroidViewModel(application) {

    val player = PlayerConnection(application)

    /** Active remote NepTune Connect device currently mirrored and controlled by this phone, if any. */
    val activeCloudDevice = combine(com.opentune.data.cloud.CloudConnect.state, player.isPlaying) { connect, localPlaying ->
        connect.activeRemoteDevice(localPlaying)
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)

    private val effectiveSong = combine(player.currentSong, activeCloudDevice) { local, remote ->
        remote?.state?.track?.toSong() ?: local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)

    private val artwork = com.opentune.data.covers.PlaybackArtwork()
    /** A sharper catalogue cover found for the playing track, by its id. */
    private val betterCover = MutableStateFlow<Pair<String, String>?>(null)
    val currentSong = combine(effectiveSong, betterCover) { song, better ->
        song?.copy(thumbnailUrl = artwork.choose(song, better?.takeIf { it.first == song.videoId }?.second)) ?: run { artwork.clear(); null }
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)

    /** Apple's animated cover and Spotify's Canvas found for the playing track, by its id. */
    private val motionFound = MutableStateFlow<Pair<String, com.opentune.data.covers.AppleMotionArt.Motion>?>(null)
    private val canvasFound = MutableStateFlow<Pair<String, String>?>(null)
    /** The animated cover to loop in the player's cover; null when none, or turned off since. */
    val coverVideo = combine(effectiveSong, motionFound, AppSettings.ui) { song, found, ui ->
        found?.takeIf { song != null && it.first == song.videoId && ui.animatedCovers && !ui.reduceAnimation }?.second
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)
    /** The Canvas to loop behind the player; null when none, or turned off or disconnected since. */
    val canvasVideo = combine(effectiveSong, canvasFound, AppSettings.ui, com.opentune.ui.spotify.SpotifyConnection.connected) { song, found, ui, connected ->
        found?.takeIf { song != null && it.first == song.videoId && ui.spotifyCanvas && connected && !ui.reduceAnimation }?.second
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)
    val queue = combine(player.queue, activeCloudDevice) { local, remote ->
        val st = remote?.state
        val track = st?.track
        if (track != null) listOf(track.toSong()) + st.queue.map { it.toSong() } else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, emptyList())
    val currentIndex = combine(player.currentIndex, activeCloudDevice) { local, remote ->
        if (remote?.state?.track != null) 0 else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, 0)
    val upNext = combine(player.upNext, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) (1..st.queue.size).toList() else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, emptyList())
    val hasNext = combine(player.hasNext, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) st.queue.isNotEmpty() else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, false)
    val isPlaying = combine(player.isPlaying, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) st.playing else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, false)
    val isSounding = combine(player.isSounding, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) st.playing else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, false)
    val isBuffering = combine(player.isBuffering, activeCloudDevice) { local, remote ->
        if (remote?.state?.track != null) false else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, false)
    val loadingMessage = combine(player.loadingMessage, activeCloudDevice) { local, remote ->
        if (remote?.state?.track != null) null else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)
    val shuffleEnabled = combine(player.shuffleEnabled, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) st.shuffle else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, false)
    val shuffleMode = combine(player.shuffleMode, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) {
            if (st.shuffle) com.opentune.playback.ShuffleMode.ON else com.opentune.playback.ShuffleMode.OFF
        } else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, com.opentune.playback.ShuffleMode.OFF)
    val smartShuffleAvailable = combine(player.smartShuffleAvailable, activeCloudDevice) { local, remote ->
        if (remote?.state?.track != null) false else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, false)
    val repeatMode = combine(player.repeatMode, activeCloudDevice) { local, remote ->
        val st = remote?.state
        if (st?.track != null) {
            when (st.repeat) {
                "all" -> androidx.media3.common.Player.REPEAT_MODE_ALL
                "one" -> androidx.media3.common.Player.REPEAT_MODE_ONE
                else -> androidx.media3.common.Player.REPEAT_MODE_OFF
            }
        } else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, androidx.media3.common.Player.REPEAT_MODE_OFF)
    val durationMs = combine(player.durationMs, activeCloudDevice) { local, remote ->
        val track = remote?.state?.track
        if (track != null) (track.length?.toLong() ?: 0L) * 1000L else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, 0L)
    val playbackError = player.error
    val source = combine(player.source, activeCloudDevice) { local, remote ->
        if (remote != null) "Playing on ${remote.deviceName}" else local
    }.stateIn(viewModelScope, kotlinx.coroutines.flow.SharingStarted.Eagerly, null)
    val audioFormat = player.audioFormat
    /** Fires on each seek and each silence skipped, for the lyrics clock to take a jump cleanly. */
    val seeks = player.jumps

    private val _lyrics = MutableStateFlow<LyricsState>(LyricsState.Loading)
    val lyrics = _lyrics.asStateFlow()

    init {
        Together.attach(player)
        com.opentune.data.cloud.CloudConnect.attachPlayer(player)
        com.opentune.data.cloud.CloudSync.onRestoreLastPlayback = { session ->
            viewModelScope.launch {
                // Wait briefly for MediaController to connect before replacing a stale paused queue
                withTimeoutOrNull(8_000) { player.connected.first { it } }
                if (!player.isPlaying.value && !player.playWhenReady.value) {
                    player.loadPausedQueue(
                        songs = session.songs,
                        startIndex = session.index,
                        startPositionMs = session.positionSec * 1000L,
                    )
                }
            }
        }
        viewModelScope.launch {
            player.connect()
            // If CloudSync already received a newer last_playback session before controller connected, apply it now.
            com.opentune.data.cloud.CloudSync.state.value.lastPlayback?.let { session ->
                val localUpdatedAt = com.opentune.playback.QueueStore.load()?.updatedAt ?: 0L
                if (!player.isPlaying.value && !player.playWhenReady.value && session.updatedAt >= localUpdatedAt) {
                    player.loadPausedQueue(
                        songs = session.songs,
                        startIndex = session.index,
                        startPositionMs = session.positionSec * 1000L,
                    )
                }
            }
        }
        viewModelScope.launch { watchLyrics() }
        viewModelScope.launch {
            combine(player.currentSong, player.queue, player.upNext) { current, queue, next ->
                listOfNotNull(current) + next.take(2).mapNotNull { queue.getOrNull(it) }
            }.distinctUntilChanged().collectLatest { songs ->
                kotlinx.coroutines.coroutineScope {
                    songs.forEach { song -> launch {
                        val saved = com.opentune.data.download.Downloads.artFor(song.videoId)?.toURI()?.toString()
                        val cached = if (AppSettings.ui.value.albumCovers) com.opentune.data.covers.AlbumCovers.cached(song) else null
                        warmArtwork(saved ?: cached ?: song.thumbnailUrl)
                    } }
                }
            }
        }
        viewModelScope.launch(kotlinx.coroutines.Dispatchers.IO) {
            // Reading the cookie starts the WebView engine: off the main thread, and not at app start.
            com.opentune.data.cloud.CloudStore.spotifyCookieProvider = { com.opentune.ui.spotify.SpotifyConnection.cookie() }
            com.opentune.data.cloud.CloudStore.onSpotifyCookieFromCloud = { spDc ->
                com.opentune.ui.spotify.SpotifyConnection.importFromCloud(spDc)
            }
            com.opentune.data.cloud.CloudStore.notifySpotifyHookReady()
            com.opentune.ui.spotify.SpotifyConnection.refresh()
            com.opentune.ui.spotify.SpotifyConnection.syncPlaylists()
            player.currentSong.distinctUntilChangedBy { it?.videoId }.collectLatest { song ->
                if (song == null || !com.opentune.data.covers.AlbumCovers.wants(song)) return@collectLatest
                val ui = AppSettings.ui.value
                // Clips are only fetched where they may play: motion allowed, and off mobile data when asked.
                val moving = !ui.reduceAnimation && !(ui.animatedCoversWifiOnly && AppSettings.onMeteredNetwork())
                val motion = moving && ui.animatedCovers
                if (!ui.albumCovers && !motion && !(moving && ui.spotifyCanvas)) return@collectLatest
                // A sharper cover found for this song before: straight away once it's shown to load,
                // rather than after waiting for the song's length.
                if (ui.albumCovers) com.opentune.data.covers.AlbumCovers.cached(song)?.let {
                    if (warmArtwork(it) && player.currentSong.value?.videoId == song.videoId) betterCover.value = song.videoId to it
                }
                // Apple, Deezer and Spotify are matched on the exact length, so wait for the player's.
                val duration = withTimeoutOrNull(20_000) {
                    player.durationOf.first { (id, ms) -> id == song.videoId && ms > 0 }.second
                } ?: 0L
                kotlinx.coroutines.coroutineScope {
                    if (ui.albumCovers && betterCover.value?.first != song.videoId) launch {
                        com.opentune.data.covers.AlbumCovers.coverFor(song, duration)?.let {
                            // Keep the visible cover until its replacement is decoded and cached.
                            if (warmArtwork(it)) betterCover.value = song.videoId to it
                        }
                    }
                    if (motion && duration > 0) launch {
                        com.opentune.data.covers.AppleMotionArt.forSong(song, duration)?.let { motionFound.value = song.videoId to it }
                    }
                    if (moving && ui.spotifyCanvas) launch {
                        // Canvas waits for the length without the cap above: on a
                        // slow connection the player may take far longer than
                        // 20s to prepare the song, and a capped wait meant the
                        // Canvas was skipped for good. collectLatest cancels
                        // this wait the moment the song changes, so waiting is
                        // safe. The cookie is read after the wait, and a failed
                        // fetch is retried instead of given up on.
                        val d = player.durationOf.first { (id, ms) -> id == song.videoId && ms > 0 }.second
                        val cookie = withTimeoutOrNull(30_000) {
                            var found = com.opentune.ui.spotify.SpotifyConnection.cookie()
                            while (found == null) {
                                kotlinx.coroutines.delay(500)
                                found = com.opentune.ui.spotify.SpotifyConnection.cookie()
                            }
                            found
                        } ?: return@launch
                        var attempt = 0
                        while (true) {
                            try {
                                com.opentune.data.spotify.SpotifyWebPlayer.canvasFor(song, d, cookie)?.let { canvasFound.value = song.videoId to it }
                                break
                            } catch (e: com.opentune.data.spotify.SpotifyWebPlayer.SignedOut) {
                                com.opentune.ui.spotify.SpotifyConnection.lost(e.message)
                                break
                            } catch (e: java.io.IOException) {
                                attempt++
                                if (attempt >= 3) {
                                    com.opentune.data.DebugLog.w("Canvas", "no canvas for ${song.videoId}", e)
                                    break
                                }
                                kotlinx.coroutines.delay(3_000)
                            }
                        }
                    }
                }
            }
        }
    }

    private suspend fun warmArtwork(url: String?): Boolean {
        if (url == null) return false
        val app = getApplication<Application>()
        val loader = coil3.SingletonImageLoader.get(app)
        return withTimeoutOrNull(5_000) {
            kotlinx.coroutines.coroutineScope {
                val small = launch {
                    loader.execute(coil3.request.ImageRequest.Builder(app)
                        .data(url.artworkAt(com.opentune.data.model.ROW_ART_PX)).size(com.opentune.data.model.ROW_ART_PX).build())
                }
                val result = loader.execute(coil3.request.ImageRequest.Builder(app)
                    .data(url.artworkAt(com.opentune.data.model.PLAYER_ART_PX)).size(com.opentune.data.model.PLAYER_ART_PX).build())
                small.join()
                result is coil3.request.SuccessResult
            }
        } ?: false
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    private suspend fun watchLyrics() {
        combine(
            // A new title on the same id (a song from an add-on matched to an upload) is a new song too.
            currentSong.distinctUntilChangedBy { it?.let { s -> Triple(s.videoId, s.title, s.artist) } },
            AppSettings.lyrics.map { Triple(it.ordered, it.preferWordSynced, it.chosen) }.distinctUntilChanged(),
        ) { song, _ -> song }.collectLatest { song ->
            if (song == null) return@collectLatest
            // A station has no fixed song to look lyrics up for.
            if (com.opentune.data.radio.Radio.isRadio(song.videoId)) {
                _lyrics.value = LyricsState.NotFound
                com.opentune.lyrics.NowPlayingLyrics.set(song.videoId, null)
                return@collectLatest
            }
            _lyrics.value = LyricsState.Loading
            com.opentune.lyrics.NowPlayingLyrics.set(song.videoId, null)
            // LRCLIB matches on duration, and the player's figure is exact
            // where the row's "3:45" is rounded. Without it any version's
            // lyrics can match, so wait for it while the stream starts. It
            // has to be this song's: right after a change the player can
            // still report the last one's, and lyrics found with that are
            // another version's, out of step from the first line.
            // Apple, Deezer and Spotify are matched on the exact length, so wait for the player's.
            // No giving up after a while: a song restored at app start may not be
            // played until long after it became current, and its length only
            // arrives once it is; a timed-out wait skipped the clips for good,
            // until the song was left and returned to. collectLatest cancels
            // this wait when the song changes, so waiting is safe.
            val remoteDur = activeCloudDevice.value?.state?.track?.takeIf { it.id == song.videoId }?.length?.toLong()?.times(1000L)
            val duration = if (remoteDur != null && remoteDur > 0L) {
                remoteDur
            } else {
                player.durationOf.first { (id, ms) -> id == song.videoId && ms > 0 }.second
            }
            // Plain text often means a synced source was busy just then; the
            // repository asks again a little later and sends better lyrics on.
            LyricsRepository.lyricsUpdates(song.videoId, song.title, song.artist, duration, song.albumName).collect { found ->
                _lyrics.value = found?.let(LyricsState::Found) ?: LyricsState.NotFound
                // The widgets and floating lyrics show these too, rather than looking them up again.
                com.opentune.lyrics.NowPlayingLyrics.set(song.videoId, found)
            }
        }
    }

    /** In someone else's room, picking a song sends it to the room rather than playing it here. */
    private fun toRoom(song: Song?): Boolean = song != null && Together.room.value?.following == true && Together.suggest(song)

    private fun remoteDevice() = activeCloudDevice.value

    fun play(song: Song, source: String? = null) {
        if (toRoom(song)) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.playSongOnRemote(d.deviceId, song)
            return
        }
        player.play(song, source)
    }

    fun playAll(songs: List<Song>, startIndex: Int = 0, shuffle: Boolean = false, source: String? = null, fromList: Boolean = true) {
        if (toRoom(songs.getOrNull(if (shuffle) 0 else startIndex))) return
        remoteDevice()?.let { d ->
            val ordered = if (shuffle) songs.shuffled() else songs
            com.opentune.data.cloud.CloudConnect.playAllOnRemote(d.deviceId, ordered, if (shuffle) 0 else startIndex)
            return
        }
        player.playAll(songs, startIndex, shuffle, source, fromList = fromList)
    }

    /** Shuffles [songs] with similar songs mixed in; in a room, the first song is only suggested, as with shuffle. */
    fun smartShuffle(songs: List<Song>, source: String? = null) {
        if (toRoom(songs.firstOrNull())) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.playAllOnRemote(d.deviceId, songs.shuffled(), 0)
            return
        }
        player.playAll(songs, 0, shuffle = true, source = source, smart = true)
    }

    fun playNext(song: Song) {
        if (toRoom(song)) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.addToQueueOnRemote(d.deviceId, song)
            return
        }
        player.playNext(song)
    }

    fun addToQueue(song: Song) {
        if (toRoom(song)) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.addToQueueOnRemote(d.deviceId, song)
            return
        }
        player.addToQueue(song)
    }

    // In someone else's room these go to the host instead (see Together.intercept).
    fun togglePlayPause() {
        if (Together.intercept(Together.Control.PlayPause)) return
        remoteDevice()?.let { d ->
            val action = if (d.state?.playing == true) "pause" else "play"
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, action)
            return
        }
        player.togglePlayPause()
    }

    fun dismiss() {
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "pause")
            com.opentune.data.cloud.CloudConnect.selectDevice(com.opentune.data.cloud.CloudConnect.state.value.myDeviceId)
            return
        }
        player.dismiss()
    }

    fun skipNext() {
        if (Together.intercept(Together.Control.Next)) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "next")
            return
        }
        player.skipNext()
    }

    fun skipPrevious() {
        if (Together.intercept(Together.Control.Previous)) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "previous")
            return
        }
        player.skipPrevious()
    }

    fun toggleShuffle() {
        remoteDevice()?.let { d ->
            val next = !(d.state?.shuffle ?: false)
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "shuffle", valueBool = next)
            return
        }
        player.toggleShuffle()
    }

    /** Off, shuffle, then smart shuffle for a queue from a list; returns the new mode. */
    fun cycleShuffle(): com.opentune.playback.ShuffleMode {
        remoteDevice()?.let { d ->
            val next = !(d.state?.shuffle ?: false)
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "shuffle", valueBool = next)
            return if (next) com.opentune.playback.ShuffleMode.ON else com.opentune.playback.ShuffleMode.OFF
        }
        return player.cycleShuffle()
    }

    fun cycleRepeatMode() {
        remoteDevice()?.let { d ->
            val nextMode = when (d.state?.repeat) {
                "all" -> "one"
                "one" -> "off"
                else -> "all"
            }
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "repeat", mode = nextMode)
            return
        }
        player.cycleRepeatMode()
    }

    fun playQueueItem(index: Int) {
        remoteDevice()?.let { d ->
            if (index > 0) {
                val track = d.state?.queue?.getOrNull(index - 1)
                com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "jump", index = index - 1, track = track)
            }
            return
        }
        player.playQueueItem(index)
    }

    fun removeQueueItem(index: Int) {
        remoteDevice()?.let { d ->
            if (index > 0) {
                val track = d.state?.queue?.getOrNull(index - 1)
                com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "remove", index = index - 1, track = track)
            }
            return
        }
        player.removeQueueItem(index)
    }
    fun moveQueueItem(from: Int, to: Int) {
        remoteDevice()?.let { d ->
            if (from > 0 && to > 0) {
                val track = d.state?.queue?.getOrNull(from - 1)
                com.opentune.data.cloud.CloudConnect.sendCommand(
                    d.deviceId,
                    "move",
                    fromIndex = from - 1,
                    toIndex = to - 1,
                    track = track,
                )
            }
            return
        }
        player.moveQueueItem(from, to)
    }

    /**
     * Empties Up Next on this device, the song playing keeps on and the songs played stay behind
     * it, with Undo to put the same songs back in the order they were to play. Another device's
     * queue is left alone.
     */
    fun clearUpNext() {
        if (remoteDevice() != null) return
        val cleared = player.clearUpcoming() ?: return
        com.opentune.data.Pills.withAction(com.opentune.i18n.Tr.t("Up next cleared"), com.opentune.i18n.Tr.t("Undo")) {
            player.restoreUpcoming(cleared)
        }
    }
    /** A song on its own; the service follows it with radio. */
    fun startRadio(song: Song) {
        if (toRoom(song)) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.playSongOnRemote(d.deviceId, song)
            return
        }
        player.play(song, com.opentune.i18n.Tr.f("{0} radio", song.title))
    }

    fun seekTo(positionMs: Long) {
        if (Together.intercept(Together.Control.Seek(positionMs))) return
        remoteDevice()?.let { d ->
            com.opentune.data.cloud.CloudConnect.sendCommand(d.deviceId, "seek", posSec = positionMs.coerceAtLeast(0L) / 1000.0)
            return
        }
        player.seekTo(positionMs)
    }

    fun positionMs(): Long {
        remoteDevice()?.let { d ->
            if (d.state?.track != null) return com.opentune.data.cloud.CloudConnect.extrapolatedRemotePositionMs(d)
        }
        return player.currentPositionMs()
    }

    fun bufferedPositionMs(): Long = if (remoteDevice()?.state?.track != null) durationMs.value else player.bufferedPositionMs()

    override fun onCleared() {
        Together.detach()
        player.disconnect()
        super.onCleared()
    }
}