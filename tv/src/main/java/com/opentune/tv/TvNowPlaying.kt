package com.opentune.tv

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.QueueMusic
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Favorite
import androidx.compose.material.icons.rounded.FavoriteBorder
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Lyrics
import androidx.compose.material.icons.rounded.OndemandVideo
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Repeat
import androidx.compose.material.icons.rounded.RepeatOne
import androidx.compose.material.icons.rounded.Shuffle
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.opentune.data.cloud.CloudConnect
import com.opentune.data.library.LibraryStore
import com.opentune.data.lyrics.Lyrics
import com.opentune.data.model.MAX_ART_PX
import com.opentune.data.model.Song
import com.opentune.playback.BitPerfectUsb
import com.opentune.playback.MeasuredBitrate
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sin

/** How far the seek bar and the Rewind and Fast-forward keys move. */
internal const val SEEK_STEP_MS = 10_000L

@Composable
fun NowPlayingScreen(nav: TvNav) {
    val song by nav.player.currentSong.collectAsState()
    val current = song
    if (current == null) {
        Column(
            Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Text("Nothing is playing", style = MaterialTheme.typography.headlineMedium)
            Spacer(Modifier.height(10.dp))
            Text("Pick something from Home, Explore or your Library.", style = MaterialTheme.typography.bodyLarge, color = TvColors.TextDim)
            Spacer(Modifier.height(28.dp))
            TvButton("Go to Home", { nav.goTab(Dest.Home) }, primary = true)
        }
    } else {
        PlayerBody(nav, current)
    }
}

@Composable
internal fun PlayerBody(nav: TvNav, song: Song) {
    val p = nav.player
    val musicVideoEnabled by p.musicVideoEnabledInSession.collectAsState()
    val showVideo by p.showMusicVideoPlayer.collectAsState()
    val videoState by p.musicVideoState.collectAsState()
    val stageAlpha by animateFloatAsState(if (showVideo) 1f else 0f, tween(260), label = "videoStageAlpha")
    var sharedTexture by remember { mutableStateOf<android.view.TextureView?>(null) }

    LaunchedEffect(musicVideoEnabled, videoState is TvVideoState.Ready) {
        if (!musicVideoEnabled || videoState !is TvVideoState.Ready) {
            sharedTexture = null
        }
    }

    Box(Modifier.fillMaxSize()) {
        // Pre-attach ExoPlayer's SurfaceView underneath the audio player as soon as a video stream
        // resolves so buffering and frame-1 decode complete before switching into video controls.
        if (musicVideoEnabled && videoState is TvVideoState.Ready) {
            TvMusicVideoStage(
                stream = (videoState as TvVideoState.Ready).stream,
                onTextureView = { sharedTexture = it },
                visible = showVideo,
                modifier = Modifier.graphicsLayer { alpha = stageAlpha },
            )
        }

        AnimatedContent(
            targetState = showVideo,
            transitionSpec = { fadeIn(tween(260)) togetherWith fadeOut(tween(200)) },
            modifier = Modifier.fillMaxSize(),
            label = "tvPlayerViewMode",
        ) { inVideoMode ->
            if (inVideoMode) {
                TvMusicVideoView(
                    nav = nav,
                    song = song,
                    videoState = videoState,
                    sharedTexture = sharedTexture,
                    hostStageExternally = true,
                )
            } else {
                TvAudioPlayerView(nav = nav, song = song)
            }
        }
    }
}

