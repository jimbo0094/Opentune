package com.opentune.data.lyrics

import com.opentune.data.Http
import java.util.Calendar
import java.util.TimeZone
import java.util.UUID
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.math.abs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.jsoup.Jsoup

private const val UA = "OpenTune (+https://github.com/justshivv/Opentune)"
private val json = Json { ignoreUnknownKeys = true }
private val http by lazy {
    Http.client.newBuilder()
        .callTimeout(8, java.util.concurrent.TimeUnit.SECONDS)
        .build()
}

private fun httpGet(url: String, headers: Map<String, String> = emptyMap()): String? =
    http.newCall(
        Request.Builder().url(url).apply {
            header("User-Agent", UA)
            headers.forEach { (k, v) -> header(k, v) }
        }.build(),
    ).execute().use { if (it.isSuccessful) it.body?.string() else null }

/**
 * BiniLyrics (`https://lyrics-api.binimum.org/`): Apple Music word-by-word TTML
 * matched by track/artist/album/duration or ISRC.
 */
internal object BiniLyrics {
    private const val API = "https://lyrics-api.binimum.org/"

    internal data class Hit(val isrc: String?, val lyricsUrl: String?)

    suspend fun identify(title: String, artist: String, album: String? = null, durationMs: Long = 0L, isrc: String? = null): Hit? {
        val cleaned = TrackNameCleaner.clean(title, artist)
        val url = API.toHttpUrl().newBuilder().apply {
            if (!isrc.isNullOrBlank()) {
                addQueryParameter("isrc", isrc)
            } else {
                addQueryParameter("track", cleaned.title)
                addQueryParameter("artist", cleaned.artist)
                if (!album.isNullOrBlank()) addQueryParameter("album", album)
                if (durationMs > 0) addQueryParameter("duration", (durationMs / 1000).toString())
            }
        }.build().toString()
        val body = runInterruptible(Dispatchers.IO) { httpGet(url) } ?: return null
        return parseHit(body)
    }

    suspend fun lookup(title: String, artist: String, durationMs: Long, album: String? = null, sharedHit: Hit? = null): Lyrics? {
        val hit = sharedHit ?: identify(title, artist, album, durationMs) ?: return null
        val lyricsUrl = hit.lyricsUrl ?: return null
        val ttml = runInterruptible(Dispatchers.IO) { httpGet(lyricsUrl) } ?: return null
        return parseTtmlResponse(ttml, durationMs)
    }

