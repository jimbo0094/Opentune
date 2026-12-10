package com.opentune.tv

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.opentune.data.NerdStats
import com.opentune.data.covers.AlbumCovers
import com.opentune.data.covers.ArtworkUrls
import com.opentune.data.covers.PlaybackArtwork
import com.opentune.data.library.LibraryStore
import com.opentune.data.lyrics.Lyrics
import com.opentune.data.lyrics.LyricsRepository
import com.opentune.data.model.MAX_ART_PX
import com.opentune.data.model.Song
import com.opentune.data.model.durationMillis
import com.opentune.data.model.highResArtwork
import com.opentune.data.settings.AppSettings
import com.opentune.playback.AudioFormatInfo
import com.opentune.playback.MeasuredBitrate
import com.opentune.playback.PlayerConnection
import com.opentune.playback.bestKbps
import com.opentune.playback.dolbyName
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Web-style audio quality tier shown beneath the TV player seek bar. */
data class TvQualityBadge(
    val text: String,
    val lossless: Boolean,
    val dolby: String? = null,
    val directOutput: Boolean = false,
)

/** State of lyrics lookup for the currently playing track on TV. */
sealed interface TvLyricsState {
    data object Loading : TvLyricsState
    data class Found(val lyrics: Lyrics) : TvLyricsState
    data object NotFound : TvLyricsState
}

/** State of music video lookup for the currently playing track on TV. */
sealed interface TvVideoState {
    data object Idle : TvVideoState
    data class Loading(val videoId: String) : TvVideoState
    data class Ready(
        val songId: String,
        val stream: com.opentune.data.innertube.StreamResolver.VideoStream,
    ) : TvVideoState
    data class Unavailable(val videoId: String) : TvVideoState
}