@Composable
private fun TvAudioPlayerView(nav: TvNav, song: Song) {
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
    val motion by p.motionArt.collectAsState()
    val uiSettings by com.opentune.data.settings.AppSettings.ui.collectAsState()
    val likedList by LibraryStore.liked.collectAsState()
    val liked = remember(likedList, song.videoId) { likedList.any { it.videoId == song.videoId } }

    val lyricsEnabledInSession by p.lyricsEnabledInSession.collectAsState()
    val lyricsColumnOpen by p.lyricsColumnOpen.collectAsState()
    val musicVideoEnabled by p.musicVideoEnabledInSession.collectAsState()
    val videoState by p.musicVideoState.collectAsState()
    val firstFrameDrawn by p.firstFrameDrawn.collectAsState()
    var showQueue by remember { mutableStateOf(false) }
    var showVideoUnavailableBanner by remember { mutableStateOf(false) }

    val videoUnavailableForSong = musicVideoEnabled && videoState is TvVideoState.Unavailable &&
        (videoState as TvVideoState.Unavailable).videoId == song.videoId
    LaunchedEffect(videoUnavailableForSong, song.videoId) {
        if (videoUnavailableForSong) {
            showVideoUnavailableBanner = true
            delay(3_200L)
            showVideoUnavailableBanner = false
        } else {
            showVideoUnavailableBanner = false
        }
    }

    val topVideoPill: Pair<String, Boolean>? = when {
        !musicVideoEnabled -> null
        videoState is TvVideoState.Loading -> "Searching for music video…" to true
        videoState is TvVideoState.Ready && !firstFrameDrawn -> "Buffering music video…" to true
        showVideoUnavailableBanner -> "No music video for this song" to false
        else -> null
    }

    // Two-column layout when Queue is open, OR when Lyrics are enabled AND lyrics have been
    // found (or are still searching from a song that had lyrics). Otherwise centered.
    val showLyrics = !showQueue && lyricsColumnOpen
    val showRightColumn = showQueue || showLyrics

    val playFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { playFocus.requestFocus() } }

    val coverUrl = artUrl ?: song.thumbnailUrl
    val coverScale by animateFloatAsState(
        if (playing) 1f else 0.93f,
        spring(dampingRatio = 0.78f, stiffness = 280f),
        label = "coverScale",
    )
    val remoteDevice = connect.activeRemoteDevice(localPlaying = playing)
    val originHeader = TvPlayer.playingFromHeader(song, remoteDevice?.deviceName)

    Box(
        Modifier
            .fillMaxSize()
            .padding(horizontal = TvSafe.Horizontal, vertical = 16.dp)
            .onPreviewKeyEvent { e -> mediaKey(e, p, SEEK_STEP_MS) },
    ) {
        // Top bar: close button on left; video status pill or origin header centered at top.
        Row(
            Modifier
                .fillMaxWidth()
                .align(Alignment.TopCenter),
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
                    topVideoPill != null -> VideoStatusPill(topVideoPill.first, loading = topVideoPill.second)
                    originHeader != null -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(
                            originHeader.first,
                            style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp, letterSpacing = 1.6.sp),
                            color = Color.White.copy(alpha = 0.56f),
                        )
                        Text(
                            originHeader.second,
                            style = MaterialTheme.typography.labelLarge.copy(fontSize = 15.sp, fontWeight = FontWeight.Bold),
                            color = Color.White.copy(alpha = 0.92f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            Spacer(Modifier.size(38.dp))
        }

        // Main stage: centered player column on its own, or balanced centered 2 columns with Lyrics / Queue.
        BoxWithConstraints(
            Modifier
                .fillMaxSize()
                .padding(top = 42.dp, bottom = 18.dp),
            contentAlignment = Alignment.Center,
        ) {
            val coverSize = minOf(maxWidth * 0.38f, maxHeight - 152.dp).coerceIn(220.dp, 390.dp)
            val leftColWidth = maxOf(coverSize, 296.dp)
            val gapWidth by animateDpAsState(if (showRightColumn) 56.dp else 0.dp, tween(340), label = "colGap")
            val rightColWidth = minOf((maxWidth - leftColWidth - gapWidth).coerceAtLeast(240.dp), 430.dp)

            Row(
                Modifier.fillMaxSize(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
            ) {
                // Left column (or centered single column): Artwork + Track info + Wavy SeekBar + Transport.
                Column(
                    Modifier.width(leftColWidth),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    val coverShape = RoundedCornerShape((coverSize * 0.06f).coerceIn(14.dp, 20.dp))
                    Box(
                        Modifier
                            .size(coverSize)
                            .graphicsLayer { scaleX = coverScale; scaleY = coverScale }
                            .shadow(28.dp, coverShape, ambientColor = Color.Black, spotColor = Color.Black)
                            .clip(coverShape),
                    ) {
                        Cover(
                            url = coverUrl,
                            modifier = Modifier.fillMaxSize(),
                            shape = coverShape,
                            targetPx = MAX_ART_PX,
                        )
                        val activeMotion = motion?.takeIf { uiSettings.animatedCovers && !uiSettings.reduceAnimation }
                        if (activeMotion != null) {
                            androidx.compose.runtime.key(activeMotion.url, uiSettings.motionQuality) {
                                TvMotionCover(
                                    motion = activeMotion,
                                    playing = playing,
                                    maxPx = uiSettings.motionQuality.maxPx,
                                    maxBitrate = uiSettings.motionQuality.maxBitrate,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(12.dp))

                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                song.title,
                                style = MaterialTheme.typography.titleLarge.copy(
                                    fontSize = 13.5.sp,
                                    lineHeight = 18.sp,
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
                                    fontSize = 11.5.sp,
                                    lineHeight = 15.sp,
                                ),
                                color = Color.White.copy(alpha = 0.72f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        PlayerGlyphButton(
                            icon = if (liked) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                            description = "Like",
                            onClick = { p.toggleLike(song) },
                            active = liked,
                            activeTint = TvColors.Like,
                            focusTint = if (liked) Color(0xFFFF8AA0) else TvColors.Accent,
                            size = 34.dp,
                            iconFraction = 0.56f,
                        )
                    }

                    Spacer(Modifier.height(6.dp))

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

                    Spacer(Modifier.height(8.dp))

                    // Transport controls aligned cleanly without circles around icons (matching web player).
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceEvenly,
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
                }

                AnimatedVisibility(
                    visible = showRightColumn,
                    enter = fadeIn(tween(320)) + expandHorizontally(tween(340), expandFrom = Alignment.Start),
                    exit = fadeOut(tween(220)) + shrinkHorizontally(tween(280), shrinkTowards = Alignment.Start),
                ) {
                    Row(Modifier.fillMaxHeight(), verticalAlignment = Alignment.CenterVertically) {
                        Spacer(Modifier.width(gapWidth))
                        Box(
                            Modifier
                                .width(rightColWidth)
                                .fillMaxHeight(),
                        ) {
                            AnimatedContent(
                                targetState = showQueue,
                                transitionSpec = { fadeIn(tween(220)) togetherWith fadeOut(tween(180)) },
                                label = "rightColumnMode",
                            ) { queueOpen ->
                                if (queueOpen) QueuePane(nav)
                                else TvLyricsPane(p, song, duration)
                            }
                        }
                    }
                }
            }
        }

        // Bottom-right corner toggles: Lyrics (session override) & Queue (matches web player).
        Row(
            Modifier.align(Alignment.BottomEnd),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PlayerGlyphButton(
                icon = Icons.Rounded.Lyrics,
                description = if (lyricsEnabledInSession) "Hide lyrics for this session" else "Show lyrics for this session",
                onClick = {
                    if (showQueue) {
                        showQueue = false
                        p.setSessionLyricsEnabled(true)
                    } else {
                        p.toggleSessionLyrics()
                    }
                },
                active = lyricsEnabledInSession && !showQueue,
                showActiveDot = true,
                size = 38.dp,
                iconFraction = 0.60f,
            )
            PlayerGlyphButton(
                icon = Icons.AutoMirrored.Rounded.QueueMusic,
                description = "Queue",
                onClick = { showQueue = !showQueue },
                active = showQueue,
                showActiveDot = true,
                size = 38.dp,
                iconFraction = 0.60f,
            )
            val installedAddons by com.opentune.data.addons.AddonStore.addons.collectAsState()
            val addonAuth by com.opentune.data.addons.AddonStore.authAccounts.collectAsState()
            val canPlayVideo = remember(song.videoId, installedAddons, addonAuth) {
                com.opentune.data.addons.AddonCatalog.supportsVideo(song.videoId)
            }
            if (canPlayVideo) {
                PlayerGlyphButton(
                    icon = Icons.Rounded.OndemandVideo,
                    description = "Music video",
                    onClick = { p.toggleSessionMusicVideo() },
                    active = musicVideoEnabled,
                    showActiveDot = true,
                    size = 38.dp,
                    iconFraction = 0.60f,
                )
            }
        }
    }
}

/**
 * Clean, circle-free player icon button matching the web player: communicates D-pad focus
 * and pointer hover by changing the glyph tint and gently scaling rather than drawing a circle.
 */
@Composable
internal fun PlayerGlyphButton(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    active: Boolean = false,
    showActiveDot: Boolean = false,
    inactiveTint: Color = Color.White.copy(alpha = 0.62f),
    activeTint: Color = Color.White,
    focusTint: Color = TvColors.Accent,
    size: Dp = 42.dp,
    iconFraction: Float = 0.60f,
) {
    var focused by remember { mutableStateOf(false) }
    val source = remember { MutableInteractionSource() }
    val hovered by source.collectIsHoveredAsState()
    val lit = focused || hovered
    val grow by animateFloatAsState(if (lit) 1.15f else 1f, tween(130), label = "glyphGrow")
    val tint by animateColorAsState(
        targetValue = when {
            lit -> focusTint
            active -> activeTint
            else -> inactiveTint
        },
        animationSpec = tween(130),
        label = "glyphTint",
    )

    Column(
        modifier = modifier
            .size(size)
            .graphicsLayer { scaleX = grow; scaleY = grow }
            .onFocusChanged { focused = it.isFocused }
            .clickable(interactionSource = source, indication = null, role = Role.Button, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = description,
            tint = tint,
            modifier = Modifier.size(size * iconFraction),
        )
        if (showActiveDot && active) {
            Spacer(Modifier.height(3.dp))
            Box(Modifier.size(4.dp).clip(CircleShape).background(tint))
        }
    }
}

/**
 * Web-player's Morph play button: a clean disc while paused that springs into a 9-wave
 * scalloped badge while playing (14 s/turn) or buffering (fast 2.4 s/turn). Signals
 * D-pad focus/hover via fill color shift instead of an outer circle ring.
 */
@Composable
internal fun MorphPlayButton(
    playing: Boolean,
    buffering: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    size: Dp = 62.dp,
    focusRequester: FocusRequester? = null,
) {
    var focused by remember { mutableStateOf(false) }
    val source = remember { MutableInteractionSource() }
    val hovered by source.collectIsHoveredAsState()
    val lit = focused || hovered
    val grow by animateFloatAsState(if (lit) 1.08f else 1f, tween(140), label = "morphGrow")
    val fill by animateColorAsState(
        if (lit) TvColors.Accent else Color.White.copy(alpha = 0.88f),
        tween(140),
        label = "morphFill",
    )
    val glyphTint by animateColorAsState(
        if (lit) TvColors.OnAccent else Color(0xFF1A1412),
        tween(140),
        label = "morphTint",
    )

    val activeWave = playing || buffering
    val depth = remember { Animatable(if (activeWave) MORPH_DEPTH else 0f) }
    LaunchedEffect(activeWave) {
        depth.animateTo(
            if (activeWave) MORPH_DEPTH else 0f,
            spring(dampingRatio = 0.5f, stiffness = 170f),
        )
    }

    val angle = remember { mutableFloatStateOf(0f) }
    LaunchedEffect(playing, buffering) {
        val degPerSec = when {
            buffering -> 360f / 2.4f
            playing -> 360f / 14f
            else -> 0f
        }
        if (degPerSec <= 0f) return@LaunchedEffect
        var last = 0L
        while (true) {
            withFrameNanos { now ->
                if (last != 0L) {
                    val dt = ((now - last) / 1e9f).coerceIn(0f, 0.1f)
                    angle.floatValue = (angle.floatValue + dt * degPerSec) % 360f
                }
                last = now
            }
        }
    }

    val path = remember { Path() }
    Box(
        modifier
            .size(size)
            .graphicsLayer { scaleX = grow; scaleY = grow }
            .onFocusChanged { focused = it.isFocused }
            .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
            .clickable(interactionSource = source, indication = null, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val radius = this.size.minDimension / 2f
            val d = depth.value.coerceAtLeast(-0.015f)
            wavyCircle(path, this.size, radius, d)
            rotate(angle.floatValue) {
                drawPath(path, fill)
            }
        }
        Icon(
            if (activeWave) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
            if (activeWave) "Pause" else "Play",
            tint = glyphTint,
            modifier = Modifier.size(size * 0.48f),
        )
    }
}

private const val MORPH_DEPTH = 0.075f
private const val MORPH_WAVES = 9

private fun wavyCircle(path: Path, size: Size, radius: Float, depth: Float) {
    path.reset()
    val cx = size.width / 2f
    val cy = size.height / 2f
    val steps = 160
    for (i in 0..steps) {
        val a = 2f * PI.toFloat() * i / steps
        val r = radius * (1f - depth + depth * cos(MORPH_WAVES * a))
        val x = cx + r * cos(a)
        val y = cy + r * sin(a)
        if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
    }
    path.close()
}

/** Media3's repeat modes: off, one song, all. */
internal const val REPEAT_OFF = 0
internal const val REPEAT_ONE = 1

/** The remote's own media keys, used while the player is on screen; true when one was handled. */
internal fun mediaKey(e: androidx.compose.ui.input.key.KeyEvent, p: TvPlayer, stepMs: Long): Boolean {
    if (e.type != KeyEventType.KeyDown) return when (e.key) {
        Key.MediaPlayPause, Key.MediaPlay, Key.MediaPause, Key.MediaNext, Key.MediaPrevious,
        Key.MediaFastForward, Key.MediaRewind -> true
        else -> false
    }
    return when (e.key) {
        Key.MediaPlayPause -> { p.togglePlayPause(); true }
        Key.MediaPlay -> { if (!p.isPlaying.value) p.togglePlayPause(); true }
        Key.MediaPause -> { if (p.isPlaying.value) p.togglePlayPause(); true }
        Key.MediaNext -> { p.skipNext(); true }
        Key.MediaPrevious -> { p.skipPrevious(); true }
        Key.MediaFastForward -> { p.seekBy(stepMs); true }
        Key.MediaRewind -> { p.seekBy(-stepMs); true }
        else -> false
    }
}

/**
 * Web-player's wavy seek bar: reveals a stationary sine wave smoothly at display frame rate
 * while playing and flattens smoothly when paused. Left/Right arrows seek ±10 s; tap/drag seeks directly.
 */
@Composable
internal fun SeekBar(
    position: Long = 0L,
    duration: Long,
    onSeekBy: (Long) -> Unit,
    onSeekTo: (Long) -> Unit = {},
    playing: Boolean = false,
    wavy: Boolean = true,
    quality: TvQualityBadge? = null,
    positionFlow: StateFlow<Long>? = null,
    livePositionMs: (() -> Long)? = null,
    seeks: Long = 0L,
    trackHeight: Dp = 24.dp,
) {
    var focused by remember { mutableStateOf(false) }
    val thick by animateFloatAsState(if (focused) 6f else 4f, tween(120), label = "seekThick")
    val amplitude by animateFloatAsState(if (wavy && playing) 1f else 0f, tween(350), label = "seekAmp")

    val smoothPosMs = remember { mutableLongStateOf(livePositionMs?.invoke() ?: positionFlow?.value ?: position) }
    val wavePath = remember { Path() }

    LaunchedEffect(playing, duration, seeks, livePositionMs, positionFlow, position) {
        val readPos = { livePositionMs?.invoke() ?: positionFlow?.value ?: position }
        if (!playing) {
            smoothPosMs.longValue = readPos()
            return@LaunchedEffect
        }
        var lastRaw = readPos()
        var basePos = lastRaw
        var baseNanos = 0L
        smoothPosMs.longValue = lastRaw
        while (true) {
            withFrameNanos { now ->
                if (baseNanos == 0L) baseNanos = now
                val raw = readPos()
                if (raw != lastRaw) {
                    val current = smoothPosMs.longValue
                    if (raw < lastRaw || abs(raw - current) > 350L) {
                        basePos = raw
                        baseNanos = now
                    } else {
                        basePos = (current * 3L + raw) / 4L
                        baseNanos = now
                    }
                    lastRaw = raw
                }
                val elapsedMs = ((now - baseNanos) / 1_000_000L).coerceAtLeast(0L)
                val predicted = basePos + elapsedMs
                smoothPosMs.longValue = if (duration > 0) predicted.coerceAtMost(duration) else predicted
            }
        }
    }

    // Keep paused seekbar synced if external position updates arrive while paused.
    LaunchedEffect(playing, position, seeks) {
        if (!playing) {
            smoothPosMs.longValue = livePositionMs?.invoke() ?: positionFlow?.value ?: position
        }
    }

    val activeColor by animateColorAsState(
        if (focused) TvColors.Accent else Color.White.copy(alpha = 0.85f),
        tween(120),
        label = "seekActive",
    )
    val trackColor = Color.White.copy(alpha = 0.22f)

    Column(Modifier.fillMaxWidth()) {
        Canvas(
            Modifier
                .fillMaxWidth()
                .height(trackHeight)
                .pointerInput(duration) {
                    detectTapGestures { at ->
                        if (duration > 0) onSeekTo((at.x / size.width * duration).toLong().coerceIn(0, duration))
                    }
                }
                .pointerInput(duration) {
                    detectHorizontalDragGestures { change, _ ->
                        if (duration > 0) onSeekTo((change.position.x / size.width * duration).toLong().coerceIn(0, duration))
                    }
                }
                .onFocusChanged { focused = it.isFocused }
                .onKeyEvent { e ->
                    if (e.type != KeyEventType.KeyDown) false
                    else when (e.key) {
                        Key.DirectionLeft -> { onSeekBy(-SEEK_STEP_MS); true }
                        Key.DirectionRight -> { onSeekBy(SEEK_STEP_MS); true }
                        else -> false
                    }
                }
                .focusable(),
        ) {
            val h = thick.dp.toPx()
            val centerY = size.height / 2f
            val y = centerY - h / 2f
            val r = CornerRadius(h / 2f)
            val currentPos = smoothPosMs.longValue
            val fraction = if (duration > 0) (currentPos.toFloat() / duration).coerceIn(0f, 1f) else 0f
            val playedX = (size.width * fraction).coerceIn(0f, size.width)
            val trackFrom = if (amplitude > 0f && playedX > 0f) {
                (playedX + h * 1.1f * amplitude).coerceAtMost(size.width)
            } else 0f
            if (trackFrom < size.width) {
                drawRoundRect(trackColor, Offset(trackFrom, y), Size(size.width - trackFrom, h), r)
            }
            if (playedX > 0f) {
                if (amplitude > 0.02f) {
                    val startX = h / 2f
                    if (playedX <= startX + 1f) {
                        drawRoundRect(activeColor, Offset(0f, y), Size(playedX, h), r)
                    } else {
                        val amp = h * 0.85f * amplitude
                        val wavelength = h * 7f
                        val twoPi = (2.0 * PI).toFloat()
                        wavePath.rewind()
                        // Stationary sine wave anchored at startX with sin(0)=0 so the round cap has no lump at x=0.
                        wavePath.moveTo(startX, centerY)
                        var x = startX + 2f
                        while (x < playedX) {
                            wavePath.lineTo(x, centerY + amp * sin(((x - startX) / wavelength) * twoPi))
                            x += 2f
                        }
                        wavePath.lineTo(playedX, centerY + amp * sin(((playedX - startX) / wavelength) * twoPi))
                        clipRect(left = 0f, top = 0f, right = size.width, bottom = size.height) {
                            drawPath(
                                wavePath,
                                activeColor,
                                style = Stroke(width = h, cap = StrokeCap.Round, join = StrokeJoin.Round),
                            )
                        }
                    }
                } else {
                    drawRoundRect(activeColor, Offset(0f, y), Size(playedX, h), r)
                }
            }
        }
        SeekBarClocksRow(
            positionFlow = positionFlow,
            position = position,
            duration = duration,
            quality = quality,
        )
    }
}

@Composable
private fun SeekBarClocksRow(
    positionFlow: StateFlow<Long>?,
    position: Long,
    duration: Long,
    quality: TvQualityBadge?,
) {
    val flow = positionFlow ?: remember(position) { MutableStateFlow(position) }
    val rawPos by flow.collectAsState()
    val shownPos = if (positionFlow != null) rawPos else position
    Box(Modifier.fillMaxWidth()) {
        Text(
            clock(shownPos),
            style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.5.sp),
            color = Color.White.copy(alpha = 0.65f),
            modifier = Modifier.align(Alignment.CenterStart),
        )
        if (quality != null) {
            QualityBadgeCentered(
                quality = quality,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 52.dp)
                    .align(Alignment.Center),
            )
        }
        if (duration > 0) {
            Text(
                "-" + clock((duration - shownPos).coerceAtLeast(0)),
                style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.5.sp),
                color = Color.White.copy(alpha = 0.65f),
                modifier = Modifier.align(Alignment.CenterEnd),
            )
        }
    }
}

@Composable
private fun QualityBadgeCentered(
    quality: TvQualityBadge,
    modifier: Modifier = Modifier,
) {
    val labelColor = Color.White.copy(alpha = 0.72f)
    val gap = 6.dp
    val hasText = quality.text.isNotEmpty()
    Layout(
        modifier = modifier,
        content = {
            when {
                quality.dolby != null -> {
                    Text(
                        quality.dolby,
                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 9.5.sp, fontWeight = FontWeight.SemiBold),
                        color = Color.Black,
                        modifier = Modifier
                            .clip(RoundedCornerShape(4.dp))
                            .background(Color.White.copy(alpha = 0.9f))
                            .padding(horizontal = 5.dp, vertical = 1.dp),
                    )
                }
                quality.lossless -> {
                    androidx.compose.material3.Icon(
                        Icons.Rounded.GraphicEq,
                        contentDescription = null,
                        tint = labelColor,
                        modifier = Modifier.size(15.dp),
                    )
                }
                else -> {
                    Text(
                        "HQ",
                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 9.sp, fontWeight = FontWeight.Bold),
                        color = labelColor,
                        modifier = Modifier
                            .clip(RoundedCornerShape(3.dp))
                            .background(Color.White.copy(alpha = 0.14f))
                            .padding(horizontal = 4.dp, vertical = 1.dp),
                    )
                }
            }
            if (hasText) {
                Text(
                    quality.text,
                    style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp, fontWeight = FontWeight.Medium),
                    color = labelColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (quality.directOutput) {
                androidx.compose.material3.Icon(
                    Icons.Rounded.Bolt,
                    contentDescription = "Direct output",
                    tint = TvColors.Accent,
                    modifier = Modifier.size(15.dp),
                )
            }
        },
    ) { measurables, constraints ->
        val gapPx = gap.roundToPx()
        val badgePlaceable = measurables[0].measure(constraints.copy(minWidth = 0))
        val directMeasurable = if (quality.directOutput) measurables[if (hasText) 2 else 1] else null
        val directPlaceable = directMeasurable?.measure(constraints.copy(minWidth = 0))
        val rightReserve = directPlaceable?.let { it.width + gapPx } ?: 0
        val textPlaceable = if (hasText) {
            measurables[1].measure(
                constraints.copy(
                    minWidth = 0,
                    maxWidth = (constraints.maxWidth - badgePlaceable.width - gapPx - rightReserve).coerceAtLeast(0),
                ),
            )
        } else null
        val width = constraints.maxWidth
        val height = maxOf(badgePlaceable.height, textPlaceable?.height ?: 0, directPlaceable?.height ?: 0)
        layout(width, height) {
            if (textPlaceable == null) {
                val badgeX = ((width - badgePlaceable.width) / 2).coerceAtLeast(0)
                badgePlaceable.placeRelative(badgeX, (height - badgePlaceable.height) / 2)
                directPlaceable?.placeRelative(
                    (badgeX + badgePlaceable.width + gapPx).coerceAtMost((width - directPlaceable.width).coerceAtLeast(0)),
                    (height - directPlaceable.height) / 2,
                )
            } else {
                // Keep the quality tier text centered above Play/Pause, badge on its left, direct icon on its right.
                val minTextX = badgePlaceable.width + gapPx
                val maxTextX = (width - textPlaceable.width - rightReserve).coerceAtLeast(minTextX)
                val textX = ((width - textPlaceable.width) / 2).coerceIn(minTextX, maxTextX)
                val badgeX = (textX - gapPx - badgePlaceable.width).coerceAtLeast(0)
                badgePlaceable.placeRelative(badgeX, (height - badgePlaceable.height) / 2)
                textPlaceable.placeRelative(textX, (height - textPlaceable.height) / 2)
                directPlaceable?.placeRelative(textX + textPlaceable.width + gapPx, (height - directPlaceable.height) / 2)
            }
        }
    }
}

