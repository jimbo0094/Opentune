package com.opentune.tv

import android.os.Build
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.RenderEffect
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.opentune.data.lyrics.LyricGap
import com.opentune.data.lyrics.LyricLine
import com.opentune.data.lyrics.Lyrics
import com.opentune.data.lyrics.VOICE_SECOND
import com.opentune.data.lyrics.VOICE_TOGETHER
import com.opentune.data.lyrics.instrumentalGaps
import com.opentune.data.lyrics.lyricsOffset
import com.opentune.data.lyrics.readsRightToLeft
import com.opentune.data.model.Song
import com.opentune.data.settings.AppSettings
import kotlin.coroutines.cancellation.CancellationException
import kotlin.math.abs
import kotlin.math.exp
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.first

/**
 * Web-player-styled lyrics pane for TV: large crisp active line anchored near the
 * upper third, softly blurred and dimmed past/upcoming lines, smooth word-by-word
 * karaoke sweep and line-by-line wash, duets, backing vocals, and instrumental gap dots.
 */
@Composable
fun TvLyricsPane(
    player: TvPlayer,
    song: Song,
    duration: Long,
    modifier: Modifier = Modifier,
) {
    val lyricsState by player.lyricsState.collectAsState()
    val playing by player.isPlaying.collectAsState()
    val buffering by player.isBuffering.collectAsState()
    val seeks by player.seeks.collectAsState()
    val settings by AppSettings.lyrics.collectAsState()
    val manualOffset = settings.offsets[song.videoId]

    AnimatedContent(
        targetState = lyricsState,
        transitionSpec = { fadeIn(tween(260)) togetherWith fadeOut(tween(180)) },
        label = "tvLyricsState",
        modifier = modifier.fillMaxSize(),
    ) { state ->
        when (state) {
            TvLyricsState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.CenterStart) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.08f))
                        .padding(horizontal = 20.dp, vertical = 12.dp),
                ) {
                    CircularProgressIndicator(
                        Modifier.size(18.dp),
                        color = Color.White,
                        strokeWidth = 2.dp,
                        trackColor = Color.White.copy(alpha = 0.2f),
                    )
                    Text("Finding lyrics…", style = MaterialTheme.typography.titleMedium, color = Color.White.copy(alpha = 0.8f))
                }
            }
            TvLyricsState.NotFound -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.CenterStart) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("No lyrics available", style = MaterialTheme.typography.headlineSmall, color = Color.White.copy(alpha = 0.85f))
                    Text("None of your enabled lyric providers matched this track.", style = MaterialTheme.typography.bodyMedium, color = TvColors.TextDim)
                }
            }
            is TvLyricsState.Found -> when (val l = state.lyrics) {
                is Lyrics.Synced -> {
                    val offset = lyricsOffset(manualOffset, l)
                    TvSyncedLyrics(
                        lyrics = l,
                        position = { player.currentPositionMs() + offset },
                        playing = { playing || buffering },
                        seeks = { seeks },
                        onSeek = { ms -> player.seekTo((ms - offset).coerceAtLeast(0L)) },
                    )
                }
                is Lyrics.Plain -> TvPlainLyrics(
                    text = l.text,
                    source = l.source,
                    position = player.position.collectAsState().value,
                    duration = duration,
                )
            }
        }
    }
}