    internal fun parseHit(body: String): Hit? {
        val root = runCatching { json.parseToJsonElement(body) as? JsonObject }.getOrNull() ?: return null
        val first = (root["results"] as? JsonArray)?.firstOrNull() as? JsonObject ?: return null
        val isrc = (first["isrc"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        val lyricsUrl = (first["lyricsUrl"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
        return if (isrc != null || lyricsUrl != null) Hit(isrc, lyricsUrl) else null
    }

    internal fun parseLyricsUrl(body: String): String? = parseHit(body)?.lyricsUrl

    internal fun parseTtmlResponse(ttml: String, durationMs: Long): Lyrics? {
        if (!ttml.contains("<tt", ignoreCase = true)) return null
        val lines = Ttml.parse(ttml).takeIf { it.isNotEmpty() } ?: return null
        val length = Regex("""<body\b[^>]*\bdur="([^"]+)"""").find(ttml)?.groupValues?.get(1)?.let(Ttml::time)
        if (durationMs > 0 && length != null && length > 0 && abs(length - durationMs) > 8_000L) return null
        return Lyrics.Synced(lines, "BiniLyrics", recordingMs = length?.takeIf { it > 0 } ?: 0)
    }
}

/**
 * BetterLyrics Portato (`https://lyrics-api.boidu.dev/qq/getLyrics`):
 * QQ Music karaoke timings served through BetterLyrics.
 */
internal object BetterLyricsPortato {
    private const val API = "https://lyrics-api.boidu.dev/qq/getLyrics"
    private const val TOLERANCE_MS = 8_000L

    suspend fun lookup(title: String, artist: String, durationMs: Long, album: String? = null): Lyrics? {
        val cleaned = TrackNameCleaner.clean(title, artist)
        val url = API.toHttpUrl().newBuilder()
            .addQueryParameter("s", cleaned.title)
            .addQueryParameter("a", cleaned.artist)
            .apply {
                if (durationMs > 0) addQueryParameter("d", (durationMs / 1000).toString())
                if (!album.isNullOrBlank()) addQueryParameter("al", album)
            }
            .build().toString()
        val body = runInterruptible(Dispatchers.IO) { httpGet(url) } ?: return null
        return parse(body, durationMs)
    }

    internal fun parse(body: String, durationMs: Long): Lyrics? =
        parseProviderBody(body, "BetterLyrics Portato", durationMs, TOLERANCE_MS)
}

/**
 * Authenticated PaxSenix API routes (`api.paxsenix.org`): Spotify and Musixmatch,
 * with `lyrics/lrcget` fallback when the user provides an API key.
 */
internal object PaxsenixApi {
    private const val BASE = "https://api.paxsenix.org"

    suspend fun lookupSpotify(title: String, artist: String, durationMs: Long, apiKey: String): Lyrics? {
        val key = apiKey.removePrefix("Bearer ").removePrefix("bearer ").trim()
        if (key.isEmpty()) return null
        val cleaned = TrackNameCleaner.clean(title, artist)
        val searchUrl = "$BASE/spotify/search".toHttpUrl().newBuilder()
            .addQueryParameter("q", "${cleaned.title} ${cleaned.artist}".trim())
            .build().toString()
        val id = runInterruptible(Dispatchers.IO) { httpGet(searchUrl, mapOf("Authorization" to "Bearer $key")) }
            ?.let { runCatching { json.parseToJsonElement(it) }.getOrNull() }
            ?.let { bestCandidateId(it, cleaned.title, cleaned.artist, durationMs) }
        val direct = id?.let { trackId ->
            val url = "$BASE/lyrics/spotify".toHttpUrl().newBuilder().addQueryParameter("id", trackId).build().toString()
            runInterruptible(Dispatchers.IO) { httpGet(url, mapOf("Authorization" to "Bearer $key")) }
                ?.let { parsePayload(it, "PaxSenix: Spotify", durationMs) }
        }
        return direct ?: lookupGeneric(cleaned.title, cleaned.artist, durationMs, key, "PaxSenix: Spotify")
    }

    suspend fun lookupMusixmatch(title: String, artist: String, durationMs: Long, apiKey: String): Lyrics? {
        val key = apiKey.removePrefix("Bearer ").removePrefix("bearer ").trim()
        if (key.isEmpty()) return null
        val cleaned = TrackNameCleaner.clean(title, artist)
        val url = "$BASE/lyrics/musixmatch".toHttpUrl().newBuilder()
            .addQueryParameter("t", cleaned.title)
            .addQueryParameter("a", cleaned.artist)
            .apply { if (durationMs > 0) addQueryParameter("d", (durationMs / 1000).toString()) }
            .build().toString()
        val body = runInterruptible(Dispatchers.IO) { httpGet(url, mapOf("Authorization" to "Bearer $key")) }
        val direct = body?.let { parsePayload(it, "PaxSenix: Musixmatch", durationMs) }
        return direct ?: lookupGeneric(cleaned.title, cleaned.artist, durationMs, key, "PaxSenix: Musixmatch")
    }

    private suspend fun lookupGeneric(title: String, artist: String, durationMs: Long, key: String, source: String): Lyrics? {
        val url = "$BASE/lyrics/lrcget".toHttpUrl().newBuilder()
            .addQueryParameter("q", "$title $artist".trim())
            .build().toString()
        val body = runInterruptible(Dispatchers.IO) { httpGet(url, mapOf("Authorization" to "Bearer $key")) } ?: return null
        val root = runCatching { json.parseToJsonElement(body) as? JsonObject }.getOrNull()
        val docs = root?.get("lyrics") as? JsonArray
        if (docs == null || docs.isEmpty()) return parsePayload(body, source, durationMs)
        var bestLyrics: Lyrics? = null
        var bestScore = Int.MIN_VALUE
        for (doc in docs) {
            val raw = doc.toString()
            val parsed = parsePayload(raw, source, durationMs) ?: continue
            val cand = collectCandidates(doc).firstOrNull()
            val score = if (cand != null) {
                textScore(cand.title, title, 20, 10) + textScore(cand.artist, artist, 15, 5)
            } else 0
            if (score > bestScore) {
                bestScore = score
                bestLyrics = parsed
            }
        }
        return bestLyrics
    }

    internal fun parsePayload(raw: String, source: String, durationMs: Long): Lyrics? {
        parseTimedApple(raw, durationMs)?.takeIf { it.isNotEmpty() }?.let {
            return Lyrics.Synced(it, source)
        }
        val content = extractProviderContent(raw) ?: return null
        if (content.contains("<tt", ignoreCase = true) || content.contains("http://www.w3.org/ns/ttml", ignoreCase = true)) {
            val lines = Ttml.parse(content).takeIf { it.isNotEmpty() } ?: return null
            return Lyrics.Synced(lines, source)
        }
        val synced = LrcParser.parse(content, durationMs)
        if (synced.isNotEmpty()) return Lyrics.Synced(synced, source)
        return content.trim().takeIf { it.isNotEmpty() }?.let { Lyrics.Plain(it, source) }
    }

    internal fun parseTimedApple(raw: String, durationMs: Long): List<LyricLine>? {
        val root = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return null
        val rows = findTimedContent(root) ?: return null
        val out = ArrayList<LyricLine>(rows.size)
        for ((index, el) in rows.withIndex()) {
            val obj = el as? JsonObject ?: continue
            val start = (obj["timestamp"] as? JsonPrimitive)?.longOrNull ?: continue
            val wordArr = obj["text"] as? JsonArray ?: continue
            val nextStart = (rows.getOrNull(index + 1) as? JsonObject)?.let { (it["timestamp"] as? JsonPrimitive)?.longOrNull }
            val lineEnd = nextStart ?: (durationMs.takeIf { it > start } ?: (start + 4_000L))
            val words = mutableListOf<LyricWord>()
            val texts = mutableListOf<String>()
            var untimed = false
            for (i in wordArr.indices) {
                val wObj = wordArr[i] as? JsonObject ?: continue
                val wText = (wObj["text"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                if (wText.isEmpty()) continue
                texts += wText
                val ts = (wObj["timestamp"] as? JsonPrimitive)?.longOrNull
                if (ts == null) { untimed = true; continue }
                val nextW = wordArr.getOrNull(i + 1) as? JsonObject
                val end = (wObj["endtime"] as? JsonPrimitive)?.longOrNull
                    ?: (nextW?.get("timestamp") as? JsonPrimitive)?.longOrNull
                    ?: nextStart
                    ?: (ts + 800L)
                val part = (wObj["part"] as? JsonPrimitive)?.booleanOrNull == true
                words += LyricWord(if (part) wText else "$wText ", ts, maxOf(ts, end))
            }
            if (texts.isEmpty()) continue
            val fullText = if (untimed || words.isEmpty()) texts.joinToString(" ") else words.joinToString("") { it.text }.trim()
            val lineStart = minOf(start, words.firstOrNull()?.startMs ?: start)
            val resolvedWords = if (untimed || words.isEmpty()) LrcParser.spreadWords(fullText, lineStart, lineEnd) else words
            out += LyricLine(
                startMs = lineStart,
                endMs = maxOf(lineStart, lineEnd),
                text = fullText,
                words = resolvedWords,
                wordSynced = !untimed && words.isNotEmpty(),
            )
        }
        return out.takeIf { it.isNotEmpty() }
    }

    private fun findTimedContent(node: JsonElement): JsonArray? = when (node) {
        is JsonArray -> node.firstNotNullOfOrNull(::findTimedContent)
        is JsonObject -> {
            val content = node["content"] as? JsonArray
            if (content != null && content.any { it is JsonObject && "timestamp" in it }) content
            else node.values.firstNotNullOfOrNull(::findTimedContent)
        }
        else -> null
    }

    private data class Candidate(val id: String, val title: String, val artist: String, val durationMs: Long)

    private fun bestCandidateId(root: JsonElement, title: String, artist: String, durationMs: Long): String? {
        var best: Pair<Candidate, Int>? = null
        for (c in collectCandidates(root)) {
            var score = textScore(c.title, title, 20, 10) + textScore(c.artist, artist, 15, 5)
            if (durationMs > 0 && c.durationMs > 0) {
                val diff = abs(c.durationMs - durationMs)
                score += if (diff < 3_000L) 10 else if (diff < 10_000L) 5 else 0
            }
            if (best == null || score > best.second) best = c to score
        }
        return best?.takeIf { it.second >= 10 }?.first?.id
    }

    private fun collectCandidates(node: JsonElement, into: MutableList<Candidate> = mutableListOf()): List<Candidate> {
        when (node) {
            is JsonArray -> node.forEach { collectCandidates(it, into) }
            is JsonObject -> {
                val details = (node["attributes"] as? JsonObject) ?: node
                val id = firstString(node, "id", "trackId", "track_id", "realId")
                    ?: firstString(details, "id", "trackId", "track_id", "realId")
                val title = firstString(details, "name", "title", "trackName", "track_name")
                if (id != null && title != null) {
                    val artist = firstString(details, "artistName", "artist_name") ?: artistNames(details).orEmpty()
                    val dur = firstNumber(details, "durationInMillis", "durationMs", "duration_ms", "duration")
                    val durMs = if (dur <= 0) 0L else if (dur < 10_000L) dur * 1000L else dur
                    into += Candidate(id, title, artist, durMs)
                }
                node.values.forEach { collectCandidates(it, into) }
            }
            else -> Unit
        }
        return into
    }

    private fun firstString(o: JsonObject, vararg keys: String): String? =
        keys.firstNotNullOfOrNull { k -> (o[k] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() } }

    private fun firstNumber(o: JsonObject, vararg keys: String): Long =
        keys.firstNotNullOfOrNull { k -> (o[k] as? JsonPrimitive)?.doubleOrNull?.toLong() } ?: 0L

    private fun artistNames(o: JsonObject): String? {
        val a = o["artists"] ?: o["artist"] ?: return null
        return when (a) {
            is JsonPrimitive -> a.contentOrNull
            is JsonObject -> firstString(a, "name", "artistName", "title")
            is JsonArray -> a.mapNotNull { item ->
                when (item) {
                    is JsonPrimitive -> item.contentOrNull
                    is JsonObject -> firstString(item, "name", "artistName", "title")
                    else -> null
                }
            }.joinToString(", ").takeIf { it.isNotBlank() }
            else -> null
        }
    }

    private fun textScore(candidate: String, wanted: String, exact: Int, partial: Int): Int {
        val c = candidate.lowercase().trim()
        val w = wanted.lowercase().trim()
        if (c.isEmpty() || w.isEmpty()) return 0
        if (c == w) return exact
        return if (c.contains(w) || w.contains(c)) partial else 0
    }
}

/**
 * Musixmatch (`apic.musixmatch.com/ws/1.1`): line-synced subtitles and
 * word-by-word rich sync using Musixmatch's public web signing protocol.
 */
internal object Musixmatch {
    private const val API = "https://apic.musixmatch.com/ws/1.1"
    private const val APP_ID = "mobile-app-v1.0"
    private const val FALLBACK_SECRET = "f09016176ba43a1cfd1031fbd6b3d26c"
    private val guid = UUID.randomUUID().toString()
    @Volatile private var secret: String? = null
    @Volatile private var token: String? = null

    suspend fun lookup(title: String, artist: String, durationMs: Long): Lyrics? {
        val cleaned = TrackNameCleaner.clean(title, artist)
        val secs = durationMs / 1000L
        val searchUrl = "$API/track.search".toHttpUrl().newBuilder()
            .addQueryParameter("app_id", APP_ID)
            .addQueryParameter("format", "json")
            .addQueryParameter("q_track", cleaned.title)
            .addQueryParameter("q_artist", cleaned.artist)
            .addQueryParameter("f_has_lyrics", "1")
            .addQueryParameter("s_track_rating", "desc")
            .addQueryParameter("quorum_factor", "1")
            .addQueryParameter("page_size", "10")
            .addQueryParameter("page", "1")
            .build().toString()
        val searchBody = runInterruptible(Dispatchers.IO) { signedGet(searchUrl) } ?: return null
        val track = bestTrack(searchBody, cleaned.title, cleaned.artist, secs) ?: return null
        if (track.hasRichSync) {
            val richUrl = "$API/track.richsync.get".toHttpUrl().newBuilder()
                .addQueryParameter("app_id", APP_ID)
                .addQueryParameter("format", "json")
                .addQueryParameter("track_id", track.id.toString())
                .build().toString()
            val richBody = runInterruptible(Dispatchers.IO) { signedGet(richUrl) }
            val raw = (richBody?.get("richsync") as? JsonObject)?.let { (it["richsync_body"] as? JsonPrimitive)?.contentOrNull }
            if (!raw.isNullOrBlank()) {
                val lines = parseRichSync(raw, durationMs)
                if (lines.any { it.wordSynced }) return Lyrics.Synced(lines, "Musixmatch")
            }
        }
        if (!track.hasSubtitles) return null
        val subUrl = "$API/track.subtitle.get".toHttpUrl().newBuilder()
            .addQueryParameter("app_id", APP_ID)
            .addQueryParameter("format", "json")
            .addQueryParameter("track_id", track.id.toString())
            .addQueryParameter("subtitle_format", "mxm")
            .build().toString()
        val subBody = runInterruptible(Dispatchers.IO) { signedGet(subUrl) }
        val raw = (subBody?.get("subtitle") as? JsonObject)?.let { (it["subtitle_body"] as? JsonPrimitive)?.contentOrNull }
            ?: return null
        val lines = parseSubtitle(raw, durationMs)
        return lines.takeIf { it.isNotEmpty() }?.let { Lyrics.Synced(it, "Musixmatch") }
    }

    private data class TrackMatch(
        val id: Long,
        val hasSubtitles: Boolean,
        val hasRichSync: Boolean,
    )

    private fun bestTrack(body: JsonObject, title: String, artist: String, durationSec: Long): TrackMatch? {
        val list = (body["track_list"] as? JsonArray).orEmpty()
        var best: Pair<TrackMatch, Int>? = null
        val wantTitle = title.trim().lowercase()
        val wantArtist = artist.trim().lowercase()
        for (el in list) {
            val t = (el as? JsonObject)?.get("track") as? JsonObject ?: continue
            val id = (t["track_id"] as? JsonPrimitive)?.longOrNull ?: continue
            val name = (t["track_name"] as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase().orEmpty()
            val art = (t["artist_name"] as? JsonPrimitive)?.contentOrNull?.trim()?.lowercase().orEmpty()
            val len = (t["track_length"] as? JsonPrimitive)?.longOrNull
            var score = if (name == wantTitle) 80 else if (name.contains(wantTitle) || wantTitle.contains(name)) 40 else 0
            if (wantArtist.isNotEmpty() && art.contains(wantArtist)) score += 40
            if (durationSec > 0 && len != null && len > 0) {
                val diff = abs(len - durationSec)
                score += when {
                    diff <= 2 -> 30
                    diff <= 5 -> 15
                    diff <= 10 -> 5
                    else -> -20
                }
            }
            val match = TrackMatch(
                id = id,
                hasSubtitles = ((t["has_subtitles"] as? JsonPrimitive)?.intOrNull ?: 0) > 0,
                hasRichSync = ((t["has_richsync"] as? JsonPrimitive)?.intOrNull ?: 0) > 0,
            )
            if (best == null || score > best.second) best = match to score
        }
        return best?.first
    }

    internal fun parseRichSync(body: String, durationMs: Long): List<LyricLine> {
        val arr = runCatching { json.parseToJsonElement(body) as? JsonArray }.getOrNull() ?: return emptyList()
        val out = ArrayList<LyricLine>(arr.size)
        for (el in arr) {
            val o = el as? JsonObject ?: continue
            val ts = (o["ts"] as? JsonPrimitive)?.doubleOrNull ?: continue
            val te = (o["te"] as? JsonPrimitive)?.doubleOrNull ?: ts
            val lineStart = (ts * 1000.0).toLong()
            val lineEnd = maxOf(lineStart, (te * 1000.0).toLong())
            val fragments = (o["l"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
            val words = mutableListOf<LyricWord>()
            var prev = lineStart
            for (i in fragments.indices) {
                val frag = fragments[i]
                val c = (frag["c"] as? JsonPrimitive)?.contentOrNull ?: continue
                if (c.isEmpty()) continue
                val offset = (frag["o"] as? JsonPrimitive)?.doubleOrNull ?: 0.0
                val start = maxOf(lineStart, prev, ((ts + offset) * 1000.0).toLong())
                val nextOffset = (fragments.getOrNull(i + 1)?.get("o") as? JsonPrimitive)?.doubleOrNull
                val until = if (nextOffset != null) ((ts + nextOffset) * 1000.0).toLong() else lineEnd
                prev = start
                if (c.isNotBlank()) words += LyricWord(c, start, maxOf(start, minOf(lineEnd, until)))
            }
            val rawText = (o["x"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
            val text = rawText.ifEmpty { words.joinToString("") { it.text }.trim() }
            if (text.isEmpty()) continue
            val start = minOf(lineStart, words.firstOrNull()?.startMs ?: lineStart)
            out += LyricLine(
                startMs = start,
                endMs = maxOf(start, lineEnd.takeIf { it > start } ?: (durationMs.takeIf { it > start } ?: (start + 4_000L))),
                text = text,
                words = if (words.isNotEmpty()) words else LrcParser.spreadWords(text, start, lineEnd),
                wordSynced = words.isNotEmpty(),
            )
        }
        return out.sortedBy { it.startMs }
    }

    internal fun parseSubtitle(body: String, durationMs: Long): List<LyricLine> {
        val arr = runCatching { json.parseToJsonElement(body) as? JsonArray }.getOrNull() ?: return emptyList()
        val raw = arr.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            val text = (o["text"] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            val total = ((o["time"] as? JsonObject)?.get("total") as? JsonPrimitive)?.doubleOrNull ?: return@mapNotNull null
            (total * 1000.0).toLong() to text
        }.sortedBy { it.first }
        return raw.mapIndexed { i, (start, text) ->
            val end = raw.getOrNull(i + 1)?.first ?: (durationMs.takeIf { it > start } ?: (start + 4_000L))
            LyricLine(start, maxOf(start, end), text, LrcParser.spreadWords(text, start, end), wordSynced = false)
        }
    }

    private fun signedGet(baseUrl: String): JsonObject? {
        repeat(2) {
            val sec = fetchSecret()
            val tok = token ?: run {
                val tokUrl = "$API/token.get".toHttpUrl().newBuilder()
                    .addQueryParameter("app_id", APP_ID)
                    .addQueryParameter("guid", guid)
                    .addQueryParameter("format", "json")
                    .build().toString()
                val res = httpGet(sign(tokUrl, sec))?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
                val fetched = ((res?.get("message") as? JsonObject)?.get("body") as? JsonObject)?.get("user_token")
                    ?.let { (it as? JsonPrimitive)?.contentOrNull }
                token = fetched
                fetched
            } ?: return null
            val fullUrl = "$baseUrl&usertoken=${java.net.URLEncoder.encode(tok, "UTF-8")}"
            val res = httpGet(sign(fullUrl, sec))?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
            val msg = res?.get("message") as? JsonObject
            val status = ((msg?.get("header") as? JsonObject)?.get("status_code") as? JsonPrimitive)?.intOrNull
            if (msg != null && status != 401 && status != 402) return msg["body"] as? JsonObject
            token = null
            secret = null
        }
        return null
    }

    private fun fetchSecret(): String {
        secret?.let { return it }
        val resolved = runCatching {
            val page = httpGet("https://www.musixmatch.com/search") ?: return@runCatching FALLBACK_SECRET
            val script = Regex("""src=["']([^"']*/_next/static/chunks/pages/_app-[^"']+\.js)["']""", RegexOption.IGNORE_CASE)
                .find(page)?.groupValues?.get(1) ?: return@runCatching FALLBACK_SECRET
            val jsUrl = java.net.URI("https://www.musixmatch.com/search").resolve(script).toString()
            val js = httpGet(jsUrl) ?: return@runCatching FALLBACK_SECRET
            val encoded = Regex("""from\(\s*["']([^"']+)["']\s*\.split""").find(js)?.groupValues?.get(1)
                ?: return@runCatching FALLBACK_SECRET
            val decoded = String(java.util.Base64.getDecoder().decode(encoded.reversed())).trim()
            decoded.ifEmpty { FALLBACK_SECRET }
        }.getOrDefault(FALLBACK_SECRET)
        secret = resolved
        return resolved
    }

    private fun sign(url: String, sec: String): String {
        val normalized = url.replace("%20", "+").replace(" ", "+")
        val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC"))
        val date = "%04d%02d%02d".format(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH) + 1, cal.get(Calendar.DAY_OF_MONTH))
        val mac = Mac.getInstance("HmacSHA256").apply {
            init(SecretKeySpec(sec.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        }
        val sig = java.util.Base64.getEncoder().encodeToString(mac.doFinal("$normalized$date".toByteArray(Charsets.UTF_8)))
        return "$normalized&signature=${java.net.URLEncoder.encode(sig, "UTF-8")}&signature_protocol=sha256"
    }
}

/**
 * Genius (`genius.com`): plain-text lyrics scraped from song pages as a late fallback.
 */
internal object Genius {
    private val NOISE = Regex(
        """\s*[(\[]\s*(?:from|feat\.?|ft\.?|featuring|with|prod\.?|produced by|official|lyrical|video|audio|remix|music video|visualizer|mv|hd|4k|hq|full song)[^)\]]*[)\]]|\s*\b(?:official\s+(?:music\s+)?(?:video|audio)|lyrical(?:\s+video)?|full\s+song|4k\s+video|hd\s+video|music\s+video)\b""",
        RegexOption.IGNORE_CASE,
    )

    private fun clean(s: String): String =
        s.replace(Regex("""[♪♫★☆【】《》「」~_]"""), " ")
            .replace(NOISE, " ")
            .replace(Regex("""\b(?:prod(?:uced)?\.?(?:\s+by)?)\s+.*$""", RegexOption.IGNORE_CASE), " ")
            .substringBefore(" | ")
            .replace(Regex("""\s+"""), " ")
            .trim()
            .ifEmpty { s.trim() }

    suspend fun lookup(title: String, artist: String): Lyrics? {
        val tClean = clean(title)
        val aClean = clean(artist)
        val bare = tClean.replace(Regex("""\s*[(\[].*?[)\]]"""), " ")
            .replace(Regex("""[^\p{L}\p{N}\s]"""), " ")
            .replace(Regex("""\s+"""), " ")
            .trim()
        val attempts = linkedSetOf("$aClean $tClean".trim(), "$aClean $bare".trim(), bare.ifEmpty { tClean })
        for (query in attempts) {
            if (query.isBlank()) continue
            val searchUrl = "https://genius.com/api/search/multi".toHttpUrl().newBuilder()
                .addQueryParameter("q", query)
                .build().toString()
            val body = runInterruptible(Dispatchers.IO) { httpGet(searchUrl) } ?: continue
            val hitUrl = bestHitUrl(body, bare.ifEmpty { tClean }, aClean) ?: continue
            val html = runInterruptible(Dispatchers.IO) { httpGet(hitUrl) } ?: continue
            val text = parseHtml(html)
            if (!text.isNullOrBlank()) return Lyrics.Plain(text, "Genius")
        }
        return null
    }

    internal fun bestHitUrl(searchJson: String, title: String, artist: String): String? {
        val root = runCatching { json.parseToJsonElement(searchJson) as? JsonObject }.getOrNull() ?: return null
        val sections = ((root["response"] as? JsonObject)?.get("sections") as? JsonArray).orEmpty()
        val hits = sections.asSequence()
            .filterIsInstance<JsonObject>()
            .firstOrNull { (it["type"] as? JsonPrimitive)?.contentOrNull == "song" }
            ?.get("hits")?.let { it as? JsonArray }
            .orEmpty()
        val t = title.lowercase()
        val a = artist.lowercase()
        var best: Pair<String, Int>? = null
        for (h in hits) {
            val res = (h as? JsonObject)?.get("result") as? JsonObject ?: continue
            val url = (res["url"] as? JsonPrimitive)?.contentOrNull ?: continue
            val ht = (res["title"] as? JsonPrimitive)?.contentOrNull.orEmpty().lowercase()
            val ha = (res["artist_names"] as? JsonPrimitive)?.contentOrNull.orEmpty().lowercase()
            val titleMatch = t.isNotEmpty() && (ht == t || ht.contains(t) || t.contains(ht))
            val artistMatch = a.isNotEmpty() && (ha == a || ha.contains(a) || a.contains(ha))
            if (!titleMatch && !artistMatch) continue
            var score = (if (ht == t) 50 else if (titleMatch) 25 else 0) +
                (if (artistMatch) (if (ha == a) 40 else 20) else 0)
            val path = (res["path"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            if (path.contains("translation", ignoreCase = true) && !t.contains("translation")) score -= 30
            if (path.contains("tracklist", ignoreCase = true) || path.contains("album-art", ignoreCase = true)) score -= 50
            if (score > 0 && (best == null || score > best.second)) best = url to score
        }
        return best?.first
    }

    internal fun parseHtml(html: String): String? {
        val doc = Jsoup.parse(html)
        var containers = doc.select("div[data-lyrics-container=true]")
        if (containers.isEmpty()) containers = doc.select("div.lyrics")
        if (containers.isEmpty()) return null
        val text = buildString {
            for (c in containers) {
                c.select("[data-exclude-from-selection=true], [class*=LyricsHeader__Container], [class*=SongBioPreview], [class*=InreadAd], button, script, style").remove()
                c.select("br").forEach { it.replaceWith(org.jsoup.nodes.TextNode("\n")) }
                append(c.wholeText())
                append('\n')
            }
        }
        val cleaned = text
            .replace("\u00A0", " ")
            .replace("\uFEFF", "")
            .replace(Regex("""\d*You might also like""", RegexOption.IGNORE_CASE), "")
            .trim()
            .replace(Regex("""\d*Embed\s*$""", RegexOption.IGNORE_CASE), "")
            .trim()
        val out = mutableListOf<String>()
        for (raw in cleaned.lines()) {
            val line = raw.trim().replace(Regex("""\d*Embed\s*$""", RegexOption.IGNORE_CASE), "").trim()
            if (line.isEmpty()) {
                if (out.isNotEmpty() && out.last().isNotEmpty()) out += ""
            } else {
                out += LyricsQuality.unescape(line)
            }
        }
        while (out.isNotEmpty() && out.first().isEmpty()) out.removeAt(0)
        while (out.isNotEmpty() && out.last().isEmpty()) out.removeAt(out.lastIndex)
        return out.joinToString("\n").takeIf { it.isNotBlank() }
    }
}

private val PROVIDER_KEYS = listOf(
    "ttml", "ttmlContent", "lyrics", "lrc", "content", "text", "plainLyrics", "syncedLyrics",
    "line", "lines", "lyric", "data", "result", "response",
)

internal fun parseProviderBody(raw: String, source: String, durationMs: Long, toleranceMs: Long = 8_000L): Lyrics? {
    val content = extractProviderContent(raw) ?: return null
    if (content.contains("<tt", ignoreCase = true) || content.contains("http://www.w3.org/ns/ttml", ignoreCase = true)) {
        val length = Regex("""<body\b[^>]*\bdur="([^"]+)"""").find(content)?.groupValues?.get(1)?.let(Ttml::time)
        if (durationMs > 0 && length != null && length > 0 && abs(length - durationMs) > toleranceMs) return null
        val lines = Ttml.parse(content).takeIf { it.isNotEmpty() } ?: return null
        return Lyrics.Synced(lines, source, recordingMs = length?.takeIf { it > 0 } ?: 0)
    }
    val lines = LrcParser.parse(content, durationMs)
    return if (lines.isNotEmpty()) Lyrics.Synced(lines, source)
    else content.trim().takeIf { it.isNotEmpty() }?.let { Lyrics.Plain(it, source) }
}

private fun extractProviderContent(raw: String): String? {
    var value = raw.replace("\uFEFF", "").trim()
    if (value.startsWith("```")) {
        val lines = value.lines().drop(1).toMutableList()
        if (lines.lastOrNull()?.trim() == "```") lines.removeAt(lines.lastIndex)
        value = lines.joinToString("\n").trim()
    }
    if (value.isEmpty()) return null
    val parsed = runCatching { json.parseToJsonElement(value) }.getOrNull() ?: return value
    return extractJsonString(parsed)?.trim()?.takeIf { it.isNotEmpty() }
}

private fun extractJsonString(el: JsonElement): String? = when (el) {
    is JsonPrimitive -> {
        val text = el.contentOrNull?.trim() ?: return null
        val nested = runCatching { json.parseToJsonElement(text) }.getOrNull()
        if (nested is JsonObject || nested is JsonArray) extractJsonString(nested) else text
    }
    is JsonArray -> el.mapNotNull(::extractJsonString).joinToString("\n").takeIf { it.isNotBlank() }
    is JsonObject -> {
        val isError = (el["isError"] as? JsonPrimitive)?.booleanOrNull == true
        val okFalse = (el["ok"] as? JsonPrimitive)?.booleanOrNull == false
        val errEl = el["error"]
        val hasError = errEl != null && (errEl as? JsonPrimitive)?.booleanOrNull != false && (errEl as? JsonPrimitive)?.contentOrNull != ""
        if (isError || okFalse || hasError) null
        else PROVIDER_KEYS.firstNotNullOfOrNull { k -> el[k]?.let(::extractJsonString) }
            ?: el["metadata"]?.let(::extractJsonString)
            ?: el["words"]?.let(::extractJsonString)
    }
}