internal fun clock(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0)
    val h = total / 3600; val m = (total % 3600) / 60; val s = total % 60
    return if (h > 0) "%d:%02d:%02d".format(h, m, s) else "%d:%02d".format(m, s)
}

/** Compatibility wrapper for unit tests inspecting synced lyrics rendering directly. */
@Composable
internal fun SyncedLyrics(lyrics: Lyrics.Synced, position: Long) {
    TvSyncedLyrics(lyrics = lyrics, position = { position }, playing = { false })
}

/** The queue: what's playing and what follows; OK on a song plays it. */
@Composable
internal fun QueuePane(nav: TvNav) {
    val queue by nav.player.queue.collectAsState()
    val index by nav.player.currentIndex.collectAsState()
    val state = rememberLazyListState(initialFirstVisibleItemIndex = index.coerceIn(0, (queue.size - 1).coerceAtLeast(0)))
    if (queue.isEmpty()) { TvNote("The queue is empty."); return }
    LazyColumn(state = state, modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        itemsIndexed(queue, key = { i, s -> "$i:${s.videoId}" }) { i, s ->
            TvTrackRow(
                number = i + 1, title = s.title, subtitle = s.artist, length = s.durationText,
                onClick = { nav.player.playQueueItem(i) }, playing = i == index, imageUrl = s.thumbnailUrl,
            )
        }
    }
}
