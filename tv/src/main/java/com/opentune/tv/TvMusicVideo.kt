package com.opentune.tv

import android.graphics.Bitmap
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.view.TextureView
import androidx.activity.compose.BackHandler
import androidx.annotation.OptIn
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.QueueMusic
import androidx.compose.material.icons.rounded.Album
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Favorite
import androidx.compose.material.icons.rounded.FavoriteBorder
import androidx.compose.material.icons.rounded.Repeat
import androidx.compose.material.icons.rounded.RepeatOne
import androidx.compose.material.icons.rounded.Shuffle
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.BlurredEdgeTreatment
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Rect as ComposeRect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.opentune.data.TrackLog
import com.opentune.data.cloud.CloudConnect
import com.opentune.data.innertube.StreamResolver
import com.opentune.data.library.LibraryStore
import com.opentune.data.model.MAX_ART_PX
import com.opentune.data.model.ROW_ART_PX
import com.opentune.data.model.Song
import com.opentune.playback.BitPerfectUsb
import com.opentune.playback.MeasuredBitrate
import com.opentune.playback.VideoStreamSources
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.math.abs

private const val VIDEO_HUD_IDLE_MS = 4_500L
private const val VIDEO_FIRST_FRAME_TIMEOUT_MS = 12_000L
private const val VIDEO_SYNC_INTERVAL_MS = 250L
private const val VIDEO_SEEK_DRIFT_MS = 450L
private const val VIDEO_IGNORE_DRIFT_MS = 45L
private const val VIDEO_FROST_ACTIVE_MS = 55L
private const val VIDEO_FROST_IDLE_MS = 450L
private const val VIDEO_FROST_RADIUS = 4

/**
 * Full-screen TV Music Video mode:
 * - Plays a muted, clock-synced widescreen stream behind frosted glass controls.
 * - Full-width timeline, centered Play/Pause & transport, angled/offset cover upper-left.
 * - Auto-hides HUD while playing; D-pad Up or OK wakes controls cleanly without misfiring a click.
 * - Offers Up Next queue drawer (no lyrics) and a button back to the original TV player view.
 */