@Composable
internal fun TvSyncedLyrics(
    lyrics: Lyrics.Synced,
    position: () -> Long,
    playing: () -> Boolean = { true },
    seeks: () -> Long = { 0L },
    onSeek: (Long) -> Unit = {},
) {
    val lines = lyrics.lines
    val duet = remember(lines) { lines.any { it.voice == VOICE_SECOND } }
    val clock = rememberTvLyricsClock(position, playing, seeks, trackKey = lines)
    val rows = remember(lines) { buildRows(lines) }
    val starts = remember(rows) { LongArray(rows.size) { rows[it].startMs } }
    val activeRow by remember(starts) { derivedStateOf { lastStartedBy(starts, clock() + LINE_LEAD_MS) } }
    val activeLine by remember(rows) {
        derivedStateOf {
            (rows.getOrNull(activeRow) as? TvLyricRow.Line)?.index
                ?: (rows.getOrNull(activeRow) as? TvLyricRow.Gap)?.gap?.afterIndex
                ?: -1
        }
    }
    val leadRow = remember(starts) { derivedStateOf { lastStartedBy(starts, clock() + LINE_LEAD_MS + SCROLL_LEAD_MS) } }
    val listState = rememberLazyListState()
    val trail = remember(rows) { TvScrollTrail() }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val paneHeight = maxHeight
        // Anchor active line ~28% from the top, matching the web full-screen player's 30% scroll-padding.
        val anchor = paneHeight * 0.28f
        val density = androidx.compose.ui.platform.LocalDensity.current
        val approach by rememberUpdatedState(with(density) { (paneHeight * 0.32f).toPx() })
        val pitch = with(density) { 64.dp.toPx() }

        LaunchedEffect(listState, trail) {
            followTvLyrics(listState, trail, target = { (leadRow.value + 1).coerceAtLeast(0) }, approachPx = { approach })
        }

        Column(Modifier.fillMaxSize()) {
            // Quiet provider tag at the top (matching web's subtle provider header).
            Text(
                lyrics.source,
                style = MaterialTheme.typography.labelMedium,
                color = Color.White.copy(alpha = 0.52f),
                modifier = Modifier.padding(bottom = 8.dp),
            )
            LazyColumn(
                state = listState,
                contentPadding = PaddingValues(top = anchor, bottom = paneHeight * 0.55f, start = SIDE_BLEED, end = SIDE_BLEED),
                userScrollEnabled = false,
                modifier = Modifier
                    .layout { measurable, constraints ->
                        val bleed = SIDE_BLEED.roundToPx()
                        val p = measurable.measure(
                            constraints.copy(
                                minWidth = constraints.minWidth + bleed * 2,
                                maxWidth = if (constraints.hasBoundedWidth) constraints.maxWidth + bleed * 2 else constraints.maxWidth,
                            ),
                        )
                        layout((p.width - bleed * 2).coerceAtLeast(0), p.height) { p.place(-bleed, 0) }
                    }
                    .weight(1f)
                    .fillMaxWidth()
                    .softEdges(top = 36.dp, bottom = 96.dp),
            ) {
                item(key = "intro") {
                    val firstStart = lines.firstOrNull()?.startMs ?: 0L
                    val waiting by remember(firstStart) { derivedStateOf { firstStart > 2_500 && clock() < firstStart - 300 } }
                    TvIntroDots(visible = waiting)
                }
                itemsIndexed(rows, key = { _, row -> row.key }) { r, row ->
                    Box(
                        Modifier.graphicsLayer {
                            translationY = trail.offsetOf(listState, r + 1, pitch)
                        },
                    ) {
                        when (row) {
                            is TvLyricRow.Line -> {
                                TvLyricLineView(
                                    line = row.line,
                                    distance = row.index - activeLine,
                                    isActive = r == activeRow,
                                    position = clock,
                                    duet = duet,
                                    onClick = { onSeek(row.line.startMs) },
                                )
                            }
                            is TvLyricRow.Gap -> TvGapDots(
                                visible = r == activeRow,
                                progress = {
                                    val span = (row.gap.endMs - row.gap.startMs).coerceAtLeast(1L)
                                    ((clock() - row.gap.startMs).toFloat() / span).coerceIn(0f, 1f)
                                },
                            )
                        }
                    }
                }
                item(key = "credit") {
                    Text(
                        "Lyrics from ${lyrics.source}",
                        style = MaterialTheme.typography.labelSmall,
                        color = Color.White.copy(alpha = 0.4f),
                        modifier = Modifier.padding(top = 24.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun TvPlainLyrics(text: String, source: String, position: Long, duration: Long) {
    val scroll = rememberScrollState()
    val fraction = if (duration > 0) (position.toFloat() / duration).coerceIn(0f, 1f) else 0f
    LaunchedEffect(fraction, scroll.maxValue) {
        if (scroll.maxValue > 0) scroll.animateScrollTo((scroll.maxValue * fraction).toInt())
    }
    Column(Modifier.fillMaxSize()) {
        Text(
            "$source · Unsynced",
            style = MaterialTheme.typography.labelMedium,
            color = Color.White.copy(alpha = 0.52f),
            modifier = Modifier.padding(bottom = 12.dp),
        )
        Column(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .softEdges(top = 24.dp, bottom = 72.dp)
                .verticalScroll(scroll, enabled = false),
        ) {
            Text(
                text,
                style = MaterialTheme.typography.headlineSmall.copy(fontSize = 30.sp, lineHeight = 42.sp, fontWeight = FontWeight.SemiBold),
                color = Color.White.copy(alpha = 0.88f),
            )
            Spacer(Modifier.height(28.dp))
        }
    }
}

@Composable
private fun TvLyricLineView(
    line: LyricLine,
    distance: Int,
    isActive: Boolean,
    position: () -> Long,
    duet: Boolean,
    onClick: () -> Unit,
) {
    val settle = remember { spring<Float>(dampingRatio = 1f, stiffness = LINE_STIFFNESS) }
    val activation = animateFloatAsState(if (isActive) 1f else 0f, settle, label = "tvLineLit")
    val scale by animateFloatAsState(if (isActive) 1f else 0.90f, settle, label = "tvLineScale")
    val alpha by animateFloatAsState(
        when {
            isActive -> 1f
            distance < 0 -> (0.34f - 0.05f * minOf(abs(distance), 4)).coerceAtLeast(0.16f)
            else -> (0.56f - 0.06f * minOf(abs(distance) - 1, 4)).coerceAtLeast(0.22f)
        },
        settle,
        label = "tvLineAlpha",
    )
    // Progressive blur like web's am-lyrics (subtle on immediate neighbor, stronger further out).
    val blurTarget = if (isActive) 0f else minOf(abs(distance), 5) * 1.6f
    val blur = animateFloatAsState(
        blurTarget,
        if (abs(distance) <= 1) settle else snap(),
        label = "tvLineBlur",
    )
    val blurCache = remember { TvBlurCache() }

    val align = when {
        !duet -> TextAlign.Start
        line.voice == VOICE_SECOND -> TextAlign.End
        line.voice == VOICE_TOGETHER -> TextAlign.Center
        else -> TextAlign.Start
    }
    val rtl = remember(line) { readsRightToLeft(line) }
    val origin = when (align) {
        TextAlign.Center -> 0.5f
        TextAlign.End -> if (rtl) 0f else 1f
        else -> if (rtl) 1f else 0f
    }
    val base = TextStyle(
        fontSize = 36.sp,
        lineHeight = 44.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = if (tightTrackingFits(line.text)) (-0.4).sp else 0.sp,
        textAlign = align,
        textDirection = if (rtl) TextDirection.Rtl else TextDirection.Ltr,
    )
    val text = remember(line) { if (line.words.isEmpty()) line.text else line.words.joinToString("") { it.text } }
    val swept = line.wordSynced && line.words.isNotEmpty()

    Column(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 10.dp)
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
                this.alpha = alpha
                compositingStrategy = CompositingStrategy.ModulateAlpha
                transformOrigin = TransformOrigin(origin, 0.5f)
            }
            .then(
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    Modifier
                        .layout { measurable, constraints ->
                            val bleed = BLUR_BLEED.roundToPx()
                            val p = measurable.measure(
                                constraints.copy(
                                    minWidth = constraints.minWidth + bleed * 2,
                                    maxWidth = if (constraints.hasBoundedWidth) constraints.maxWidth + bleed * 2 else constraints.maxWidth,
                                    minHeight = constraints.minHeight + bleed * 2,
                                    maxHeight = if (constraints.hasBoundedHeight) constraints.maxHeight + bleed * 2 else constraints.maxHeight,
                                ),
                            )
                            layout((p.width - bleed * 2).coerceAtLeast(0), (p.height - bleed * 2).coerceAtLeast(0)) { p.place(-bleed, -bleed) }
                        }
                        .graphicsLayer {
                            renderEffect = blurCache.effect(kotlin.math.round(blur.value.dp.toPx()))
                            clip = false
                        }
                        .padding(BLUR_BLEED)
                } else Modifier,
            ),
    ) {
        TvLineText(text, line, base, Color.White, rtl, swept, activation, position)
        line.background?.let { bg ->
            Text(
                bg,
                style = base.copy(fontSize = 23.sp, lineHeight = 30.sp, fontWeight = FontWeight.SemiBold),
                color = Color.White,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp)
                    .graphicsLayer { this.alpha = 0.28f + 0.36f * activation.value },
            )
        }
    }
}

@Composable
private fun TvLineText(
    text: String,
    line: LyricLine,
    base: TextStyle,
    bright: Color,
    rtl: Boolean,
    swept: Boolean,
    activation: androidx.compose.runtime.State<Float>,
    position: () -> Long,
) {
    val layout = remember(text) { mutableStateOf<TextLayoutResult?>(null) }
    Text(
        text = text,
        style = base,
        color = bright,
        onTextLayout = { layout.value = it },
        modifier = Modifier
            .fillMaxWidth()
            .graphicsLayer {
                compositingStrategy = if (activation.value > 0f) CompositingStrategy.Offscreen else CompositingStrategy.Auto
            }
            .drawWithCache {
                val sweep = layout.value?.let { res ->
                    val strip = TvSweepLayout.of(res, line, text, rtl)
                    if (strip.rows == 0) null
                    else if (swept) {
                        val feather = base.fontSize.toPx() * 1.25f
                        TvLineSweep(TvSweepPainter(strip, feather), TvSweepTimeline.words(line, strip, feather))
                    } else {
                        val feather = maxOf(base.fontSize.toPx() * 3f, strip.total * 0.3f)
                        TvLineSweep(TvSweepPainter(strip, feather), TvSweepTimeline.wash(line.startMs - LINE_LEAD_MS, strip, feather))
                    }
                }
                onDrawWithContent {
                    drawContent()
                    if (sweep == null) return@onDrawWithContent
                    val strength = activation.value * SWEEP_DIM
                    if (strength > 0.001f) sweep.painter.draw(this, sweep.timeline.frontAt(position().toDouble()), strength)
                }
            }
            .graphicsLayer(),
    )
}

private class TvBlurCache {
    private var radius = 0f
    private var effect: RenderEffect? = null
    fun effect(px: Float): RenderEffect? {
        if (px < 1f) return null
        if (px != radius || effect == null) {
            radius = px
            effect = BlurEffect(px, px, TileMode.Decal)
        }
        return effect
    }
}

private fun Modifier.softEdges(top: Dp, bottom: Dp): Modifier =
    graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
        .drawWithContent {
            drawContent()
            val h = size.height
            if (h <= 0f) return@drawWithContent
            val t = (top.toPx() / h).coerceIn(0f, 0.45f)
            val b = (bottom.toPx() / h).coerceIn(0f, 0.45f)
            drawRect(
                Brush.verticalGradient(
                    0f to Color.Transparent,
                    t to Color.Black,
                    (1f - b) to Color.Black,
                    1f to Color.Transparent,
                ),
                blendMode = BlendMode.DstIn,
            )
        }

// ---- Instrumental dots -------------------------------------------------------

@Composable
private fun TvIntroDots(visible: Boolean) {
    val shown by animateFloatAsState(if (visible) 1f else 0f, tween(if (visible) 420 else 260), label = "tvIntroShown")
    val pulsing = shown > 0f
    Row(Modifier.padding(vertical = 18.dp).graphicsLayer { alpha = shown }, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        val transition = if (pulsing) rememberInfiniteTransition(label = "tvIntro") else null
        repeat(3) { i ->
            val s = transition?.animateFloat(
                0.6f, 1f,
                infiniteRepeatable(tween(600, delayMillis = i * 200), RepeatMode.Reverse),
                label = "dot",
            ) ?: remember { androidx.compose.runtime.mutableFloatStateOf(1f) }
            Box(
                Modifier
                    .size(16.dp)
                    .graphicsLayer { scaleX = s.value; scaleY = s.value; alpha = s.value }
                    .clip(CircleShape)
                    .background(Color.White),
            )
        }
    }
}

@Composable
private fun TvGapDots(visible: Boolean, progress: () -> Float) {
    val shown by animateFloatAsState(if (visible) 1f else 0f, tween(if (visible) 420 else 260), label = "tvGapShown")
    val breath = if (shown > 0f) {
        rememberInfiniteTransition(label = "tvGap").animateFloat(
            0.94f, 1.06f,
            infiniteRepeatable(tween(1_400, easing = FastOutSlowInEasing), RepeatMode.Reverse),
            label = "breath",
        )
    } else remember { androidx.compose.runtime.mutableFloatStateOf(1f) }
    Row(
        Modifier
            .padding(vertical = 18.dp)
            .graphicsLayer { scaleX = breath.value; scaleY = breath.value; alpha = shown; transformOrigin = TransformOrigin(0f, 0.5f) },
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        repeat(3) { i ->
            Box(
                Modifier
                    .size(16.dp)
                    .drawWithContent {
                        val from = i * (0.98f - 0.4f) / 2f
                        val x = ((progress() - from) / 0.4f).coerceIn(0f, 1f)
                        val lit = x * x * (3f - 2f * x)
                        drawCircle(Color.White.copy(alpha = 0.28f + 0.72f * lit), radius = size.minDimension / 2f * (0.82f + 0.18f * lit))
                    },
            )
        }
    }
}

// ---- Rows & Spring Follow ----------------------------------------------------

private sealed interface TvLyricRow {
    val startMs: Long
    val key: String

    class Line(val index: Int, val line: LyricLine) : TvLyricRow {
        override val startMs get() = line.startMs
        override val key get() = "$index:${line.startMs}"
    }

    class Gap(val gap: LyricGap) : TvLyricRow {
        override val startMs get() = gap.startMs
        override val key get() = "gap:${gap.afterIndex}:${gap.startMs}"
    }
}

private fun buildRows(lines: List<LyricLine>): List<TvLyricRow> {
    val gaps = lines.instrumentalGaps().associateBy { it.afterIndex }
    return buildList {
        lines.forEachIndexed { i, line ->
            add(TvLyricRow.Line(i, line))
            gaps[i]?.let { add(TvLyricRow.Gap(it)) }
        }
    }
}

private fun lastStartedBy(starts: LongArray, ms: Long): Int {
    var found = -1
    for (i in starts.indices) if (starts[i] <= ms) found = i
    return found
}

private fun distanceTo(state: LazyListState, index: Int): Float {
    val items = state.layoutInfo.visibleItemsInfo
    if (items.isEmpty()) return Float.NaN
    val k = index - items[0].index
    val item = items.getOrNull(k)?.takeIf { it.index == index } ?: items.firstOrNull { it.index == index } ?: return Float.NaN
    return item.offset.toFloat()
}

private suspend fun followTvLyrics(
    state: LazyListState,
    trail: TvScrollTrail,
    target: () -> Int,
    approachPx: () -> Float,
) {
    var velocity = 0f
    val step = FloatArray(2)
    var blocked = -1
    var blockedIn = androidx.compose.ui.unit.IntSize.Zero
    snapshotFlow { state.layoutInfo.totalItemsCount > 0 }.first { it }
    withFrameNanos { }
    if (distanceTo(state, target()).isNaN()) state.scrollToItem(target())
    while (true) {
        snapshotFlow {
            if (state.layoutInfo.viewportSize != blockedIn) blocked = -1
            val index = target()
            index != blocked && distanceTo(state, index).let { it.isNaN() || abs(it) > 1f }
        }.first { it }
        withFrameNanos { }
        val index = target()
        try {
            if (distanceTo(state, index).isNaN()) {
                val below = index > (state.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1)
                state.scrollToItem(index)
                state.scrollBy(if (below) -approachPx() else approachPx())
                velocity = 0f
                trail.clear()
            }
            state.scroll {
                var last = withFrameNanos { it }
                while (true) {
                    val now = withFrameNanos { it }
                    val dt = ((now - last) / 1e9f).coerceIn(0f, 0.05f)
                    last = now
                    val goal = target()
                    val error = distanceTo(state, goal)
                    if (error.isNaN()) { blocked = goal; blockedIn = state.layoutInfo.viewportSize; break }
                    val decay = exp(-13f * dt)
                    val c = velocity + 13f * error
                    step[0] = (error + c * dt) * decay
                    step[1] = (velocity - 13f * c * dt) * decay
                    val want = error - step[0]
                    val got = scrollBy(want)
                    trail.record(now, got)
                    if (abs(got - want) > 0.5f) { velocity = 0f; blocked = goal; blockedIn = state.layoutInfo.viewportSize; break }
                    velocity = step[1]
                    if (abs(step[0]) < 0.5f && abs(velocity) < 6f) {
                        scrollBy(step[0])
                        velocity = 0f
                        break
                    }
                }
            }
        } catch (e: CancellationException) {
            kotlin.coroutines.coroutineContext.ensureActive()
            velocity = 0f
            withFrameNanos { }
        }
        while (!trail.settled()) trail.tick(withFrameNanos { it })
    }
}

private class TvScrollTrail(private val capacity: Int = 128) {
    private val at = LongArray(capacity)
    private val moved = FloatArray(capacity)
    private var newest = -1
    private var size = 0
    private var total = 0f
    private var lastMoveNs = 0L
    private var hasMoved = false
    val frame = mutableLongStateOf(0L)

    fun record(nowNs: Long, deltaPx: Float) {
        total += deltaPx
        if (deltaPx != 0f) { lastMoveNs = nowNs; hasMoved = true }
        push(nowNs)
    }

    fun tick(nowNs: Long) = push(nowNs)

    fun clear() {
        size = 0; newest = -1; hasMoved = false
        frame.longValue = frame.longValue + 1
    }

    fun settled(): Boolean = !hasMoved || size == 0 || at[newest] - lastMoveNs > (26f * 4 * 1e6f).toLong() + 16_000_000L

    fun offsetOf(listState: LazyListState, index: Int, pitchPx: Float): Float {
        frame.longValue
        if (!hasMoved || size == 0) return 0f
        val item = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.index == index } ?: return 0f
        val d = (item.offset.toFloat() / pitchPx).coerceIn(0f, 4f)
        if (d <= 0.01f) return 0f
        val t = at[newest] - (d * 26f * 1_000_000f).toLong()
        return total - movedAt(t)
    }

    private fun push(nowNs: Long) {
        newest = (newest + 1) % capacity
        at[newest] = nowNs
        moved[newest] = total
        if (size < capacity) size++
        frame.longValue = nowNs
    }

    private fun movedAt(t: Long): Float {
        var i = newest
        for (n in 1 until size) {
            val older = (i - 1 + capacity) % capacity
            if (at[older] <= t) {
                val span = (at[i] - at[older]).toFloat()
                return if (span <= 0f) moved[i] else moved[older] + (moved[i] - moved[older]) * ((t - at[older]) / span)
            }
            i = older
        }
        return moved[i]
    }
}

// ---- Frame-synced Lyric Clock & Word Sweep -----------------------------------

@Composable
private fun rememberTvLyricsClock(
    raw: () -> Long,
    playing: () -> Boolean,
    discontinuity: () -> Long,
    trackKey: Any?,
): () -> Long {
    val read by rememberUpdatedState(raw)
    val isPlaying by rememberUpdatedState(playing)
    val jump by rememberUpdatedState(discontinuity)
    val shown = remember { mutableLongStateOf(read()) }
    LaunchedEffect(trackKey) {
        val start = read()
        var displayed = start.toDouble()
        var lastNow = Double.NaN
        var lastRaw = start
        var seenAt = Double.NaN
        var lastJump = jump()
        shown.longValue = start
        while (true) {
            val now = withFrameNanos { it } / 1_000_000.0
            val cur = read()
            val curJump = jump()
            if (cur != lastRaw) {
                lastRaw = cur
                seenAt = now
            }
            val moving = isPlaying() && !seenAt.isNaN() && now - seenAt < 1_200.0
            if (curJump != lastJump) {
                lastJump = curJump
                displayed = cur.toDouble()
                lastNow = now
            } else if (!isPlaying()) {
                displayed = cur.toDouble()
                lastNow = Double.NaN
            } else if (moving) {
                val dt = if (lastNow.isNaN()) 0.0 else (now - lastNow).coerceIn(0.0, 100.0)
                lastNow = now
                val target = cur + (now - seenAt)
                val err = target - (displayed + dt)
                displayed = if (abs(err) > 1500.0) target
                else displayed + dt + err * (dt / (dt + 450.0)).coerceIn(0.0, 0.5)
            }
            shown.longValue = displayed.toLong()
            if (!moving) delay(100)
        }
    }
    return remember(shown) { { shown.longValue } }
}

private class TvLineSweep(val painter: TvSweepPainter, val timeline: TvSweepTimeline)

private class TvSweepLayout(
    val rowStart: FloatArray,
    val rowLength: FloatArray,
    val rowLeft: FloatArray,
    val rowRight: FloatArray,
    val rowTop: FloatArray,
    val rowBottom: FloatArray,
    val wordFrom: FloatArray,
    val wordTo: FloatArray,
    val rtl: Boolean,
) {
    val rows get() = rowStart.size
    val total get() = if (rows == 0) 0f else rowStart[rows - 1] + rowLength[rows - 1]

    fun xOn(row: Int, ink: Float): Float {
        val along = ink - rowStart[row]
        return if (rtl) rowRight[row] - along else rowLeft[row] + along
    }

    companion object {
        fun of(layout: TextLayoutResult, line: LyricLine, text: String, rtl: Boolean): TvSweepLayout {
            val rows = layout.lineCount
            val top = FloatArray(rows) { layout.getLineTop(it) }
            val bottom = FloatArray(rows) { layout.getLineBottom(it) }
            val fbLeft = FloatArray(rows) { layout.getLineLeft(it) }
            val fbRight = FloatArray(rows) { layout.getLineRight(it) }
            val shown = if (rows > 0) layout.getLineEnd(rows - 1, visibleEnd = true) else 0
            var start = 0
            val pieces = line.words.map { w ->
                val end = (start + w.text.length).coerceAtMost(text.length)
                var visEnd = end
                while (visEnd > start && text[visEnd - 1].isWhitespace()) visEnd--
                visEnd = minOf(visEnd, shown)
                val out = if (visEnd <= start) emptyList() else {
                    (layout.getLineForOffset(start)..layout.getLineForOffset(visEnd - 1)).mapNotNull { row ->
                        val from = maxOf(start, layout.getLineStart(row))
                        val to = minOf(visEnd, layout.getLineEnd(row, visibleEnd = true))
                        if (to <= from) null else layout.getPathForRange(from, to).getBounds().let { Triple(row, it.left, it.right) }
                    }
                }
                start = end
                out
            }
            val left = FloatArray(rows) { Float.POSITIVE_INFINITY }
            val right = FloatArray(rows) { Float.NEGATIVE_INFINITY }
            pieces.forEach { word -> word.forEach { (r, l, rr) -> if (r in 0 until rows) { left[r] = minOf(left[r], l); right[r] = maxOf(right[r], rr) } } }
            for (r in 0 until rows) if (left[r] > right[r]) { left[r] = fbLeft[r]; right[r] = maxOf(fbLeft[r], fbRight[r]) }
            val rowStart = FloatArray(rows)
            val rowLen = FloatArray(rows) { right[it] - left[it] }
            for (r in 1 until rows) rowStart[r] = rowStart[r - 1] + rowLen[r - 1]
            fun ink(r: Int, x: Float) = rowStart[r] + if (rtl) right[r] - x else x - left[r]
            val wordFrom = FloatArray(pieces.size)
            val wordTo = FloatArray(pieces.size)
            var last = 0f
            pieces.forEachIndexed { i, word ->
                if (word.isEmpty()) { wordFrom[i] = last; wordTo[i] = last; return@forEachIndexed }
                val (r0, l0, rr0) = word.first()
                val (r1, l1, rr1) = word.last()
                wordFrom[i] = ink(r0, if (rtl) rr0 else l0)
                wordTo[i] = maxOf(wordFrom[i], ink(r1, if (rtl) l1 else rr1))
                last = wordTo[i]
            }
            return TvSweepLayout(rowStart, rowLen, left, right, top, bottom, wordFrom, wordTo, rtl)
        }
    }
}

private class TvSweepTimeline(private val t: DoubleArray, private val f: FloatArray, private val windowMs: Double) {
    private val area = DoubleArray(t.size).also { a ->
        for (k in 1 until t.size) a[k] = a[k - 1] + (t[k] - t[k - 1]) * (f[k] + f[k - 1]) / 2.0
    }

    fun rawAt(ms: Double): Float {
        if (t.isEmpty()) return 0f
        if (ms <= t[0]) return f[0]
        val last = t.size - 1
        if (ms >= t[last]) return f[last]
        val k = segment(ms)
        return (f[k] + (f[k + 1] - f[k]) * ((ms - t[k]) / (t[k + 1] - t[k]))).toFloat()
    }

    fun frontAt(ms: Double): Float {
        if (t.isEmpty()) return 0f
        if (windowMs <= 0.0) return rawAt(ms)
        val h = windowMs / 2
        return ((integral(ms + h) - integral(ms - h)) / windowMs).toFloat()
    }

    private fun integral(ms: Double): Double {
        val last = t.size - 1
        if (ms <= t[0]) return (ms - t[0]) * f[0]
        if (ms >= t[last]) return area[last] + (ms - t[last]) * f[last]
        val k = segment(ms)
        return area[k] + (ms - t[k]) * (f[k] + rawAt(ms)) / 2.0
    }

    private fun segment(ms: Double): Int {
        var lo = 0; var hi = t.size - 1
        while (hi - lo > 1) {
            val mid = (lo + hi) ushr 1
            if (t[mid] <= ms) lo = mid else hi = mid
        }
        return lo
    }

    companion object {
        fun words(line: LyricLine, layout: TvSweepLayout, featherPx: Float): TvSweepTimeline {
            val words = line.words
            val n = minOf(words.size, layout.wordFrom.size)
            if (n == 0) return TvSweepTimeline(DoubleArray(0), FloatArray(0), 0.0)
            val times = ArrayList<Double>(n * 4 + 2)
            val fronts = ArrayList<Float>(n * 4 + 2)
            fun add(ms: Double, ink: Float) {
                times += if (times.isEmpty()) ms else maxOf(ms, times.last() + 0.5)
                fronts += if (fronts.isEmpty()) ink else maxOf(ink, fronts.last())
            }
            val half = featherPx / 2
            add(words[0].startMs - 220.0, layout.wordFrom[0] - half)
            for (i in 0 until n) {
                val w = words[i]
                val next = if (i + 1 < n) words[i + 1] else null
                val cap = next?.startMs ?: line.endMs.takeIf { it > w.startMs } ?: w.endMs
                val end = maxOf(minOf(w.endMs, cap), w.startMs + 1).toDouble()
                add(w.startMs.toDouble(), layout.wordFrom[i])
                if (next == null) {
                    add(end, layout.wordTo[i])
                    add(end + 260.0, layout.wordTo[i] + half + 1f)
                    break
                }
                val pause = next.startMs - end
                if (pause <= 90L) continue
                add(end, layout.wordTo[i])
                val rest = layout.wordTo[i] + (layout.wordFrom[i + 1] - layout.wordTo[i]) / 2
                val ease = minOf(pause / 2, 140.0)
                add(end + ease, rest)
                if (pause - ease > ease) add(next.startMs - ease, rest)
            }
            return TvSweepTimeline(times.toDoubleArray(), fronts.toFloatArray(), 150.0)
        }

        fun wash(fromMs: Long, layout: TvSweepLayout, featherPx: Float): TvSweepTimeline {
            val half = featherPx / 2
            val window = 720L * 0.5
            return TvSweepTimeline(
                doubleArrayOf(fromMs + window / 2, fromMs + 720L - window / 2),
                floatArrayOf(-half, layout.total + half + 1f),
                window,
            )
        }
    }
}

private fun featherUnlit(x: Float): Float {
    val t = x.coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

private class TvSweepPainter(private val layout: TvSweepLayout, val featherPx: Float) {
    private val brushes = Array(layout.rows) {
        val stops = floatArrayOf(0f, 0.12f, 0.25f, 0.375f, 0.5f, 0.625f, 0.75f, 0.88f, 1f)
            .map { p -> p to Color.Black.copy(alpha = featherUnlit(if (layout.rtl) 1f - p else p)) }.toTypedArray()
        Brush.horizontalGradient(*stops, startX = -featherPx / 2, endX = featherPx / 2)
    }

    fun draw(scope: DrawScope, front: Float, strength: Float) {
        with(scope) {
            if (strength <= 0.001f) return
            val half = featherPx / 2
            for (r in 0 until layout.rows) {
                val along = front - layout.rowStart[r]
                if (along - half >= layout.rowLength[r]) continue
                val left = layout.rowLeft[r]
                val top = layout.rowTop[r]
                val width = layout.rowRight[r] - layout.rowLeft[r]
                val height = layout.rowBottom[r] - layout.rowTop[r]
                if (along + half <= 0f) {
                    drawRect(Color.Black, Offset(left, top), Size(width, height), alpha = strength, blendMode = BlendMode.DstOut)
                    continue
                }
                val x = layout.xOn(r, front)
                translate(left = x) {
                    drawRect(brushes[r], Offset(left - x, top), Size(width, height), alpha = strength, blendMode = BlendMode.DstOut)
                }
            }
        }
    }
}

private fun tightTrackingFits(text: String): Boolean = text.all { c ->
    !c.isLetter() || when (Character.UnicodeScript.of(c.code)) {
        Character.UnicodeScript.LATIN, Character.UnicodeScript.GREEK,
        Character.UnicodeScript.CYRILLIC, Character.UnicodeScript.COMMON -> true
        else -> false
    }
}

private val SIDE_BLEED = 24.dp
private val BLUR_BLEED = 24.dp
private const val LINE_LEAD_MS = 150L
private const val SCROLL_LEAD_MS = 220L
private const val LINE_STIFFNESS = 150f
private const val SWEEP_DIM = 0.42f