/**
 * The TV app's one connection to the player service, with what the screens
 * draw from it: the song, where it is, its words, its high-res cover, and its sound's format.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class TvPlayer @JvmOverloads constructor(
    application: Application,
    /** False only in tests, which have no player service to reach. */
    connectNow: Boolean = true,
) : AndroidViewModel(application) {
    val player = PlayerConnection(application)
    val currentSong = player.currentSong
    private val _playingOverrideForTest = MutableStateFlow<Boolean?>(null)
    val isPlaying: StateFlow<Boolean> = combine(
        player.isPlaying,
        _playingOverrideForTest,
    ) { live, testOverride -> testOverride ?: live }
        .stateIn(viewModelScope, SharingStarted.Eagerly, player.isPlaying.value)
    val isBuffering = player.isBuffering
    val queue = player.queue
    val currentIndex = player.currentIndex
    val durationMs = player.durationMs
    val shuffle = player.shuffleEnabled
    val repeat = player.repeatMode
    val format = player.audioFormat
    val playbackSource = NerdStats.playbackSource
    val upgradingQuality = NerdStats.upgrading
    val bitPerfectStatus = com.opentune.playback.BitPerfectUsb.status

    private val _position = MutableStateFlow(0L)
    /** Where the song is, in ms, kept up to date while the player is open. */
    val position: StateFlow<Long> = _position.asStateFlow()

    private val _seeks = MutableStateFlow(0L)
    /** Increments whenever playback jumps intentionally (seek/skip) so the lyric clock snaps cleanly. */
    val seeks: StateFlow<Long> = _seeks.asStateFlow()

    private val _lyricsSessionOverride = MutableStateFlow<Boolean?>(null)
    /**
     * Whether lyrics are enabled in the current app session: defaults to
     * [AppSettings.ui]'s `tvPlayerLyricsByDefault`, overridable per session
     * from the player without altering the permanent setting.
     */
    val lyricsEnabledInSession: StateFlow<Boolean> = combine(
        _lyricsSessionOverride,
        AppSettings.ui.map { it.tvPlayerLyricsByDefault }.distinctUntilChanged(),
    ) { override, defaultEnabled -> override ?: defaultEnabled }
        .stateIn(viewModelScope, SharingStarted.Eagerly, AppSettings.ui.value.tvPlayerLyricsByDefault)

    private val _lyricsOverrideForTest = MutableStateFlow<TvLyricsState?>(null)

    /** Lookup lifecycle for the active song's lyrics. */
    val lyricsState: StateFlow<TvLyricsState> = combine(
        player.currentSong.distinctUntilChangedBy { it?.videoId },
        _lyricsOverrideForTest,
    ) { song, testOverride -> song to testOverride }
        .flatMapLatest { (song, testOverride) ->
            if (testOverride != null) flowOf(testOverride)
            else if (song == null) flowOf(TvLyricsState.NotFound)
            else flow {
                emit(TvLyricsState.Loading)
                // Wait for this song's own stream duration (never another song's leftover durationMs).
                val length = withTimeoutOrNull(8_000) {
                    player.durationOf.first { (id, ms) -> id == song.videoId && ms > 0 }.second
                } ?: (song.durationMillis().takeIf { it > 0 } ?: 0L)
                LyricsRepository.lyricsUpdates(song.videoId, song.title, song.artist, length, song.albumName).collect { found ->
                    emit(if (found != null) TvLyricsState.Found(found) else TvLyricsState.NotFound)
                }
            }.catch { emit(TvLyricsState.NotFound) }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), TvLyricsState.Loading)

    /** The words of the playing song, once found: synced when a source has them in time. */
    val lyrics: StateFlow<Lyrics?> = lyricsState
        .map { (it as? TvLyricsState.Found)?.lyrics }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    private val _lyricsColumnOpen = MutableStateFlow(false)
    /**
     * Whether the 2-column lyrics layout should currently be open:
     * starts centered (`false`) until lyrics are found (`true`), holds its
     * current state while searching for the next song, and collapses back to
     * centered (`false`) once a lookup finishes without lyrics (or when lyrics
     * are disabled for the session).
     */
    val lyricsColumnOpen: StateFlow<Boolean> = _lyricsColumnOpen.asStateFlow()

    private val _musicVideoSessionOverride = MutableStateFlow<Boolean?>(null)
    /**
     * Whether the TV player stays in Music Video view for the current app session:
     * defaults to [AppSettings.ui]'s `tvPlayerMusicVideoByDefault`, overridable per
     * session from the player without altering the permanent setting.
     */
    val musicVideoEnabledInSession: StateFlow<Boolean> = combine(
        _musicVideoSessionOverride,
        AppSettings.ui.map { it.tvPlayerMusicVideoByDefault }.distinctUntilChanged(),
    ) { override, defaultEnabled -> override ?: defaultEnabled }
        .stateIn(viewModelScope, SharingStarted.Eagerly, AppSettings.ui.value.tvPlayerMusicVideoByDefault)

    private val _musicVideoOverrideForTest = MutableStateFlow<TvVideoState?>(null)
    private val _musicVideoAttempt = MutableStateFlow<Pair<String, Int>?>(null)
    private val _musicVideoExhausted = MutableStateFlow<String?>(null)

    /** Stream lookup state for Music Video view; remains [TvVideoState.Idle] while disabled. */
    val musicVideoState: StateFlow<TvVideoState> = combine(
        player.currentSong.distinctUntilChangedBy { it?.videoId },
        musicVideoEnabledInSession,
        _musicVideoOverrideForTest,
        _musicVideoAttempt,
        _musicVideoExhausted,
    ) { song, enabled, testOverride, attempt, exhausted ->
        arrayOf(song, enabled, testOverride, attempt, exhausted)
    }
        .flatMapLatest { values ->
            val song = values[0] as? Song
            val enabled = values[1] as Boolean
            val testOverride = values[2] as? TvVideoState
            @Suppress("UNCHECKED_CAST")
            val attempt = values[3] as? Pair<String, Int>
            val exhausted = values[4] as? String
            val retryCount = if (song != null && attempt?.first == song.videoId) attempt.second else 0
            when {
                testOverride != null -> flowOf(testOverride)
                !enabled || song == null -> flowOf(TvVideoState.Idle)
                exhausted == song.videoId -> flowOf(TvVideoState.Unavailable(song.videoId))
                else -> flow {
                    emit(TvVideoState.Loading(song.videoId))
                    val stream = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                        com.opentune.data.innertube.StreamResolver.resolveMusicVideo(song.videoId)
                    }
                    com.opentune.data.TrackLog.d(
                        "TvPlayer",
                        "musicVideo resolve song=${song.videoId} attempt=$retryCount -> " +
                            if (stream != null) "${stream.width}x${stream.height} (${stream.mimeType})" else "null",
                    )
                    emit(
                        if (stream != null) TvVideoState.Ready(song.videoId, stream)
                        else TvVideoState.Unavailable(song.videoId),
                    )
                }.catch { e ->
                    com.opentune.data.TrackLog.e("TvPlayer", "musicVideo resolve failed for ${song.videoId}", e)
                    emit(TvVideoState.Unavailable(song.videoId))
                }
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), TvVideoState.Idle)

    private val playbackArtwork = PlaybackArtwork()

    /** High-resolution cover artwork for the playing track, upgraded via AlbumCovers when available. */
    val artworkUrl: StateFlow<String?> = player.currentSong
        .distinctUntilChangedBy { it?.videoId }
        .flatMapLatest { song ->
            if (song == null) {
                playbackArtwork.clear()
                flowOf(null)
            } else flow {
                val cached = AlbumCovers.cached(song)
                val initial = playbackArtwork.choose(song, cached).highResArtwork()
                emit(ArtworkUrls.resolveHighRes(initial) ?: initial)
                val length = withTimeoutOrNull(4_000) { player.durationMs.first { it > 0 } } ?: 0L
                val better = AlbumCovers.coverFor(song, length)
                if (better != null) {
                    val upgraded = playbackArtwork.choose(song, better).highResArtwork()
                    emit(ArtworkUrls.resolveHighRes(upgraded) ?: upgraded)
                }
            }.catch { emit(song.thumbnailUrl.highResArtwork()) }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    /** Apple Music animated album cover for the playing track, when enabled and matched. */
    val motionArt: StateFlow<com.opentune.data.covers.AppleMotionArt.Motion?> = combine(
        player.currentSong.distinctUntilChangedBy { it?.videoId },
        AppSettings.ui.map { it.animatedCovers && !it.reduceAnimation }.distinctUntilChanged(),
    ) { song, enabled -> song to enabled }
        .flatMapLatest { (song, enabled) ->
            if (!enabled || song == null || !AlbumCovers.wants(song)) {
                flowOf(null)
            } else {
                flow {
                    emit(null)
                    val length = withTimeoutOrNull(20_000) {
                        player.durationOf.first { (id, ms) -> id == song.videoId && ms > 0 }.second
                    } ?: song.durationMillis().takeIf { it > 0 } ?: 0L
                    if (length > 0) {
                        emit(com.opentune.data.covers.AppleMotionArt.forSong(song, length))
                    }
                }.catch { emit(null) }
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), null)

    init {
        viewModelScope.launch {
            combine(lyricsState, lyricsEnabledInSession) { st, enabled -> st to enabled }
                .collect { (st, enabled) ->
                    if (!enabled) {
                        _lyricsColumnOpen.value = false
                    } else when (st) {
                        is TvLyricsState.Found -> _lyricsColumnOpen.value = true
                        is TvLyricsState.NotFound -> _lyricsColumnOpen.value = false
                        is TvLyricsState.Loading -> Unit // Keep prior column state while searching.
                    }
                }
        }
        if (connectNow) {
            com.opentune.data.cloud.CloudConnect.attachPlayer(player)
            com.opentune.data.cloud.CloudSync.onRestoreLastPlayback = { session ->
                viewModelScope.launch {
                    withTimeoutOrNull(8_000) { player.connected.first { it } }
                    if (!com.opentune.data.cloud.CloudConnect.hasPendingIncomingPlayback() &&
                        !player.isPlaying.value && !player.playWhenReady.value
                    ) {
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
                com.opentune.data.cloud.CloudSync.state.value.lastPlayback?.let { session ->
                    val localUpdatedAt = com.opentune.playback.QueueStore.load()?.updatedAt ?: 0L
                    if (!com.opentune.data.cloud.CloudConnect.hasPendingIncomingPlayback() &&
                        !player.isPlaying.value && !player.playWhenReady.value && session.updatedAt >= localUpdatedAt
                    ) {
                        player.loadPausedQueue(
                            songs = session.songs,
                            startIndex = session.index,
                            startPositionMs = session.positionSec * 1000L,
                        )
                    }
                }
            }
        }
        viewModelScope.launch {
            player.currentSong.distinctUntilChangedBy { it?.videoId }.collect {
                _musicVideoAttempt.value = null
                _musicVideoExhausted.value = null
            }
        }
        viewModelScope.launch {
            while (true) {
                _position.value = player.currentPositionMs()
                delay(if (player.isPlaying.value) POSITION_TICK_MS else IDLE_TICK_MS)
            }
        }
    }

    fun currentPositionMs(): Long = player.currentPositionMs()

    fun setSessionLyricsEnabled(enabled: Boolean) {
        _lyricsSessionOverride.value = enabled
    }

    fun toggleSessionLyrics() {
        _lyricsSessionOverride.value = !lyricsEnabledInSession.value
    }

    fun resetSessionLyricsOverride() {
        _lyricsSessionOverride.value = null
    }

    internal fun setLyricsStateForTest(state: TvLyricsState?) {
        _lyricsOverrideForTest.value = state
    }

    fun setSessionMusicVideoEnabled(enabled: Boolean) {
        _musicVideoSessionOverride.value = enabled
    }

    fun toggleSessionMusicVideo() {
        _musicVideoSessionOverride.value = !musicVideoEnabledInSession.value
    }

    fun resetSessionMusicVideoOverride() {
        _musicVideoSessionOverride.value = null
    }

    fun onMusicVideoPlaybackError(songId: String, streamUrl: String, httpCode: Int?, reason: String) {
        com.opentune.data.TrackLog.w(
            "TvPlayer",
            "musicVideo playback failed for $songId (http=$httpCode, reason=$reason); standing down URL",
        )
        if (httpCode != null) {
            com.opentune.data.innertube.StreamResolver.onPlaybackRefused(streamUrl, httpCode)
        }
        com.opentune.data.innertube.StreamResolver.standDownVideoUrl(streamUrl)
        val currentAttempt = _musicVideoAttempt.value
        val nextCount = if (currentAttempt?.first == songId) currentAttempt.second + 1 else 1
        if (nextCount > 1) {
            _musicVideoExhausted.value = songId
        } else {
            _musicVideoAttempt.value = songId to nextCount
        }
    }

    internal fun setMusicVideoStateForTest(state: TvVideoState?) {
        _musicVideoOverrideForTest.value = state
    }

    internal fun setPlayingForTest(playing: Boolean?) {
        _playingOverrideForTest.value = playing
    }

    fun play(song: Song, source: String? = null) { _seeks.value++; player.play(song, source) }
    fun playAll(songs: List<Song>, index: Int = 0, shuffle: Boolean = false, source: String? = null) {
        _seeks.value++
        player.playAll(songs, index, shuffle, source)
    }
    fun togglePlayPause() {
        val override = _playingOverrideForTest.value
        if (override != null) _playingOverrideForTest.value = !override
        else player.togglePlayPause()
    }
    fun skipNext() { _seeks.value++; player.skipNext() }
    fun skipPrevious() { _seeks.value++; player.skipPrevious() }
    fun seekTo(ms: Long) { _seeks.value++; player.seekTo(ms); _position.value = ms }
    /** Moves by [deltaMs] within the song, kept inside it. */
    fun seekBy(deltaMs: Long) {
        val length = player.durationMs.value
        val to = (player.currentPositionMs() + deltaMs).coerceAtLeast(0L)
        val clamped = if (length > 0) to.coerceAtMost(length) else to
        seekTo(clamped)
    }
    fun toggleShuffle() = player.toggleShuffle()
    fun cycleRepeat() = player.cycleRepeatMode()
    fun playQueueItem(index: Int) { _seeks.value++; player.playQueueItem(index) }
    fun removeQueueItem(index: Int) = player.removeQueueItem(index)
    fun playNext(song: Song) = player.playNext(song)
    fun addToQueue(song: Song) = player.addToQueue(song)

    fun isLiked(videoId: String): Boolean = LibraryStore.isLiked(videoId)
    fun toggleLike(song: Song) = LibraryStore.setLiked(song, !LibraryStore.isLiked(song.videoId))

    override fun onCleared() {
        player.disconnect()
        super.onCleared()
    }

    companion object {
        private const val POSITION_TICK_MS = 200L
        private const val IDLE_TICK_MS = 600L
        private const val LOSSLESS_MIN_KBPS = 700
        private val LOSSLESS_CODECS = listOf("FLAC", "ALAC", "WAV", "AIFF", "DSD", "WavPack", "APE")

        /** "Dolby Atmos · 48 kHz · 768 kbps": what the sound is, in one line; empty until known. */
        fun formatLine(info: AudioFormatInfo?, measured: Int? = MeasuredBitrate.kbps.value): String {
            if (info == null) return ""
            val kbps = bestKbps(info, measured, null)
            return listOfNotNull(
                dolbyName(info) ?: info.codec?.uppercase(),
                info.sampleRateHz?.let { hz -> if (hz % 1000 == 0) "${hz / 1000} kHz" else "%.1f kHz".format(hz / 1000.0) },
                info.bitDepth?.let { "$it-bit" },
                kbps?.let { "$it kbps" },
            ).joinToString(" · ")
        }

        /**
         * Web-parity quality tier for the TV player: "Good Quality", "High Quality",
         * "Lossless", "Hi-Res Lossless", or Dolby format when playing Dolby audio.
         */
        fun qualityBadge(
            info: AudioFormatInfo?,
            source: NerdStats.Source? = null,
            upgrading: Boolean = false,
            measured: Int? = MeasuredBitrate.kbps.value,
            directOutput: Boolean = false,
        ): TvQualityBadge? {
            dolbyName(info)?.let { dolby ->
                val layout = when (info?.channels) {
                    6 -> "5.1"
                    8 -> "7.1"
                    10 -> "7.1.2"
                    12 -> "7.1.4"
                    16 -> "9.1.6"
                    else -> null
                }
                return TvQualityBadge(
                    text = layout ?: "",
                    lossless = false,
                    dolby = dolby,
                    directOutput = directOutput,
                )
            }
            val effectiveSource = source?.takeUnless { it.provider.startsWith("Checking highest") }
            if (info == null && effectiveSource == null) {
                return if (upgrading) TvQualityBadge("Upgrading quality", lossless = false, directOutput = directOutput) else null
            }
            val codec = info?.codec.orEmpty()
            val kbps = bestKbps(info, measured, effectiveSource?.kbps) ?: 0
            val lossless = LOSSLESS_CODECS.any { codec.contains(it, ignoreCase = true) } || kbps >= LOSSLESS_MIN_KBPS
            val bits = info?.bitDepth ?: effectiveSource?.bits ?: 0
            val rate = info?.sampleRateHz ?: effectiveSource?.sampleRate ?: 0
            val provider = effectiveSource?.provider.orEmpty()
            val saavn = provider.startsWith("JioSaavn", ignoreCase = true)
            val tier = when {
                lossless && (bits > 16 || rate > 48_000) -> "Hi-Res Lossless"
                lossless -> "Lossless"
                saavn -> "High Quality"
                else -> "Good Quality"
            }
            val text = if (upgrading && !lossless) "$tier · upgrading" else tier
            return TvQualityBadge(text = text, lossless = lossless, directOutput = directOutput)
        }

        /**
         * Resolves the top bar origin label (`("PLAYING ON", device)` or `("PLAYING FROM", source)`),
         * returning null instead of a generic app-name fallback when no source/remote applies.
         */
        fun playingFromHeader(song: Song, remoteDeviceName: String?): Pair<String, String>? {
            remoteDeviceName?.trim()?.takeIf { it.isNotEmpty() }?.let { device ->
                return "PLAYING ON" to device
            }
            val source = song.playbackSource?.takeIf { it.isNotBlank() }
                ?: song.radioName?.takeIf { it.isNotBlank() }
                ?: song.queueSource?.takeIf { it.isNotBlank() }
                ?: return null
            return "PLAYING FROM" to source
        }
    }
}