@Composable
internal fun TvMusicVideoView(
    nav: TvNav,
    song: Song,
    videoState: TvVideoState,
) {
    val p = nav.player
    val playing by p.isPlaying.collectAsState()
    val buffering by p.isBuffering.collectAsState()
    val seeks by p.seeks.collectAsState()
    val duration by p.durationMs.collectAsState()
    val format by p.format.collectAsState()
    val playbackSource by p.playbackSource.collectAsState()
    val upgradingId by p.upgradingQuality.collectAsState()
    val bitPerfectStatus by p.bitPerfectStatus.collectAsState()
    val measured by MeasuredBitrate.kbps.collectAsState()
    val connect by CloudConnect.state.collectAsState()
    val shuffle by p.shuffle.collectAsState()
    val repeat by p.repeat.collectAsState()
    val artUrl by p.artworkUrl.collectAsState()
    val likedList by LibraryStore.liked.collectAsState()
    val liked = remember(likedList, song.videoId) { likedList.any { it.videoId == song.videoId } }

    var showQueue by remember { mutableStateOf(false) }
    var controlsVisible by remember { mutableStateOf(true) }
    var wakeTick by remember { mutableIntStateOf(0) }
    var suppressWakeKeyUp by remember { mutableStateOf<Key?>(null) }
    var videoTexture by remember { mutableStateOf<TextureView?>(null) }
    var rootSize by remember { mutableStateOf(IntSize.Zero) }
    var firstFrameDrawn by remember { mutableStateOf(false) }

    val playFocus = remember { FocusRequester() }
    val idleSurfaceFocus = remember { FocusRequester() }

    val coverUrl = artUrl ?: song.thumbnailUrl
    val remoteDevice = connect.activeRemoteDevice(localPlaying = playing)
    val originHeader = TvPlayer.playingFromHeader(song, remoteDevice?.deviceName)

    BackHandler(enabled = showQueue) {
        showQueue = false
        wakeTick++
    }

    // Wake HUD gently if paused or when entering a song that has no music video.
    LaunchedEffect(playing, videoState) {
        if (!playing || videoState is TvVideoState.Unavailable) {
            controlsVisible = true
        }
    }

    // Auto-hide controls while playing and browsing Up Next isn't open.
    LaunchedEffect(controlsVisible, playing, showQueue, wakeTick, videoState) {
        if (controlsVisible && playing && !showQueue && videoState !is TvVideoState.Unavailable) {
            delay(VIDEO_HUD_IDLE_MS)
            controlsVisible = false
        }
    }

    // Keep D-pad focus deterministic: on Play/Pause when HUD opens, on the root sink when hidden.
    LaunchedEffect(controlsVisible) {
        withFrameNanos { }
        if (controlsVisible) {
            runCatching { playFocus.requestFocus() }
        } else {
            runCatching { idleSurfaceFocus.requestFocus() }
        }
    }

    val frost = rememberVideoFrostBitmap(
        texture = videoTexture,
        active = controlsVisible || showQueue,
        playing = playing,
        drawn = firstFrameDrawn && videoState is TvVideoState.Ready,
    )

    Box(
        Modifier
            .fillMaxSize()
            .onGloballyPositioned { rootSize = it.size }
            .onPreviewKeyEvent { e ->
                if (mediaKey(e, p, SEEK_STEP_MS)) {
                    controlsVisible = true
                    wakeTick++
                    return@onPreviewKeyEvent true
                }
                val key = e.key
                if (e.type == KeyEventType.KeyUp && suppressWakeKeyUp == key) {
                    suppressWakeKeyUp = null
                    return@onPreviewKeyEvent true
                }
                if (!controlsVisible) {
                    if (e.type == KeyEventType.KeyDown) {
                        when (key) {
                            Key.DirectionUp, Key.DirectionCenter, Key.Enter, Key.NumPadEnter -> {
                                suppressWakeKeyUp = key
                                controlsVisible = true
                                wakeTick++
                                return@onPreviewKeyEvent true
                            }
                            Key.DirectionLeft, Key.DirectionRight -> {
                                suppressWakeKeyUp = key
                                p.seekBy(if (key == Key.DirectionLeft) -SEEK_STEP_MS else SEEK_STEP_MS)
                                controlsVisible = true
                                wakeTick++
                                return@onPreviewKeyEvent true
                            }
                            else -> Unit
                        }
                    }
                    return@onPreviewKeyEvent false
                }
                if (e.type == KeyEventType.KeyDown) {
                    wakeTick++
                }
                false
            },
    ) {
        LaunchedEffect((videoState as? TvVideoState.Ready)?.songId, videoState is TvVideoState.Ready) {
            if (videoState !is TvVideoState.Ready) {
                videoTexture = null
            }
            firstFrameDrawn = false
        }

        when (videoState) {
            is TvVideoState.Ready -> {
                TvMusicVideoStage(
                    stream = videoState.stream,
                    player = p,
                    playing = playing,
                    buffering = buffering,
                    seeks = seeks,
                    onFirstFrame = { firstFrameDrawn = true },
                    onTextureView = { videoTexture = it },
                    onVideoError = { httpCode, reason ->
                        p.onMusicVideoPlaybackError(song.videoId, videoState.stream.url, httpCode, reason)
                    },
                )
            }
            else -> Unit
        }

        // Keep TextureView active beneath an opaque-while-ready cover veil so Android always
        // attaches SurfaceTexture on frame 1 and never flashes solid black before decoding starts.
        AnimatedVisibility(
            visible = videoState !is TvVideoState.Ready || !firstFrameDrawn,
            enter = fadeIn(tween(180)),
            exit = fadeOut(tween(360)),
            modifier = Modifier.fillMaxSize(),
        ) {
            Box(
                Modifier
                    .fillMaxSize()
                    .background(if (videoState is TvVideoState.Ready) TvColors.Background else Color.Transparent),
                contentAlignment = Alignment.Center,
            ) {
                Cover(
                    url = coverUrl,
                    modifier = Modifier.size(300.dp).shadow(28.dp, RoundedCornerShape(20.dp)),
                    shape = RoundedCornerShape(20.dp),
                    targetPx = MAX_ART_PX,
                )
            }
        }

        // Focus sink while controls are hidden so remote Up / OK / Left / Right events arrive reliably.
        Box(
            Modifier
                .fillMaxSize()
                .testTag("video_idle_surface")
                .focusRequester(idleSurfaceFocus)
                .focusable(enabled = !controlsVisible),
        )

        AnimatedVisibility(
            visible = controlsVisible,
            enter = fadeIn(tween(240)),
            exit = fadeOut(tween(320)),
            modifier = Modifier.fillMaxSize(),
        ) {
            Box(Modifier.fillMaxSize()) {
                // Top bar scrim + close button + origin / status pill.
                Row(
                    Modifier
                        .fillMaxWidth()
                        .align(Alignment.TopCenter)
                        .background(
                            Brush.verticalGradient(
                                0f to Color.Black.copy(alpha = 0.65f),
                                1f to Color.Transparent,
                            ),
                        )
                        .padding(horizontal = TvSafe.Horizontal, vertical = 18.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    PlayerGlyphButton(
                        icon = Icons.Rounded.Close,
                        description = "Close player",
                        onClick = { if (!nav.back()) nav.goTab(Dest.Home) },
                        size = 38.dp,
                        iconFraction = 0.62f,
                    )
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                        when {
                            videoState is TvVideoState.Loading -> VideoStatusPill("Loading music video…", loading = true)
                            videoState is TvVideoState.Ready && !firstFrameDrawn -> VideoStatusPill("Buffering music video…", loading = true)
                            videoState is TvVideoState.Unavailable -> VideoStatusPill("No music video available for this song", loading = false)
                            else -> if (originHeader != null) {
                                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                    Text(
                                        originHeader.first,
                                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp, letterSpacing = 1.6.sp),
                                        color = Color.White.copy(alpha = 0.68f),
                                    )
                                    Text(
                                        originHeader.second,
                                        style = MaterialTheme.typography.labelLarge.copy(fontSize = 15.sp, fontWeight = FontWeight.Bold),
                                        color = Color.White.copy(alpha = 0.94f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                    Spacer(Modifier.size(38.dp))
                }

                // Optional frosted Up Next queue panel in Video Mode (no Lyrics in Video Mode).
                AnimatedVisibility(
                    visible = showQueue,
                    enter = fadeIn(tween(220)) + slideInVertically(tween(240)) { it / 6 },
                    exit = fadeOut(tween(180)) + slideOutVertically(tween(200)) { it / 6 },
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = 74.dp, bottom = 248.dp, end = TvSafe.Horizontal)
                        .width(390.dp),
                ) {
                    FrostedVideoPanel(
                        frost = frost,
                        rootSize = rootSize,
                        shape = RoundedCornerShape(22.dp),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        Column(Modifier.fillMaxSize().padding(18.dp)) {
                            Text(
                                "Up Next",
                                style = MaterialTheme.typography.titleMedium.copy(fontSize = 17.sp, fontWeight = FontWeight.SemiBold),
                                color = Color.White,
                                modifier = Modifier.padding(bottom = 10.dp),
                            )
                            Box(Modifier.weight(1f).fillMaxWidth()) {
                                QueuePane(nav)
                            }
                        }
                    }
                }

                // Bottom frosted glass control deck: offset cover upper-left, full-width timeline, centered transport.
                FrostedVideoPanel(
                    frost = frost,
                    rootSize = rootSize,
                    shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth(),
                ) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = TvSafe.Horizontal, vertical = 18.dp),
                    ) {
                        // Cover positioned diagonally upper-left relative to centered transport, with title/artist/like.
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            val coverShape = RoundedCornerShape(10.dp)
                            Cover(
                                url = coverUrl,
                                modifier = Modifier
                                    .size(66.dp)
                                    .shadow(16.dp, coverShape, ambientColor = Color.Black, spotColor = Color.Black)
                                    .clip(coverShape),
                                shape = coverShape,
                                targetPx = ROW_ART_PX,
                            )
                            Spacer(Modifier.width(14.dp))
                            Column(Modifier.weight(1f)) {
                                Text(
                                    song.title,
                                    style = MaterialTheme.typography.titleLarge.copy(
                                        fontSize = 15.sp,
                                        lineHeight = 20.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    ),
                                    color = Color.White,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val credit = listOfNotNull(
                                    song.artist.takeIf { it.isNotBlank() },
                                    song.albumName?.takeIf { it.isNotBlank() },
                                ).joinToString(" — ")
                                Text(
                                    credit,
                                    style = MaterialTheme.typography.bodyMedium.copy(
                                        fontSize = 12.5.sp,
                                        lineHeight = 16.sp,
                                    ),
                                    color = Color.White.copy(alpha = 0.76f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Spacer(Modifier.width(10.dp))
                            PlayerGlyphButton(
                                icon = if (liked) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                                description = "Like",
                                onClick = { p.toggleLike(song) },
                                active = liked,
                                activeTint = TvColors.Like,
                                focusTint = if (liked) Color(0xFFFF8AA0) else TvColors.Accent,
                                size = 36.dp,
                                iconFraction = 0.56f,
                            )
                        }

                        Spacer(Modifier.height(10.dp))

                        val songSource = playbackSource?.takeIf { it.mediaId == null || it.mediaId == song.videoId }
                        val quality = TvPlayer.qualityBadge(
                            info = format,
                            source = songSource,
                            upgrading = upgradingId == song.videoId,
                            measured = measured,
                            directOutput = bitPerfectStatus is BitPerfectUsb.Status.Active,
                        )
                        SeekBar(
                            positionFlow = p.position,
                            livePositionMs = p::currentPositionMs,
                            duration = duration,
                            playing = playing && !buffering,
                            wavy = true,
                            quality = quality,
                            seeks = seeks,
                            onSeekBy = p::seekBy,
                            onSeekTo = p::seekTo,
                        )

                        Spacer(Modifier.height(6.dp))

                        Box(Modifier.fillMaxWidth()) {
                            // Centered transport controls (Shuffle, Previous, Play/Pause, Next, Repeat).
                            Row(
                                Modifier.align(Alignment.Center),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(18.dp),
                            ) {
                                PlayerGlyphButton(
                                    icon = Icons.Rounded.Shuffle,
                                    description = "Shuffle",
                                    onClick = p::toggleShuffle,
                                    active = shuffle,
                                    showActiveDot = true,
                                    size = 38.dp,
                                    iconFraction = 0.56f,
                                )
                                PlayerGlyphButton(
                                    icon = Icons.Rounded.SkipPrevious,
                                    description = "Previous",
                                    onClick = p::skipPrevious,
                                    inactiveTint = Color.White.copy(alpha = 0.9f),
                                    size = 44.dp,
                                    iconFraction = 0.66f,
                                )
                                MorphPlayButton(
                                    playing = playing,
                                    buffering = buffering,
                                    onClick = p::togglePlayPause,
                                    size = 62.dp,
                                    focusRequester = playFocus,
                                )
                                PlayerGlyphButton(
                                    icon = Icons.Rounded.SkipNext,
                                    description = "Next",
                                    onClick = p::skipNext,
                                    inactiveTint = Color.White.copy(alpha = 0.9f),
                                    size = 44.dp,
                                    iconFraction = 0.66f,
                                )
                                PlayerGlyphButton(
                                    icon = if (repeat == REPEAT_ONE) Icons.Rounded.RepeatOne else Icons.Rounded.Repeat,
                                    description = "Repeat",
                                    onClick = p::cycleRepeat,
                                    active = repeat != REPEAT_OFF,
                                    showActiveDot = true,
                                    size = 38.dp,
                                    iconFraction = 0.56f,
                                )
                            }

                            // Bottom-right controls: Up Next drawer + return to original player view.
                            Row(
                                Modifier.align(Alignment.CenterEnd),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                PlayerGlyphButton(
                                    icon = Icons.AutoMirrored.Rounded.QueueMusic,
                                    description = "Queue",
                                    onClick = {
                                        showQueue = !showQueue
                                        wakeTick++
                                    },
                                    active = showQueue,
                                    showActiveDot = true,
                                    size = 38.dp,
                                    iconFraction = 0.60f,
                                )
                                PlayerGlyphButton(
                                    icon = Icons.Rounded.Album,
                                    description = "Back to audio player",
                                    onClick = { p.setSessionMusicVideoEnabled(false) },
                                    active = true,
                                    inactiveTint = Color.White.copy(alpha = 0.85f),
                                    size = 38.dp,
                                    iconFraction = 0.60f,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun VideoStatusPill(text: String, loading: Boolean) {
    Row(
        Modifier
            .clip(RoundedCornerShape(50))
            .background(Color.Black.copy(alpha = 0.55f))
            .border(1.dp, Color.White.copy(alpha = 0.16f), RoundedCornerShape(50))
            .padding(horizontal = 14.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(14.dp),
                strokeWidth = 2.dp,
                color = TvColors.Accent,
            )
        }
        Text(
            text,
            style = MaterialTheme.typography.labelMedium.copy(fontSize = 13.sp),
            color = Color.White.copy(alpha = 0.9f),
        )
    }
}

/**
 * Muted, video-only ExoPlayer kept strictly locked to [TvPlayer]'s audio position, play/pause
 * state, and seeks so Hi-Res/Automix playback on the audio service continues untouched.
 */
@OptIn(UnstableApi::class)
@Composable
private fun TvMusicVideoStage(
    stream: StreamResolver.VideoStream,
    player: TvPlayer,
    playing: Boolean,
    buffering: Boolean,
    seeks: Long,
    onFirstFrame: () -> Unit,
    onTextureView: (TextureView?) -> Unit,
    onVideoError: (httpCode: Int?, reason: String) -> Unit,
) {
    val httpStream = remember(stream.url) {
        stream.url.startsWith("http://") || stream.url.startsWith("https://")
    }
    if (!httpStream) return

    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val lifecycleState by lifecycle.currentStateAsState()
    val foreground = lifecycleState.isAtLeast(Lifecycle.State.STARTED)

    var drawn by remember(stream.url) { mutableStateOf(false) }
    var videoSize by remember(stream.url) { mutableStateOf(VideoSize.UNKNOWN) }

    val videoPlayer = remember(context) {
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMsForStreaming(5_000, 25_000, 500, 1_000)
            .setPrioritizeTimeOverSizeThresholds(true)
            .setBackBuffer(10_000, true)
            .build()
        ExoPlayer.Builder(context.applicationContext)
            .setRenderersFactory(DefaultRenderersFactory(context.applicationContext).setEnableDecoderFallback(true))
            .setMediaSourceFactory(DefaultMediaSourceFactory(VideoStreamSources.factory()))
            .setLoadControl(loadControl)
            .build()
            .apply {
                volume = 0f
                repeatMode = Player.REPEAT_MODE_OFF
                trackSelectionParameters = trackSelectionParameters.buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, true)
                    .build()
            }
    }

    var attachedView by remember { mutableStateOf<TextureView?>(null) }

    DisposableEffect(videoPlayer) {
        onDispose {
            attachedView?.let { videoPlayer.clearVideoTextureView(it) }
            onTextureView(null)
            videoPlayer.release()
        }
    }

    DisposableEffect(videoPlayer, stream.url) {
        drawn = false
        var errorReported = false
        val listener = object : Player.Listener {
            override fun onRenderedFirstFrame() {
                drawn = true
                onFirstFrame()
            }

            override fun onVideoSizeChanged(size: VideoSize) {
                videoSize = size
            }

            override fun onPlayerError(error: PlaybackException) {
                if (errorReported) return
                errorReported = true
                val httpError = generateSequence<Throwable>(error) { it.cause }
                    .filterIsInstance<HttpDataSource.InvalidResponseCodeException>()
                    .firstOrNull()
                val detail = buildString {
                    append(error.errorCodeName)
                    if (httpError != null) append(" http=${httpError.responseCode}")
                    error.cause?.message?.let { append(" ($it)") }
                }
                TrackLog.e(
                    "TvMusicVideo",
                    "video error for ${stream.videoId} ${stream.width}x${stream.height} ${stream.mimeType}: $detail",
                    error,
                )
                onVideoError(httpError?.responseCode, detail)
            }
        }
        videoPlayer.addListener(listener)
        val initialPos = clampVideoPosition(player.currentPositionMs(), stream.durationMs)
        val containerMime = stream.mimeType.substringBefore(';').trim().takeIf { it.startsWith("video/") }
        val item = MediaItem.Builder()
            .setUri(stream.url)
            .apply { if (containerMime != null) setMimeType(containerMime) }
            .build()
        videoPlayer.setMediaItem(item)
        videoPlayer.seekTo(initialPos)
        videoPlayer.playWhenReady = playing && !buffering && foreground
        videoPlayer.prepare()
        onDispose {
            videoPlayer.removeListener(listener)
        }
    }

    // Immediate snap on explicit seeks/skips after initial mount.
    var lastHandledSeeks by remember(stream.url) { mutableLongStateOf(seeks) }
    LaunchedEffect(seeks, stream.url) {
        if (seeks == lastHandledSeeks) return@LaunchedEffect
        lastHandledSeeks = seeks
        val target = clampVideoPosition(player.currentPositionMs(), stream.durationMs)
        videoPlayer.seekTo(target)
        videoPlayer.setPlaybackSpeed(1f)
    }

    // Guard against silent CDN stalls or unrenderable streams before the first frame appears.
    LaunchedEffect(stream.url, drawn, playing, buffering, foreground) {
        if (!drawn && playing && !buffering && foreground) {
            delay(VIDEO_FIRST_FRAME_TIMEOUT_MS)
            if (!drawn) {
                TrackLog.w("TvMusicVideo", "first frame timeout after ${VIDEO_FIRST_FRAME_TIMEOUT_MS}ms for ${stream.videoId}")
                onVideoError(null, "first_frame_timeout")
            }
        }
    }

    // Periodic drift tracking & rate nudging while playing.
    LaunchedEffect(stream.url, playing, buffering, foreground, drawn) {
        val shouldPlay = playing && !buffering && foreground
        if (!shouldPlay) {
            videoPlayer.playWhenReady = false
            videoPlayer.setPlaybackSpeed(1f)
            return@LaunchedEffect
        }
        videoPlayer.playWhenReady = true
        while (true) {
            val audioPos = player.currentPositionMs()
            val pastVideoEnd = stream.durationMs > 0L && audioPos >= stream.durationMs - 200L
            if (pastVideoEnd) {
                if (videoPlayer.playWhenReady) videoPlayer.playWhenReady = false
            } else {
                if (!videoPlayer.playWhenReady) videoPlayer.playWhenReady = true
                if (drawn) {
                    val drift = videoPlayer.currentPosition - audioPos
                    when {
                        abs(drift) > VIDEO_SEEK_DRIFT_MS -> {
                            videoPlayer.seekTo(clampVideoPosition(audioPos, stream.durationMs))
                            videoPlayer.setPlaybackSpeed(1f)
                        }
                        abs(drift) > VIDEO_IGNORE_DRIFT_MS -> {
                            val nudge = (1f + (-drift / 1000f)).coerceIn(0.90f, 1.10f)
                            videoPlayer.setPlaybackSpeed(nudge)
                        }
                        else -> videoPlayer.setPlaybackSpeed(1f)
                    }
                }
            }
            delay(VIDEO_SYNC_INTERVAL_MS)
        }
    }

    val aspect = remember(videoSize, stream) {
        if (videoSize.width > 0 && videoSize.height > 0) {
            (videoSize.width * videoSize.pixelWidthHeightRatio / videoSize.height).coerceIn(0.5f, 3.2f)
        } else {
            (stream.width.toFloat() / stream.height.coerceAtLeast(1)).coerceIn(1.2f, 3.2f)
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color.Black),
        contentAlignment = Alignment.Center,
    ) {
        AndroidView(
            factory = { ctx ->
                TextureView(ctx).also { tv ->
                    attachedView = tv
                    videoPlayer.setVideoTextureView(tv)
                    onTextureView(tv)
                }
            },
            modifier = Modifier.aspectRatio(aspect),
        )
    }
}

private fun clampVideoPosition(audioPosMs: Long, videoDurationMs: Long): Long =
    if (videoDurationMs > 300L) audioPosMs.coerceIn(0L, videoDurationMs - 200L)
    else audioPosMs.coerceAtLeast(0L)

private class FrostState(
    val bitmap: Bitmap?,
    val tick: Int,
)

private class TvFrostWork {
    var a = IntArray(0)
    var b = IntArray(0)
}

/**
 * Periodically captures a downscaled frame from [texture] while HUD controls or Up Next
 * are open, softens it off the UI thread with a fast box blur, and triggers frosted draws.
 */
@Composable
private fun rememberVideoFrostBitmap(
    texture: TextureView?,
    active: Boolean,
    playing: Boolean,
    drawn: Boolean,
): FrostState {
    var frame by remember { mutableStateOf<Bitmap?>(null) }
    var tick by remember { mutableIntStateOf(0) }

    LaunchedEffect(texture, active, playing, drawn) {
        if (!active || texture == null || !drawn) {
            if (!drawn) frame = null
            return@LaunchedEffect
        }
        val capture = arrayOfNulls<Bitmap>(2)
        val blurred = arrayOfNulls<Bitmap>(2)
        val work = TvFrostWork()
        var turn = 0
        while (true) {
            if (texture.isAvailable && texture.width > 0 && texture.height > 0) {
                val w = (texture.width / 16).coerceIn(48, 128)
                val h = (texture.height / 16).coerceIn(27, 72)
                val raw = capture[turn]?.takeIf { it.width == w && it.height == h }
                    ?: Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { capture[turn] = it }
                val out = blurred[turn]?.takeIf { it.width == w && it.height == h }
                    ?: Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { blurred[turn] = it }
                val copied = runCatching { texture.getBitmap(raw); true }.getOrDefault(false)
                if (copied) {
                    withContext(Dispatchers.Default) {
                        softenFrostBitmap(raw, out, work)
                    }
                    frame = out
                    tick++
                    turn = 1 - turn
                }
            }
            delay(if (playing) VIDEO_FROST_ACTIVE_MS else VIDEO_FROST_IDLE_MS)
        }
    }
    return FrostState(frame, tick)
}

/** Frosted translucent glass surface revealing blurred live video frames directly behind the panel. */
@Composable
private fun FrostedVideoPanel(
    frost: FrostState,
    rootSize: IntSize,
    shape: Shape,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    var bounds by remember { mutableStateOf(ComposeRect.Zero) }
    val paint = remember { Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG) }
    val blurModifier = remember {
        if (Build.VERSION.SDK_INT >= 31) Modifier.blur(20.dp, BlurredEdgeTreatment.Rectangle) else Modifier
    }

    Box(
        modifier
            .onGloballyPositioned { coords -> bounds = coords.boundsInRoot() }
            .clip(shape)
            .background(Color(0xFF0B0D13).copy(alpha = 0.56f), shape),
    ) {
        val bmp = frost.bitmap
        if (bmp != null && rootSize.width > 0 && rootSize.height > 0 && bounds.width > 0f && bounds.height > 0f) {
            Canvas(Modifier.matchParentSize().then(blurModifier)) {
                frost.tick
                val rw = rootSize.width.toFloat()
                val rh = rootSize.height.toFloat()
                val src = Rect(
                    ((bounds.left / rw).coerceIn(0f, 1f) * bmp.width).toInt().coerceIn(0, bmp.width - 1),
                    ((bounds.top / rh).coerceIn(0f, 1f) * bmp.height).toInt().coerceIn(0, bmp.height - 1),
                    ((bounds.right / rw).coerceIn(0f, 1f) * bmp.width).toInt().coerceIn(1, bmp.width),
                    ((bounds.bottom / rh).coerceIn(0f, 1f) * bmp.height).toInt().coerceIn(1, bmp.height),
                )
                if (src.width() > 0 && src.height() > 0) {
                    drawIntoCanvas { canvas ->
                        canvas.nativeCanvas.drawBitmap(bmp, src, RectF(0f, 0f, size.width, size.height), paint)
                    }
                }
            }
        }
        // Frosted glass film + top edge sheen for depth & crisp readable controls.
        Box(
            Modifier
                .matchParentSize()
                .background(
                    Brush.verticalGradient(
                        0f to Color.White.copy(alpha = 0.14f),
                        0.18f to Color.White.copy(alpha = 0.06f),
                        1f to Color(0xFF0A0C12).copy(alpha = 0.58f),
                    ),
                )
                .border(1.dp, Color.White.copy(alpha = 0.22f), shape),
        )
        content()
    }
}

private fun softenFrostBitmap(srcBmp: Bitmap, dstBmp: Bitmap, work: TvFrostWork) {
    val w = srcBmp.width
    val h = srcBmp.height
    val n = w * h
    if (work.a.size != n) {
        work.a = IntArray(n)
        work.b = IntArray(n)
    }
    srcBmp.getPixels(work.a, 0, w, 0, 0, w, h)
    repeat(3) {
        frostBoxPass(work.a, work.b, w, h, VIDEO_FROST_RADIUS, horizontal = true)
        frostBoxPass(work.b, work.a, w, h, VIDEO_FROST_RADIUS, horizontal = false)
    }
    dstBmp.setPixels(work.a, 0, w, 0, 0, w, h)
}

private fun frostBoxPass(src: IntArray, dst: IntArray, w: Int, h: Int, r: Int, horizontal: Boolean) {
    val lines = if (horizontal) h else w
    val len = if (horizontal) w else h
    val step = if (horizontal) 1 else w
    val size = 2 * r + 1
    for (line in 0 until lines) {
        val base = if (horizontal) line * w else line
        var sr = 0
        var sg = 0
        var sb = 0
        for (k in -r..r) {
            val c = src[base + k.coerceIn(0, len - 1) * step]
            sr += (c shr 16) and 0xFF
            sg += (c shr 8) and 0xFF
            sb += c and 0xFF
        }
        for (i in 0 until len) {
            dst[base + i * step] = (0xFF shl 24) or ((sr / size) shl 16) or ((sg / size) shl 8) or (sb / size)
            val out = src[base + (i - r).coerceIn(0, len - 1) * step]
            val inn = src[base + (i + r + 1).coerceIn(0, len - 1) * step]
            sr += ((inn shr 16) and 0xFF) - ((out shr 16) and 0xFF)
            sg += ((inn shr 8) and 0xFF) - ((out shr 8) and 0xFF)
            sb += (inn and 0xFF) - (out and 0xFF)
        }
    }
}
