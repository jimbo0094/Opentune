package com.opentune.tv

import android.graphics.Bitmap
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.view.TextureView
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.opentune.data.cloud.CloudConnect
import com.opentune.data.innertube.StreamResolver
import com.opentune.data.library.LibraryStore
import com.opentune.data.model.MAX_ART_PX
import com.opentune.data.model.Song
import com.opentune.playback.VideoPlaybackBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext

private const val VIDEO_HUD_IDLE_MS = 4_500L
private const val VIDEO_FROST_ACTIVE_MS = 55L
private const val VIDEO_FROST_IDLE_MS = 450L
private const val VIDEO_FROST_RADIUS = 4

/**
 * Full-screen TV Music Video mode:
 * - Renders video+audio from [PlaybackService]'s unified ExoPlayer behind frosted glass controls.
 * - Full-width timeline, centered Play/Pause & transport, angled/offset cover upper-left.
 * - Auto-hides HUD while playing; D-pad Up or OK wakes controls cleanly without misfiring a click.
 * - Offers Up Next queue drawer (no lyrics) and a button back to the original TV player view.
 */
@Composable
internal fun TvMusicVideoView(
    nav: TvNav,
    song: Song,
    videoState: TvVideoState,
    sharedTexture: TextureView? = null,
    hostStageExternally: Boolean = false,
) {
    val p = nav.player
    val playing by p.isPlaying.collectAsState()
    val buffering by p.isBuffering.collectAsState()
    val seeks by p.seeks.collectAsState()
    val duration by p.durationMs.collectAsState()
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
    val firstFrameDrawn by p.firstFrameDrawn.collectAsState()

    val playFocus = remember { FocusRequester() }
    val idleSurfaceFocus = remember { FocusRequester() }

    val coverUrl = artUrl ?: song.thumbnailUrl
    val remoteDevice = connect.activeRemoteDevice(localPlaying = playing)
    val originHeader = TvPlayer.playingFromHeader(song, remoteDevice?.deviceName)

    BackHandler(enabled = showQueue) {
        showQueue = false
        wakeTick++
    }
    BackHandler(enabled = !showQueue && controlsVisible) {
        controlsVisible = false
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

    val activeTexture = sharedTexture ?: videoTexture
    val frost = rememberVideoFrostBitmap(
        texture = activeTexture,
        active = true,
        playing = playing,
        drawn = firstFrameDrawn && videoState is TvVideoState.Ready,
    )

    Box(
        Modifier
            .fillMaxSize()
            .onGloballyPositioned { rootSize = it.size }
            .onPreviewKeyEvent { e ->
                if (e.type == KeyEventType.KeyDown && e.key == Key.Escape) {
                    when {
                        showQueue -> {
                            showQueue = false
                            wakeTick++
                        }
                        controlsVisible -> controlsVisible = false
                        else -> if (!nav.back()) nav.goTab(Dest.Home)
                    }
                    return@onPreviewKeyEvent true
                }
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
        if (!hostStageExternally) {
            LaunchedEffect(videoState is TvVideoState.Ready) {
                if (videoState !is TvVideoState.Ready) {
                    videoTexture = null
                }
            }

            when (videoState) {
                is TvVideoState.Ready -> {
                    TvMusicVideoStage(
                        stream = videoState.stream,
                        onTextureView = { videoTexture = it },
                    )
                }
                else -> Unit
            }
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
                        .padding(top = 74.dp, bottom = 184.dp, end = TvSafe.Horizontal)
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
            }
        }

        // Bottom inset floating dock: separated from TV edges on all sides, with stationary large
        // artwork on the left while the frosted bar shrinks smoothly down to a compact title strip.
        val coverSize = 138.dp
        val coverStartInset = 18.dp
        val coverGap = 18.dp
        val symSideInset = coverStartInset + coverSize + coverGap
        val textEndInset by animateDpAsState(
            targetValue = if (controlsVisible) symSideInset else 24.dp,
            animationSpec = tween(260),
            label = "videoTitleEndInset",
        )

        Box(
            Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(horizontal = TvSafe.Horizontal, vertical = 20.dp),
        ) {
            FrostedVideoPanel(
                frost = frost,
                rootSize = rootSize,
                shape = RoundedCornerShape(22.dp),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth(),
            ) {
                Box(Modifier.fillMaxWidth()) {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(vertical = 10.dp),
                    ) {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .padding(start = symSideInset, end = textEndInset),
                        ) {
                            Text(
                                song.title,
                                style = MaterialTheme.typography.titleLarge.copy(
                                    fontSize = 15.sp,
                                    lineHeight = 19.sp,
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

                        AnimatedVisibility(
                            visible = controlsVisible,
                            enter = fadeIn(tween(240)) + expandVertically(tween(260), expandFrom = Alignment.Top),
                            exit = fadeOut(tween(220)) + shrinkVertically(tween(260), shrinkTowards = Alignment.Top),
                        ) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = symSideInset)
                                    .testTag("video_timeline_slot"),
                            ) {
                                Spacer(Modifier.height(4.dp))
                                SeekBar(
                                    positionFlow = p.position,
                                    livePositionMs = p::currentPositionMs,
                                    duration = duration,
                                    playing = playing && !buffering,
                                    wavy = true,
                                    quality = null,
                                    seeks = seeks,
                                    trackHeight = 20.dp,
                                    onSeekBy = p::seekBy,
                                    onSeekTo = p::seekTo,
                                )
                                Spacer(Modifier.height(2.dp))
                                Row(
                                    Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterHorizontally),
                                ) {
                                    PlayerGlyphButton(
                                        icon = Icons.Rounded.Shuffle,
                                        description = "Shuffle",
                                        onClick = p::toggleShuffle,
                                        active = shuffle,
                                        showActiveDot = true,
                                        size = 34.dp,
                                        iconFraction = 0.56f,
                                    )
                                    PlayerGlyphButton(
                                        icon = Icons.Rounded.SkipPrevious,
                                        description = "Previous",
                                        onClick = p::skipPrevious,
                                        inactiveTint = Color.White.copy(alpha = 0.9f),
                                        size = 38.dp,
                                        iconFraction = 0.66f,
                                    )
                                    MorphPlayButton(
                                        playing = playing,
                                        buffering = buffering,
                                        onClick = p::togglePlayPause,
                                        size = 44.dp,
                                        focusRequester = playFocus,
                                    )
                                    PlayerGlyphButton(
                                        icon = Icons.Rounded.SkipNext,
                                        description = "Next",
                                        onClick = p::skipNext,
                                        inactiveTint = Color.White.copy(alpha = 0.9f),
                                        size = 38.dp,
                                        iconFraction = 0.66f,
                                    )
                                    PlayerGlyphButton(
                                        icon = if (repeat == REPEAT_ONE) Icons.Rounded.RepeatOne else Icons.Rounded.Repeat,
                                        description = "Repeat",
                                        onClick = p::cycleRepeat,
                                        active = repeat != REPEAT_OFF,
                                        showActiveDot = true,
                                        size = 34.dp,
                                        iconFraction = 0.56f,
                                    )
                                }
                            }
                        }
                    }

                    androidx.compose.animation.AnimatedVisibility(
                        visible = controlsVisible,
                        enter = fadeIn(tween(200)),
                        exit = fadeOut(tween(180)),
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(top = 10.dp, end = 20.dp),
                    ) {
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

                    androidx.compose.animation.AnimatedVisibility(
                        visible = controlsVisible,
                        enter = fadeIn(tween(200)),
                        exit = fadeOut(tween(180)),
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(bottom = 12.dp, end = 20.dp),
                    ) {
                        Row(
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

            val coverShape = RoundedCornerShape(14.dp)
            Cover(
                url = coverUrl,
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(start = coverStartInset, bottom = 12.dp)
                    .size(coverSize)
                    .testTag("video_dock_cover")
                    .shadow(22.dp, coverShape, ambientColor = Color.Black, spotColor = Color.Black)
                    .clip(coverShape),
                shape = coverShape,
                targetPx = MAX_ART_PX,
            )
        }
    }
}

@Composable
internal fun VideoStatusPill(text: String, loading: Boolean) {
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
 * Renders frames from [PlaybackService]'s unified video+audio ExoPlayer onto a hardware [android.view.SurfaceView]
 * so 4K Android TVs output true native 3840x2160 video via the HWC overlay plane (bypassing the 1080p UI layer).
 */
@Composable
internal fun TvMusicVideoStage(
    stream: StreamResolver.VideoStream,
    onTextureView: (TextureView?) -> Unit = {},
    visible: Boolean = true,
    modifier: Modifier = Modifier,
) {
    var attachedView by remember { mutableStateOf<android.view.SurfaceView?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            attachedView?.let(VideoPlaybackBridge::detachSurfaceView)
            onTextureView(null)
        }
    }

    val aspect = remember(stream) {
        (stream.width.toFloat() / stream.height.coerceAtLeast(1)).coerceIn(1.2f, 3.2f)
    }

    Box(
        modifier = if (visible) {
            modifier
                .fillMaxSize()
                .background(Color.Black)
        } else {
            // Keep a 1dp off-focus hardware Surface alive while pre-buffering frame 1 behind the audio view
            // without punching a hole through TvAudioPlayerView before showVideo flips true.
            modifier.size(1.dp)
        },
        contentAlignment = Alignment.Center,
    ) {
        AndroidView(
            factory = { ctx ->
                android.view.SurfaceView(ctx).also { sv ->
                    attachedView = sv
                    VideoPlaybackBridge.attachSurfaceView(sv)
                    onTextureView(null)
                }
            },
            update = { sv ->
                if (attachedView !== sv) {
                    attachedView?.let(VideoPlaybackBridge::detachSurfaceView)
                    attachedView = sv
                }
                VideoPlaybackBridge.attachSurfaceView(sv)
            },
            modifier = if (visible) Modifier.aspectRatio(aspect) else Modifier.size(1.dp),
        )
    }
}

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

    val bmp = frost.bitmap
    Box(
        modifier
            .onGloballyPositioned { coords -> bounds = coords.boundsInRoot() }
            .clip(shape)
            .background(Color(0xFF0B0D13).copy(alpha = if (bmp != null) 0.56f else 0.72f), shape),
    ) {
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
        // Frosted glass film + delicate top sheen (fades to transparent so no bottom line shows).
        Box(
            Modifier
                .matchParentSize()
                .background(
                    Brush.verticalGradient(
                        0f to Color.White.copy(alpha = 0.14f),
                        0.18f to Color.White.copy(alpha = 0.05f),
                        1f to Color(0xFF0A0C12).copy(alpha = 0.56f),
                    ),
                )
                .border(
                    width = 1.dp,
                    brush = Brush.verticalGradient(
                        0f to Color.White.copy(alpha = 0.24f),
                        0.45f to Color.White.copy(alpha = 0.05f),
                        1f to Color.Transparent,
                    ),
                    shape = shape,
                ),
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
