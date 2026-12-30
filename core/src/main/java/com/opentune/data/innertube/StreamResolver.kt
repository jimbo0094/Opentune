package com.opentune.data.innertube

import android.os.SystemClock
import com.opentune.data.TrackLog
import com.opentune.data.Http
import com.opentune.data.LoudnessStore
import com.opentune.data.NerdStats
import com.opentune.data.cloud.CloudProxy
import com.opentune.data.cloud.CloudProxyMode
import com.opentune.data.settings.AppSettings
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.ConnectionPool
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.RequestBody.Companion.toRequestBody
import org.schabi.newpipe.extractor.MediaFormat
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import org.schabi.newpipe.extractor.exceptions.AccountTerminatedException
import org.schabi.newpipe.extractor.exceptions.AgeRestrictedContentException
import org.schabi.newpipe.extractor.exceptions.GeographicRestrictionException
import org.schabi.newpipe.extractor.exceptions.PaidContentException
import org.schabi.newpipe.extractor.exceptions.PrivateContentException
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException
import org.schabi.newpipe.extractor.exceptions.SignInConfirmNotBotException
import org.schabi.newpipe.extractor.exceptions.SoundCloudGoPlusContentException
import org.schabi.newpipe.extractor.exceptions.UnsupportedContentInCountryException
import org.schabi.newpipe.extractor.exceptions.YoutubeMusicPremiumContentException
import com.opentune.data.comments.SongComments
import com.opentune.data.isYouTubeId
import kotlinx.serialization.json.intOrNull
import org.schabi.newpipe.extractor.services.youtube.YoutubeJavaScriptPlayerManager
import org.schabi.newpipe.extractor.stream.AudioStream
import org.schabi.newpipe.extractor.stream.DeliveryMethod
import org.schabi.newpipe.extractor.stream.VideoStream as NewPipeVideoStream
import java.io.IOException
import java.net.URLDecoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.Locale

/**
 * Turns a videoId into a URL ExoPlayer can actually stream.
 *
 * Three things make or break this, and the order they are attempted in matters
 * as much as the mechanics of each:
 *
 *  1. **Which endpoint asks.** The `youtubei/v1/player` POST is one small JSON
 *     round trip. The watch page — what a full extractor scrape fetches — is
 *     several hundred kilobytes of HTML and is rate-shaped: under load Google
 *     answers its headers immediately and then feeds the body out over tens of
 *     seconds, or simply stops sending and never closes. That shaping is
 *     invisible as an error and reads to a listener as endless buffering, so
 *     the scrape is kept off the hot path entirely — see [newPipeUrl], the
 *     failsafe of last resort.
 *
 *  2. **Which client asks.** Google turns identities away without notice and
 *     without pattern: the client that works today answers `LOGIN_REQUIRED`
 *     next month. So [CLIENTS] is walked rather than trusted, the one that last
 *     worked is tried first, and one that is refused for a track is stood down
 *     for that track for a while.
 *
 *  3. **Whether the URL is real.** Every googlevideo URL carries an `n`
 *     parameter which, sent as-is, gets the response throttled to a crawl or
 *     refused with 403; it has to be transformed by running YouTube's own
 *     player JavaScript, which is what NewPipe's [YoutubeJavaScriptPlayerManager]
 *     does. That can fail quietly, and a URL can be dead on arrival for reasons
 *     no amount of care predicts — so nothing is handed to the player, or
 *     cached, until a single byte has been fetched from it. See [probe].
 */
object StreamResolver {

    private const val TAG = "OpenTune"

    /** Past this, an extractor fetch is worth flagging rather than just noting. */
    private const val SLOW_FETCH_MS = 2000L

    /** See [OkHttpDownloader.execute] — the one request the extractor is not allowed to make. */
    private const val NEXT_ENDPOINT = "/youtubei/v1/next"

    /** Well-formed, empty, and over the library's fifty-character floor. */
    private const val EMPTY_NEXT_RESPONSE =
        """{"responseContext":{},"contents":{},"currentVideoEndpoint":{},"trackingParams":""}"""

    /**
     * Player clients in the order they are worth asking, cheapest and most
     * reliable first — an order taken from what the live endpoint actually
     * answers, not from what ought to work.
     *
     * The four at the top return plain `url` fields, so a stream is one POST
     * away with no player JavaScript involved at all. [PlayerClient.ANDROID]
     * below them hands back ciphered formats, costing a download of that
     * JavaScript and a signature to solve. See each entry in [PlayerClient].
     *
     * No web client appears here. `WEB_REMIX` was the tail of this list and
     * paid for itself in neither reliability nor speed — always ciphered,
     * usually refused, and reached only on tracks that were already failing,
     * where the one thing left worth spending is time. [newPipeUrl] is the
     * last resort instead.
     *
     * The gating that decides which of these answers is applied per network,
     * not globally — an identity refused on one connection is served on
     * another — which is the whole reason this is a list and why the order is
     * only a starting guess that [clientOrder] corrects from experience.
     *
     * TVHTML5 (Cobalt v7) is first because it works on flagged IPs without
     * PO Token — the most reliable client as of July 2026.
     */
    private val CLIENTS = listOf(
        PlayerClient.ANDROID_MUSIC,
        PlayerClient.TVHTML5,
        PlayerClient.ANDROID_VR,
        PlayerClient.ANDROID_VR_LEGACY,
        PlayerClient.IOS,
        PlayerClient.IOS_RECENT,
        PlayerClient.ANDROID,
    )

    /** Clients ordered for progressive widescreen music video streams (unciphered VR/iOS/Music before fallback TV/Android). */
    private val VIDEO_CLIENTS = listOf(
        PlayerClient.ANDROID_VR,
        PlayerClient.ANDROID_VR_LEGACY,
        PlayerClient.IOS,
        PlayerClient.IOS_RECENT,
        PlayerClient.ANDROID_MUSIC,
        PlayerClient.TVHTML5,
        PlayerClient.ANDROID,
    )

    /** NewPipe needs a Downloader; reuse the app's single OkHttp client. */
    private class OkHttpDownloader : Downloader() {
        override fun execute(request: Request): Response {
            // The `next` endpoint answers "what plays after this" — related
            // videos and the autoplay queue. `fetchPage()` asks for it
            // unconditionally while building a StreamExtractor, and this app
            // never reads the answer: it is here for [audioStreams] and gets
            // its own up-next from [Innertube.next] on a different client.
            //
            // Declining it is worth a special case because of what it costs.
            // Measured across extractions, every other request in the chain
            // lands in 110-670ms, while this one takes seven seconds or simply
            // hangs — it was the single request behind
            // `extractor fetch FAILED after 12004ms`, and since one hung call
            // fails the whole attempt, an endpoint nothing here reads was
            // deciding whether a track played at all.
            //
            // Answered with an empty-but-well-formed envelope rather than an
            // error, so nothing downstream treats it as a failed fetch; NewPipe
            // finds no related items, which is exactly as many as are wanted.
            // It has to be this padded: the library rejects any JSON body under
            // fifty characters outright with "JSON response is too short", so a
            // bare `{}` fails the whole extraction rather than quietly
            // returning nothing.
            if (NEXT_ENDPOINT in request.url()) {
                return Response(200, "OK", emptyMap(), EMPTY_NEXT_RESPONSE, request.url())
            }
            val builder = okhttp3.Request.Builder()
                .method(request.httpMethod(), request.dataToSend()?.toRequestBody())
                .url(request.url())

            var hasUserAgent = false
            request.headers().forEach { (name, values) ->
                if (name.equals("User-Agent", ignoreCase = true) && values.isNotEmpty()) {
                    hasUserAgent = true
                }
                when {
                    values.size > 1 -> {
                        builder.removeHeader(name)
                        values.forEach { builder.addHeader(name, it) }
                    }
                    values.size == 1 -> builder.header(name, values[0])
                }
            }
            if (!hasUserAgent) {
                // Chrome, not Firefox: NewPipe's own internal fetches — the
                // player JS included — go out under whatever this default is.
                // PixelMusic-ref's equivalent downloader defaults to this same
                // Chrome UA and does not hit the "Could not parse
                // deobfuscation function" failure this app was getting on the
                // identical video and NewPipeExtractor version; a Firefox UA
                // here is the one input that differed.
                builder.header(
                    "User-Agent",
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                        "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
                )
            }

            // Every byte NewPipe fetches passes through here, and until this
            // line none of it was visible: an extraction that took thirty
            // seconds reported thirty seconds, with nothing to say whether that
            // was one shaped watch page, a player POST, or the player
            // JavaScript. Naming the request and its size is what makes the
            // difference between measuring the step and guessing at it.
            val requestStart = SystemClock.elapsedRealtime()
            val response = try {
                extractorClient.newCall(builder.build()).execute()
            } catch (e: Exception) {
                // The one that matters most, and the one a log written only on
                // the way out never sees: a request that times out or is torn
                // down produces no line at all, so an extraction killed by a
                // single hung call looks like an extraction that was slow for
                // no reason. Named here, then rethrown unchanged.
                TrackLog.w(
                    TAG,
                    "extractor fetch FAILED after ${SystemClock.elapsedRealtime() - requestStart}ms " +
                        "${request.httpMethod()} ${request.url()}: ${e.javaClass.simpleName}: ${e.message}",
                )
                throw e
            }
            val took = SystemClock.elapsedRealtime() - requestStart
            if (took > SLOW_FETCH_MS) {
                TrackLog.w(TAG, "extractor fetch ${took}ms ${request.httpMethod()} ${request.url()}")
            } else {
                TrackLog.d(TAG, "extractor fetch ${took}ms ${request.httpMethod()} ${request.url()}")
            }
            if (response.code == 429) {
                response.close()
                throw ReCaptchaException("reCaptcha Challenge requested", request.url())
            }
            return Response(
                response.code,
                response.message,
                response.headers.toMultimap(),
                response.body?.string(),
                response.request.url.toString(),
            )
        }
    }

    private val init by lazy { NewPipe.init(OkHttpDownloader()) }

    /**
     * The extractor's own leash on [Http.client].
     *
     * Everything NewPipe fetches — the watch page above all — goes out through
     * here, and [Http.client] sets no `callTimeout` at all. Its 30-second read
     * timeout does not stand in for one: a read timeout is per read, so a
     * response that yields a few bytes at a time resets it forever and the call
     * never ends. That is not a hypothetical failure mode but the exact shaping
     * this file's header describes Google applying to the watch page, and it
     * was observed doing it — an extraction that simply never returned, twice
     * in a row, leaving a track buffering until ExoPlayer gave up and retried
     * into the same wall. Unbounded is the one thing this call must not be,
     * because it is the failsafe: nothing runs after it.
     *
     * It gets its **own connection pool**, and that is the point of it rather
     * than a detail. Sharing [Http.client]'s pool means the watch-page GET can
     * be handed a connection to `www.youtube.com` left over from an Innertube
     * `player` POST, and a pooled connection that the far end has quietly
     * stopped answering does not fail — it hangs, silently, until something
     * times it out. `retryOnConnectionFailure` cannot save it, because nothing
     * is failing. That is exactly the shape the measurements have: a first
     * attempt that burns the whole ceiling and a second, on a fresh connection,
     * that succeeds in 2.2 seconds. Its own pool means extraction never
     * inherits a socket some other part of the app finished with.
     *
     * Sharing the pool was never required, either. The address-family argument
     * in [Http] is about a googlevideo media fetch matching the `player`
     * request that minted its URL; this fetches HTML from `www.youtube.com`,
     * and the googlevideo URL it comes back with is fetched later through
     * [Http.client] regardless.
     *
     * The ceiling is sized against a healthy extraction — about two seconds —
     * rather than against patience. Twelve is generous enough that a merely
     * slow page still completes, and short enough that a hung one costs a few
     * seconds before [EXTRACTION_ATTEMPTS] tries again on a new connection,
     * instead of half a minute of silence.
     */
    private val extractorClient by lazy {
        Http.client.newBuilder()
            // Short, because a connection this app is *not* using is a
            // connection going stale. The observed failure is a request that
            // gets no response at all and dies on the ceiling exactly — twelve
            // thousand and one milliseconds, over and over, on three different
            // endpoints. That is not a slow server, it is a socket the far side
            // (or a NAT on the way) has silently dropped while it sat idle
            // between tracks, being handed to the next request as though it
            // were good. Half a minute of keepalive is short enough that most
            // are re-established rather than resurrected.
            .connectionPool(ConnectionPool(4, 30, TimeUnit.SECONDS))
            // And for the ones that go stale while held: HTTP/2 pings make the
            // client notice a dead peer itself, in seconds, instead of waiting
            // out a response that is never coming. These endpoints are all
            // HTTP/2, so this is the mechanism actually available for detecting
            // it rather than merely giving up on it.
            .pingInterval(PING_INTERVAL_SECONDS, TimeUnit.SECONDS)
            .callTimeout(EXTRACTOR_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    private const val PING_INTERVAL_SECONDS = 5L

    /**
     * Sized so that giving up and trying again is cheaper than waiting.
     *
     * A healthy extractor request lands in 100-700ms and the retry that follows
     * a hung one has, every time it has been watched, succeeded immediately —
     * so the ceiling is not protecting a slow-but-viable request, it is deciding
     * how long a dead connection costs. At twelve seconds one stall turned a
     * four-second start into twenty-six; at five, the same stall costs about
     * six seconds all in.
     */
    private const val EXTRACTOR_TIMEOUT_SECONDS = 5L

    /**
     * @return a directly streamable URL that has been proven to serve bytes,
     *   or throws with a reason worth showing.
     *
     * Results are held briefly — see [recent]. Resolving is the slow part of
     * starting a track, and ExoPlayer asks again for every re-open: each seek
     * outside the buffer, and each range the cache fills in.
     */
    suspend fun resolve(videoId: String): String {
        init

        recent[videoId]
            ?.takeIf { SystemClock.elapsedRealtime() - it.at < URL_TTL_MS }
            ?.let { return it.url }

        // A verdict, not a failure: asking again cannot change the answer, so
        // every caller after the first is told so without a request being sent.
        // See [rememberUnplayable] for why this is the fix for "stuck loading".
        unplayableReason(videoId)?.let { throw PermanentlyUnplayableException(it) }

        val stream = coalescedResolve(videoId)

        // The container carries no bitrate field, so this is the only place the
        // real figure is ever known.
        NerdStats.onStreamPicked(videoId, stream.kbps)
        remember(videoId, stream.url)
        served[videoId] = stream
        return stream.url
    }

    /** A music video stream together with its own synced audio track (when adaptive). */
    data class VideoStream(
        val videoId: String,
        val url: String,
        val width: Int,
        val height: Int,
        val kbps: Int,
        val mimeType: String,
        val durationMs: Long,
        val audioUrl: String? = null,
        val audioKbps: Int = 0,
        val audioMimeType: String? = null,
    )

    /** Returns an unexpired cached [VideoStream] for [videoId] without hitting the network. */
    fun peekCachedVideo(videoId: String): VideoStream? {
        val cached = recentVideos[videoId] ?: return null
        val ttl = if (cached.stream != null) URL_TTL_MS else VIDEO_MISS_TTL_MS
        return if (SystemClock.elapsedRealtime() - cached.at < ttl) cached.stream else null
    }

    /** True when [videoId] was recently confirmed to have no widescreen music video. */
    fun isVideoCachedUnavailable(videoId: String): Boolean {
        val cached = recentVideos[videoId] ?: return false
        return cached.stream == null && SystemClock.elapsedRealtime() - cached.at < VIDEO_MISS_TTL_MS
    }

    /**
     * Resolves a widescreen music video stream for [videoId] from enabled Protocol v2 `video`
     * add-ons (matching cross-addon tracks by [title], [artist], and [durationSec] when needed).
     * Returns `null` when no video add-on can serve this track or when no widescreen video exists.
     */
    suspend fun resolveMusicVideo(
        videoId: String,
        maxHeight: Int = com.opentune.data.addons.DeviceVideoCapabilities.current.maxHeight,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): VideoStream? {
        init
        if (videoId.isBlank() || !com.opentune.data.addons.AddonCatalog.supportsVideo(videoId)) return null
        val now = SystemClock.elapsedRealtime()
        recentVideos[videoId]?.let { cached ->
            val ttl = if (cached.stream != null) URL_TTL_MS else VIDEO_MISS_TTL_MS
            if (now - cached.at < ttl) return cached.stream
        }
        return coalescedVideoResolve(videoId, maxHeight, title, artist, durationSec).also { found ->
            rememberVideo(videoId, found)
        }
    }

    private suspend fun coalescedVideoResolve(
        videoId: String,
        maxHeight: Int,
        title: String? = null,
        artist: String? = null,
        durationSec: Int = 0,
    ): VideoStream? {
        val codecs = com.opentune.data.addons.DeviceVideoCapabilities.current.codecsCsv
        val key = "$videoId@$maxHeight:$codecs"
        inFlightVideos[key]?.let { return it.await() }
        val walk = resolverScope.async(TrackLog.about(videoId), start = CoroutineStart.LAZY) {
            if (!com.opentune.data.addons.AddonCatalog.supportsVideo(videoId)) return@async null
            val av = com.opentune.data.addons.AddonCatalog.resolveVideo(
                songId = videoId,
                maxHeight = maxHeight,
                codecs = codecs,
                title = title,
                artist = artist,
                durationSec = durationSec,
            ) ?: return@async null
            VideoStream(
                videoId = av.videoId.ifBlank { videoId },
                url = av.url,
                width = av.width,
                height = av.height,
                kbps = 0,
                mimeType = av.mimeType,
                durationMs = 0L,
                audioUrl = av.audioUrl,
                audioKbps = 0,
                audioMimeType = av.audioMimeType,
            )
        }
        val running = inFlightVideos.putIfAbsent(key, walk)
        if (running != null) {
            walk.cancel()
            return running.await()
        }
        walk.invokeOnCompletion { inFlightVideos.remove(key, walk) }
        walk.start()
        return walk.await()
    }

    private val inFlightVideos = ConcurrentHashMap<String, Deferred<VideoStream?>>()

    // ---- Quality upgrade ------------------------------------------------------

    /** The stream each track started on, so a better one can be recognised. */
    private val served = ConcurrentHashMap<String, Stream>()
    private val sourceEngines = ConcurrentHashMap<String, String>()
    private val upgradeInfo = ConcurrentHashMap<String, Pair<Stream, String>>()
    fun engineFor(videoId: String, upgraded: Boolean = false): String? =
        if (upgraded) upgradeInfo[videoId]?.second else sourceEngines[videoId]
    fun bitrateFor(videoId: String, upgraded: Boolean = false): Int? =
        (if (upgraded) upgradeInfo[videoId]?.first else served[videoId])?.kbps

    /** Better streams found while a track played, ready for the swap. */
    private val upgrades = ConcurrentHashMap<String, Resolved>()

    private fun Stream.score(): Double =
        if ("opus" in mimeType.lowercase(Locale.ROOT)) kbps * OPUS_EFFICIENCY else kbps.toDouble()

    /** A lossy alternative must beat the actual YouTube rendition and respect its network ceiling. */
    fun worthExternalUpgrade(videoId: String, kbps: Int): Boolean {
        if (kbps > AppSettings.effectiveAudioQuality.maxKbps) return false
        val current = served[videoId] ?: return false
        if (upgrades.containsKey(videoId)) return false // Do not replace a pinned Premium upgrade.
        return kbps - current.score() >= UPGRADE_MIN_GAIN
    }

    /**
     * Looks for a clearly better copy of [videoId] than the one it started on:
     * the signed-in account's own formats (Premium's 256 kbps Opus and AAC
     * only come that way) and, when the start was AAC, InnerTubeX's Opus.
     * "Clearly" is [UPGRADE_MIN_GAIN] in AAC-equivalent kbps, so a swap is
     * always one you can hear. Every candidate is probed like any stream.
     *
     * @return true when an upgrade is pinned for [resolveUpgrade].
     */
    suspend fun findUpgrade(videoId: String, force: Boolean = false): Boolean = withContext(TrackLog.about(videoId)) {
        val current = served[videoId] ?: return@withContext false
        if (upgrades[videoId]?.let { SystemClock.elapsedRealtime() - it.at < URL_TTL_MS } == true) return@withContext true
        val maxKbps = AppSettings.effectiveAudioQuality.maxKbps
        val candidates = buildList {
            runCatching { webStream(videoId, ::rankForPlayback, authenticated = true) }.getOrNull()?.let { add(it to "YouTube Music · your account") }
            if ("opus" !in current.mimeType.lowercase(Locale.ROOT)) innerTubeXStream(videoId, maxKbps)?.let { add(it to "YouTube Music") }
        }.filter { it.first.kbps <= maxKbps && it.first.url != current.url }
        val selected = candidates.maxByOrNull { it.first.score() } ?: return@withContext false
        val best = selected.first
        val gain = best.score() - current.score()
        if (!force && gain < UPGRADE_MIN_GAIN || gain <= 0) return@withContext false
        TrackLog.d(TAG, "upgrade for $videoId: ${current.kbps} kbps ${current.mimeType} -> ${best.kbps} kbps ${best.mimeType}")
        upgrades[videoId] = Resolved(best.url, SystemClock.elapsedRealtime())
        upgradeInfo[videoId] = selected
        UpgradedTracks.add(videoId)
        true
    }

    /** Whether [videoId] already has a fresh pinned upgrade URL ready for [resolveUpgrade]. */
    fun hasFreshUpgrade(videoId: String): Boolean =
        upgrades[videoId]?.let { SystemClock.elapsedRealtime() - it.at < URL_TTL_MS } == true

    /**
     * Quietly pre-fetches and caches an upgraded YouTube stream for an upcoming
     * track before playback reaches it, so it can start directly on the upgraded
     * URI without starting on a lower rendition first.
     */
    suspend fun prefetchUpgrade(videoId: String): Boolean = withContext(TrackLog.about(videoId)) {
        init
        if (hasFreshUpgrade(videoId)) {
            UpgradedTracks.add(videoId)
            return@withContext true
        }
        if (unplayableReason(videoId) != null) return@withContext false
        if (served[videoId] != null) return@withContext findUpgrade(videoId)
        val maxKbps = AppSettings.effectiveAudioQuality.maxKbps
        val account = runCatching { webStream(videoId, ::rankForPlayback, authenticated = true) }.getOrNull()
            ?.takeIf { it.kbps <= maxKbps } ?: return@withContext false
        TrackLog.d(TAG, "prefetched upgrade for $videoId: ${account.kbps} kbps ${account.mimeType}")
        upgrades[videoId] = Resolved(account.url, SystemClock.elapsedRealtime())
        upgradeInfo[videoId] = account to "YouTube Music · your account"
        UpgradedTracks.add(videoId)
        true
    }

    /**
     * The URL for an upgraded track: the pinned one while it's fresh,
     * otherwise a new search, otherwise the normal stream.
     */
    suspend fun resolveUpgrade(videoId: String): String {
        upgrades[videoId]?.takeIf { SystemClock.elapsedRealtime() - it.at < URL_TTL_MS }?.let { return it.url }
        if (served[videoId] == null) resolve(videoId)
        if (findUpgrade(videoId, force = true)) upgrades[videoId]?.let { return it.url }
        return resolve(videoId)
    }

    /**
     * Forgets [videoId]'s upgrade after its better stream failed in play, so
     * the track goes back to, and stays on, the stream it started on.
     */
    fun dropUpgrade(videoId: String) {
        upgrades.remove(videoId)
        upgradeInfo.remove(videoId)
        UpgradedTracks.remove(videoId)
    }

    /** Kbps and codec the current stream started on, for the menu's "Upgrade quality" row. */
    fun servedLabel(videoId: String): String? = served[videoId]?.let { "${it.kbps} kbps ${if ("opus" in it.mimeType) "Opus" else "AAC"}" }

    /**
     * A track this app cannot play, for a reason that will read the same in ten
     * seconds — an age gate no session gets past, a takedown, a region block.
     *
     * Its own type because everything above the resolver has to be able to tell
     * it apart from a failure worth retrying, and the layers in between are
     * ExoPlayer's: a load error carries whatever exception it was given and
     * nothing else, so the distinction has to travel in the type. See
     * [PlaybackService][com.opentune.playback.PlaybackService]'s load-error
     * policy and `recoverFrom`.
     */
    class PermanentlyUnplayableException(reason: String) : IOException(reason)

    /**
     * Tracks that have already failed for a reason retrying cannot fix, and
     * until when.
     *
     * This is the single change that turns the observed failure — a track that
     * sits in BUFFERING for minutes on end, hammering youtubei — back into a
     * failure that happens once. Nothing above this object retries *less* than
     * three deep: ExoPlayer's own load-error policy retries the source, this
     * service's `recoverFrom` retries the player, and read-ahead resolves the
     * same track again on its own schedule. Against a permanent refusal every
     * one of those is a full client walk plus a triple extraction — measured in
     * the report at roughly twenty-seven walks and fifty youtubei requests in a
     * 2m41s window, for a track whose answer was settled by the first one.
     *
     * Entries expire rather than being permanent, because the reasons behind
     * them do: an age gate stops mattering the moment the listener signs in
     * (see [forgetUnplayable], called from the login flow), and Google's region
     * and bot verdicts are measured in hours, not sessions. Ten minutes is the
     * same budget [STAND_DOWN_MS] uses, for the same reason — long enough that
     * the storm cannot re-form, short enough that a listener who fixes the
     * cause does not have to restart the app.
     */
    private val unplayable = ConcurrentHashMap<String, Verdict>()

    private class Verdict(val reason: String, val at: Long)

    private fun unplayableReason(videoId: String): String? {
        val entry = unplayable[videoId] ?: return null
        if (SystemClock.elapsedRealtime() - entry.at < UNPLAYABLE_TTL_MS) return entry.reason
        unplayable.remove(videoId)
        return null
    }

    private fun rememberUnplayable(videoId: String, reason: String) {
        if (unplayable.size > MAX_REMEMBERED) unplayable.clear()
        unplayable[videoId] = Verdict(reason, SystemClock.elapsedRealtime())
    }

    /**
     * Forget every verdict recorded above.
     *
     * Signing in is the one event that can turn an age-gated track playable,
     * and signing out the one that can turn it back — so both have to clear
     * this, or the listener who signs in specifically to play a track is told
     * for the next ten minutes that it still cannot be played. The stand-downs
     * go with it: a client refused while anonymous is owed a fresh hearing now
     * that there is a session to send.
     */
    fun onSessionChanged() {
        unplayable.clear()
        standDownUntil.clear()
        refusalsByClient.clear()
        preferred = null
        upgrades.clear()
        InnerTubeXResolver.onSessionChanged()
    }

    /**
     * Drops cached stream URLs, temporary verdicts, and client stand-downs when
     * NepTune Cloud Proxy transitions between direct ISP exit and Cloud Server exit.
     */
    fun onProxyChanged() {
        recent.clear()
        recentVideos.clear()
        unplayable.clear()
        standDownUntil.clear()
        refusalsByClient.clear()
        preferred = null
        cachedSignatureTimestamp = null
        upgrades.clear()
        InnerTubeXResolver.onProxyChanged()
    }

    private const val UNPLAYABLE_TTL_MS = 10 * 60 * 1000L

    /**
     * One walk per videoId at a time.
     *
     * [AudioCache]'s read-ahead resolves the queued track before it is
     * reached, to warm the cache; if the queue advances faster than that
     * walk finishes, playback calls [resolve] for the same track a second
     * time before the first walk has populated [recent]. Left alone, that is
     * two full client walks in flight for the same track at once, each
     * paying for the other's requests — round trips measured elsewhere in
     * this file at ~250ms stretched past 3s under exactly this contention.
     * A second caller for a videoId already being resolved waits on the
     * first walk instead of starting its own.
     *
     * Parented to [resolverScope] rather than the caller's own coroutine, so
     * that a caller giving up on its own timeout — see
     * [PlaybackService][com.opentune.playback.PlaybackService] —
     * cancels only its own wait, not the walk a second caller may still be
     * waiting on. Being parented elsewhere is also why the walk has to be told
     * whose it is — [TrackLog.about] — rather than inheriting it: this is the
     * single largest producer of lines in the log, and every one of them was
     * previously filed against whatever happened to be playing while the walk
     * ran, which for read-ahead is the track before this one.
     */    private suspend fun coalescedResolve(videoId: String): Stream {
        inFlight[videoId]?.let { return it.await() }
        // Started lazily so that losing the race below costs nothing: the walk
        // that gets discarded has not run a line, so cancelling it fires no
        // requests and leaves no half-finished deferred behind.
        val walk = resolverScope.async(TrackLog.about(videoId), start = CoroutineStart.LAZY) {
            resolveUncached(videoId)
        }
        val running = inFlight.putIfAbsent(videoId, walk)
        if (running != null) {
            walk.cancel()
            return running.await()
        }
        // Unregistered by the walk's own completion rather than by the awaiter,
        // which is the difference between coalescing and only appearing to.
        //
        // This used to be `try { deferred.await() } finally { inFlight.remove }`,
        // and the finally is the bug: the walk is parented to [resolverScope]
        // precisely so a caller giving up does not kill it, so a caller that
        // gives up — which is every read-ahead resolve the queue moves past, and
        // every [PlaybackService] resolve that hits its own timeout — took the
        // still-running walk out of the map on its way out. The next caller then
        // found nothing in flight and started a second full walk against the
        // same videoId, which is exactly what the logs show: two overlapping
        // resolves for one track, 4472ms and 4620ms, 2.8s of them concurrent,
        // each paying for the other's round trips. The doc comment above
        // promised one walk per videoId and the finally guaranteed the opposite.
        walk.invokeOnCompletion { inFlight.remove(videoId, walk) }
        walk.start()
        return walk.await()
    }

    private val inFlight = ConcurrentHashMap<String, Deferred<Stream>>()

    private val resolverScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** The two ways to a stream that [resolveUncached] switches between. */
    enum class Engine(val label: String) { OWN("YouTube Music · backup"), INNERTUBEX("YouTube Music") }

    /**
     * The engine the next track starts on. InnerTubeX by default, as it picks
     * Opus and carries YouTube's loudness figure; after it fails, the walk
     * leads until [ENGINE_RETRY_MS] has passed, then InnerTubeX gets its turn
     * back.
     */
    @Volatile
    private var engine = Engine.INNERTUBEX
        get() {
            if (field == Engine.OWN && SystemClock.elapsedRealtime() - switchedAt > ENGINE_RETRY_MS) field = Engine.INNERTUBEX
            return field
        }

    private var switchedAt = 0L

    private fun onEngineWorked(e: Engine, videoId: String) {
        if (engine != e) {
            TrackLog.d(TAG, "switching to ${e.label}")
            switchedAt = SystemClock.elapsedRealtime()
        }
        engine = e
        sourceEngines[videoId] = e.label
        NerdStats.onEngine(e.label)
    }

    private fun onInnerTubeXFailed() {
        if (engine == Engine.INNERTUBEX) {
            engine = Engine.OWN
            switchedAt = SystemClock.elapsedRealtime()
            TrackLog.d(TAG, "switching away from InnerTubeX after failure")
        }
    }

    /**
     * Asks InnerTubeX for a stream and probes it like any other URL. A client
     * variant whose URL fails the probe is excluded and the next one asked,
     * up to [INNERTUBEX_ATTEMPTS] times within [INNERTUBEX_TIMEOUT_MS]. Any
     * failure returns null and yields [engine] to [Engine.OWN].
     */
    private class ResolveAttemptTracker {
        @Volatile var botCheckObserved = false
        @Volatile var refusalObserved = false

        fun merge(result: WalkResult<*>) {
            if (result.botCheckObserved) botCheckObserved = true
            if (result.refusalObserved) refusalObserved = true
        }
    }

    internal fun isIpBotBlock(e: Throwable?): Boolean {
        var cur = e
        while (cur != null) {
            if (cur is SignInConfirmNotBotException || cur is ReCaptchaException) return true
            if (cur is Innertube.UnplayableException && cur.looksLikeBotCheck) return true
            if (cur !is Innertube.UnplayableException || !cur.isAgeGate) {
                val msg = cur.message?.lowercase(Locale.ROOT)
                if (msg != null && (
                        "confirm that you're not a bot" in msg ||
                            "confirm you're not a bot" in msg ||
                            "not a bot" in msg ||
                            "unusual traffic" in msg ||
                            "login_required" in msg ||
                            "captcha" in msg ||
                            "too many requests" in msg ||
                            "http 429" in msg
                        )
                ) {
                    return true
                }
            }
            cur = cur.cause?.takeIf { it !== cur }
        }
        return false
    }

    private suspend fun innerTubeXStream(
        videoId: String,
        maxKbps: Int,
        requireM4a: Boolean = false,
        tracker: ResolveAttemptTracker? = null,
    ): Stream? {
        val skip = mutableSetOf<String>()
        val result = withTimeoutOrNull(INNERTUBEX_TIMEOUT_MS) {
            repeat(INNERTUBEX_ATTEMPTS) {
                val found = try {
                    InnerTubeXResolver.extract(videoId, maxKbps, skip, requireM4a)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Throwable) {
                    // Errors as well as exceptions: it is third-party code, and a
                    // linkage error here must not take the track down with it.
                    if (isIpBotBlock(e)) tracker?.botCheckObserved = true
                    TrackLog.w(TAG, "InnerTubeX failed for $videoId: ${e.javaClass.simpleName}: ${e.message}")
                    return@withTimeoutOrNull null
                } ?: return@withTimeoutOrNull null
                CloudProxy.recordStreamOrigin(found.url, CloudProxy.shouldProxyRequests())
                if (probe(found.url) == Probe.OK) {
                    found.loudnessDb?.let { keepLoudness(videoId, it) }
                    TrackLog.d(TAG, "InnerTubeX served $videoId via ${found.clientName} at ${found.kbps} kbps")
                    return@withTimeoutOrNull Stream(found.url, found.kbps, found.mimeType)
                }
                tracker?.refusalObserved = true
                InnerTubeXResolver.exclude(videoId, found.profileId)
                skip += found.profileId
            }
            null
        }
        if (result == null) onInnerTubeXFailed()
        return result
    }

    /**
     * The headers a media fetch for [url] has to send: InnerTubeX's own for a
     * URL it minted, otherwise the minting client's, read off the URL.
     */
    fun mediaHeadersFor(url: String): Map<String, String> =
        InnerTubeXResolver.headersFor(url) ?: PlayerClient.forStreamUrl(url).mediaHeaders()

    private suspend fun resolveUncached(videoId: String): Stream {
        val resolveStart = SystemClock.elapsedRealtime()
        val stream = try {
            resolveWithAutoProxy(videoId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: LinkageError) {
            // Every strategy above either runs third-party extraction code or
            // drives YouTube's player JavaScript, so any of them can turn out to
            // have been compiled against an API this OS version does not carry.
            // That arrives as an Error, which the clause below does not catch and
            // no caller of this function catches either — ExoPlayer's loader
            // thread least of all, which is where it surfaced as a process kill
            // rather than a failed track. Converted here, at the one point every
            // strategy passes through, so the answer is the same wherever the
            // linkage failure came from.
            TrackLog.w(
                TAG,
                "resolve hit a linkage failure for $videoId after " +
                    "${SystemClock.elapsedRealtime() - resolveStart}ms: ${e.javaClass.name}: ${e.message}",
                e,
            )
            throw IOException("Stream resolution cannot run on this device: $e", e)
        } catch (e: Exception) {
            // The one path out of here that said nothing at all. A resolve that
            // throws is handed to ExoPlayer as a load error, which retries it on
            // a backoff of its own — so the symptom is a track that sits in
            // BUFFERING and walks the clients again every thirty seconds, with
            // no line anywhere naming what actually went wrong. The stack trace
            // is the point: the failure is usually several frames inside
            // NewPipe, where the message alone ("null", commonly) identifies
            // nothing.
            TrackLog.w(
                TAG,
                "resolve failed for $videoId after ${SystemClock.elapsedRealtime() - resolveStart}ms: " +
                    "${e.javaClass.name}: ${e.message}",
                e,
            )
            // Recorded before it is rethrown, so the retries stacked above this
            // — ExoPlayer's, the service's, read-ahead's — are answered from
            // memory instead of each one walking seven clients and extracting
            // three times against a refusal that is never going to soften.
            permanentReason(e)?.let { reason ->
                rememberUnplayable(videoId, reason)
                TrackLog.w(TAG, "$videoId is not playable: $reason; not asking again for 10 minutes")
                throw PermanentlyUnplayableException(reason)
            }
            throw e
        }
        TrackLog.d(TAG, "TIMING $videoId total resolve: ${SystemClock.elapsedRealtime() - resolveStart}ms")
        return stream
    }

    private fun logBotBlockCloudDiagnostic(context: String, startedProxied: Boolean) {
        when {
            startedProxied -> TrackLog.w(
                TAG,
                "$context blocked by bot/refusal check even via NepTune Cloud Proxy " +
                    "(mode=${CloudProxy.mode.value.id}, available=${CloudProxy.isAvailable()})",
            )
            CloudProxy.mode.value == CloudProxyMode.OFF -> TrackLog.w(
                TAG,
                "$context hit bot/refusal check while NepTune Cloud Proxy mode is OFF",
            )
            !CloudProxy.isAvailable() -> TrackLog.w(
                TAG,
                "$context hit bot/refusal check while NepTune Cloud is unavailable (mode=${CloudProxy.mode.value.id})",
            )
        }
    }

    private suspend fun resolveWithAutoProxy(videoId: String): Stream {
        val startedProxied = CloudProxy.shouldProxyRequests()
        val tracker = ResolveAttemptTracker()
        return try {
            resolveUncachedOnce(videoId, tracker)
        } catch (e: CancellationException) {
            throw e
        } catch (e: LinkageError) {
            throw e
        } catch (e: Exception) {
            val botOrRefusal = isIpBotBlock(e) || tracker.botCheckObserved || tracker.refusalObserved
            val shouldRetryProxied = !startedProxied &&
                permanentReason(e) == null &&
                botOrRefusal &&
                (CloudProxy.activateAutoFallback("resolve $videoId") || CloudProxy.shouldProxyRequests())
            if (!shouldRetryProxied) {
                if (botOrRefusal) logBotBlockCloudDiagnostic("resolve $videoId", startedProxied)
                throw e
            }
            TrackLog.w(TAG, "retrying $videoId via NepTune Cloud Proxy after direct bot/refusal block")
            try {
                resolveUncachedOnce(videoId, ResolveAttemptTracker())
            } catch (retryError: Exception) {
                if (isIpBotBlock(retryError)) {
                    logBotBlockCloudDiagnostic("resolve $videoId (proxied retry)", startedProxied = true)
                }
                throw retryError
            }
        }
    }

    private suspend fun resolveUncachedOnce(videoId: String, tracker: ResolveAttemptTracker): Stream {
        val webSignedIn: suspend () -> Stream? = {
            timed("$videoId authenticatedWebStream") {
                webStream(videoId, ::rankForPlayback, authenticated = true, tracker = tracker)
            }
        }
        val webAnonymous: suspend () -> Stream? = {
            timed("$videoId webStream") {
                webStream(videoId, ::rankForPlayback, authenticated = false, tracker = tracker)
            }
        }
        val proxiedSignedIn = CloudProxy.shouldProxyRequests() && Innertube.cookie != null
        val own: suspend () -> Stream? = if (proxiedSignedIn) {
            {
                webSignedIn()
                    ?: timed("$videoId playerStream") { playerStream(videoId, ::rankForPlayback, tracker = tracker) }
            }
        } else {
            {
                timed("$videoId playerStream") { playerStream(videoId, ::rankForPlayback, tracker = tracker) }
                    ?: webSignedIn()
            }
        }
        val itx: suspend () -> Stream? = {
            timed("$videoId innerTubeXStream") { innerTubeXStream(videoId, AppSettings.effectiveAudioQuality.maxKbps, tracker = tracker) }
        }
        // When Cloud Proxy + signed-in YouTube cookies are active, try authenticated WEB_REMIX/WEB
        // first so flagged datacenter IPs skip failing anonymous extractors; otherwise auto-switch engines.
        val first = if (!proxiedSignedIn && engine == Engine.INNERTUBEX) itx else own
        val second = if (first === itx) own else itx
        return first()?.also { onEngineWorked(if (first === itx) Engine.INNERTUBEX else Engine.OWN, videoId) }
            ?: second()?.also { onEngineWorked(if (second === itx) Engine.INNERTUBEX else Engine.OWN, videoId) }
            ?: webAnonymous()?.also { onEngineWorked(Engine.OWN, videoId) }
            ?: run {
                TrackLog.w(TAG, "every player client and InnerTubeX failed for $videoId; falling back to extraction")
                timed("$videoId newPipeStream") { newPipeStream(videoId, ::pickForQuality) }
                    .also { onEngineWorked(Engine.OWN, videoId); sourceEngines[videoId] = "NewPipe" }
            }
    }

    /** Logs how long [block] took, whatever it returns — a timing probe, not a control flow change. */
    private suspend inline fun <T> timed(label: String, block: suspend () -> T): T {
        val start = SystemClock.elapsedRealtime()
        return block().also { TrackLog.d(TAG, "TIMING $label: ${SystemClock.elapsedRealtime() - start}ms") }
    }

    /**
     * Resolves audio via browser-shaped clients ([PlayerClient.WEB_REMIX], [PlayerClient.WEB]),
     * attaching web PoTokens and falling back to NepTune Cloud deciphering when local JS parsing fails.
     */
    private suspend fun webStream(
        videoId: String,
        select: (JsonObject) -> List<Audio>,
        authenticated: Boolean,
        tracker: ResolveAttemptTracker? = null,
    ): Stream? = walkWebClients(
        videoId = videoId,
        authenticated = authenticated,
        select = { ClientCandidates(select(it)) },
        unlockUrl = { candidate, streamingPoToken -> streamUrl(videoId, candidate, streamingPoToken) },
        expectPrefix = "audio/",
        probeRangeBytes = PROBE_RANGE_BYTES,
    ) { picked, playable, _, client, _ ->
        val mode = if (authenticated) "authenticated " else ""
        TrackLog.d(TAG, "resolved $videoId via $mode${client.clientName} @ ${picked.kbps}kbps")
        Stream(playable, picked.kbps, picked.mimeType)
    }.also { tracker?.merge(it) }.value

    private suspend fun webVideo(
        videoId: String,
        maxHeight: Int,
        authenticated: Boolean,
        tracker: ResolveAttemptTracker? = null,
    ): WalkResult<VideoStream> = walkWebClients(
        videoId = videoId,
        authenticated = authenticated,
        select = { response ->
            val list = videoCandidates(response, maxHeight)
            ClientCandidates(list, stopWalk = list.isEmpty() && hasSquareVideoOnly(response))
        },
        unlockUrl = { candidate, streamingPoToken ->
            unlockStreamUrl(videoId, candidate.url, candidate.signatureCipher, streamingPoToken)
        },
        expectPrefix = "video/",
        probeRangeBytes = VIDEO_PROBE_RANGE_BYTES,
    ) { picked, playable, response, client, streamingPoToken ->
        pairVideoWithAudio(videoId, picked, playable, response, client.clientVersion, streamingPoToken)?.also {
            val mode = if (authenticated) "authenticated " else ""
            TrackLog.d(TAG, "resolved music video $videoId via $mode${client.clientName} ${it.width}x${it.height} (audio=${it.audioKbps}kbps)")
        }
    }.also { tracker?.merge(it) }

    private suspend fun pairVideoWithAudio(
        videoId: String,
        picked: VideoCandidate,
        videoUrl: String,
        response: JsonObject,
        clientVersion: String,
        streamingPoToken: String? = null,
    ): VideoStream? {
        if (!picked.adaptive) {
            return VideoStream(videoId, videoUrl, picked.width, picked.height, picked.kbps, picked.mimeType, picked.durationMs)
        }
        val audio = rankForPlayback(response).firstNotNullOfOrNull { candidate ->
            val unlocked = streamUrl(videoId, candidate, streamingPoToken)?.let { patchClientVersion(it, clientVersion) }
                ?: return@firstNotNullOfOrNull null
            CloudProxy.recordStreamOrigin(unlocked, CloudProxy.shouldProxyRequests())
            if (probe(unlocked, "audio/", PROBE_RANGE_BYTES) == Probe.OK) {
                Stream(unlocked, candidate.kbps, candidate.mimeType)
            } else null
        } ?: runCatching {
            playerStream(videoId, ::rankForPlayback)
        }.onFailure { if (it is CancellationException) throw it }.getOrNull() ?: return null
        return VideoStream(
            videoId = videoId,
            url = videoUrl,
            width = picked.width,
            height = picked.height,
            kbps = picked.kbps,
            mimeType = picked.mimeType,
            durationMs = picked.durationMs,
            audioUrl = audio.url,
            audioKbps = audio.kbps,
            audioMimeType = audio.mimeType,
        )
    }

    private val WEB_CLIENTS = listOf(PlayerClient.WEB_REMIX, PlayerClient.WEB)

    private suspend fun <T, R> walkWebClients(
        videoId: String,
        authenticated: Boolean,
        select: (JsonObject) -> ClientCandidates<T>,
        unlockUrl: suspend (T, streamingPoToken: String?) -> String?,
        expectPrefix: String,
        probeRangeBytes: Long,
        wrap: suspend (T, String, JsonObject, PlayerClient, String?) -> R?,
    ): WalkResult<R> {
        if (authenticated && Innertube.cookie == null) return WalkResult(null, stoppedEarly = false)
        if (signatureSolverBroken && !CloudProxy.canAssistYoutubeDecipher()) {
            return WalkResult(null, stoppedEarly = false)
        }
        var botCheckObserved = false
        var refusalObserved = false

        val visitorData = timed("$videoId web ensureVisitorData") { Innertube.ensureVisitorData() }
        val poToken = if (!visitorData.isNullOrBlank()) {
            runCatching {
                timed("$videoId webPoToken") { InnerTubeXResolver.webPoToken(videoId, visitorData) }
            }.onFailure {
                if (it is CancellationException) throw it
                TrackLog.d(TAG, "webPoToken failed for $videoId: ${it.message}")
            }.getOrNull()
        } else {
            null
        }
        val timestamp = timed("$videoId web getSignatureTimestamp") { signatureTimestamp(videoId) }

        for (client in WEB_CLIENTS) {
            val tag = if (authenticated) "auth ${client.clientName}" else client.clientName
            val response = try {
                timed("$videoId $tag player()") {
                    Innertube.player(
                        videoId = videoId,
                        client = client,
                        signatureTimestamp = timestamp,
                        authenticated = authenticated,
                        poToken = poToken?.playerRequestPoToken,
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Innertube.UnplayableException) {
                if (e.looksLikeBotCheck) {
                    botCheckObserved = true
                } else if (!e.isPermanent) {
                    refusalObserved = true
                }
                TrackLog.d(TAG, "$tag refused $videoId: ${e.message}")
                continue
            } catch (e: Exception) {
                if (isIpBotBlock(e)) botCheckObserved = true
                TrackLog.d(TAG, "$tag failed for $videoId: ${e.message}")
                continue
            }

            val viaProxy = CloudProxy.shouldProxyRequests()
            val selection = select(response)
            if (selection.stopWalk) {
                return WalkResult(null, stoppedEarly = true, botCheckObserved, refusalObserved)
            }
            val candidates = selection.items
            if (candidates.isEmpty()) {
                refusalObserved = true
                continue
            }

            val streamingPoToken = poToken?.streamingDataPoToken
            var format: T? = null
            var url: String? = null
            timed("$videoId $tag streamUrl") {
                for (candidate in candidates) {
                    val unlocked = unlockUrl(candidate, streamingPoToken)
                        ?.let { patchClientVersion(it, client.clientVersion) }
                    if (unlocked != null) {
                        format = candidate
                        url = unlocked
                        break
                    }
                }
            }
            val picked = format
            val playable = url
            if (picked == null || playable == null) {
                refusalObserved = true
                continue
            }

            CloudProxy.recordStreamOrigin(playable, viaProxy)
            val verdict = timed("$videoId $tag probe") { probe(playable, expectPrefix, probeRangeBytes) }
            when (verdict) {
                Probe.OK -> {
                    val wrapped = wrap(picked, playable, response, client, streamingPoToken)
                    if (wrapped != null) {
                        return WalkResult(wrapped, stoppedEarly = false, botCheckObserved, refusalObserved)
                    }
                }
                Probe.REFUSED -> refusalObserved = true
                Probe.UNREACHABLE -> Unit
            }
        }
        return WalkResult(null, stoppedEarly = false, botCheckObserved, refusalObserved)
    }

    /**
     * A resolved stream: the URL, and what the format behind it turned out to
     * be. Playback only ever needs the URL; a download needs the rest of it to
     * name the file and declare its type.
     */
    class Stream(val url: String, val kbps: Int, val mimeType: String) {

        /**
         * The container these bytes are actually in, which is not always what
         * names them.
         *
         * Nothing here transcodes or remuxes — what googlevideo sends is what
         * lands on disk — so the extension has to describe the bytes rather
         * than the codec inside them. YouTube's Opus is Opus-in-WebM, and the
         * two sources disagree about how to say so: the player endpoint calls
         * it `audio/webm; codecs="opus"` and NewPipe calls it `audio/opus`.
         * Taking the latter at face value would write a WebM file named
         * `.opus`, and an `.opus` file is expected to be Ogg — which is how a
         * perfectly good download ends up refusing to open in half the players
         * on the device.
         *
         * Downloads no longer reach the WebM branch — [resolveForDownload]
         * takes MP4 or nothing — but playback still hands Opus around, and a
         * file an older build already wrote is still a `.webm` this app has to
         * be able to describe.
         */
        val downloadExtension: String
            get() = when {
                "mp4" in mimeType || "m4a" in mimeType -> "m4a"
                else -> "webm"
            }

        /** What the media store should be told this file is. */
        val downloadMimeType: String
            get() = if (downloadExtension == "m4a") "audio/mp4" else "audio/webm"
    }

    /**
     * As [resolve], but for a file being kept rather than a stream being heard:
     * the best format the *download* setting allows, and no connection has a
     * say. Opus-in-WebM is preferred for app-private downloads; exported files
     * require AAC-in-MP4 because Android's Music collection rejects WebM.
     *
     * Every adaptive audio format YouTube offers is either AAC in MP4 or Opus
     * (or Vorbis) in WebM. Android's media store will not mint an audio row for
     * `audio/webm` — measured on-device as
     * `IllegalArgumentException: Unsupported MIME type audio/webm` out of
     * `ContentResolver.insert`, thrown before a single byte has been fetched.
     * App-private storage has no such restriction, so it keeps Opus; an export
     * asks for MP4 from the start instead of discovering the restriction when
     * it creates the destination.
     *
     * There is no "best available" fallback below. A walk that takes another
     * container can no longer fulfil the destination already chosen: WebM
     * cannot be exported through the Music collection, and silently replacing
     * a requested private Opus download with AAC changes its codec. Running out
     * of the required ladder is therefore a failure with a sentence attached.
     *
     * The required format is demanded across *every* client before any of them
     * is allowed to give up, because a per-client walk cannot tell a client
     * without that format from a client that has been refused the track.
     *
     * Nothing here touches [recent]. That cache exists to keep ExoPlayer's
     * re-opens off the network, and its entries are picked under the *playback*
     * ceiling — seeding it from here would hand a capped connection a stream it
     * was capped to avoid, and reading from it would hand a download whatever
     * bitrate playback happened to settle for. Both directions are wrong, and
     * they are wrong independently of what [maxKbps] says.
     *
     * The whole thing is attempted twice, for the case where a client is turned
     * away with "Sign in to confirm you're not a bot": [playerStream] mints a
     * fresh visitor id and retries that one client, but `mintedFreshVisitor` is
     * scoped to a single walk, so a bot check late in the list burns the retry
     * and the new id benefits only the *next* resolve. The second walk is what
     * turns that into one download that works. It is worth knowing what it
     * cannot do: a client whose URL failed to probe was stood down by that
     * failure and is skipped on the way round again, so the second attempt is
     * the same walk minus its refusals, not a clean one. Bot checks it can fix;
     * refusals it cannot.
     *
     * Which is why extraction sits behind both. When every client is refusing
     * — the observed state, with the VR clients bot-checked and iOS minting
     * URLs that 403 — [resolve] still gets audio, because it falls through to
     * NewPipe and re-derives the URL itself. A download reaching the same wall
     * has to do the same thing or it fails while the track it is refusing to
     * save is audibly playing.
     *
     * @param maxKbps the ceiling from
     *   [DownloadQuality][com.opentune.data.settings.DownloadQuality].
     *   Passed in rather than read here so that one download resolves at one
     *   bitrate: a setting changed mid-fetch, or a re-resolve after a refusal
     *   (see [Downloader.fetch][com.opentune.download.Downloader.fetch]),
     *   must not splice two different renditions into one file.
     */
    suspend fun resolveForDownload(
        videoId: String,
        maxKbps: Int,
        requireM4a: Boolean = false,
    ): Stream {
        val stream = downloadStream(videoId, maxKbps, requireM4a)
        val allowed = if (requireM4a) setOf("m4a") else setOf("m4a", "webm")
        check(stream.downloadExtension in allowed) {
            com.opentune.i18n.Tr.f("Can't save {0} — try again", stream.mimeType)
        }
        return stream
    }

    private suspend fun downloadStream(videoId: String, maxKbps: Int, requireM4a: Boolean): Stream =
        withContext(TrackLog.about(videoId)) {
            init
            val startedProxied = CloudProxy.shouldProxyRequests()
            val tracker = ResolveAttemptTracker()
            val first = downloadStreamOnce(videoId, maxKbps, requireM4a, tracker)
            if (first.stream != null) return@withContext first.stream

            val botOrRefusal = tracker.botCheckObserved || tracker.refusalObserved || isIpBotBlock(first.error)
            val canFallback = !startedProxied &&
                first.error?.let(::permanentReason) == null &&
                botOrRefusal &&
                (CloudProxy.activateAutoFallback("download $videoId") || CloudProxy.shouldProxyRequests())
            if (canFallback) {
                TrackLog.w(TAG, "retrying download $videoId via NepTune Cloud Proxy after direct bot/refusal block")
                val proxied = downloadStreamOnce(videoId, maxKbps, requireM4a, ResolveAttemptTracker())
                if (proxied.stream != null) return@withContext proxied.stream
                logBotBlockCloudDiagnostic("download $videoId (proxied retry)", startedProxied = true)
                if (proxied.offered) error("Couldn't reach a downloadable copy just now — try again")
                error("No downloadable audio for this track")
            }

            if (botOrRefusal) logBotBlockCloudDiagnostic("download $videoId", startedProxied)
            if (first.offered) error("Couldn't reach a downloadable copy just now — try again")
            error("No downloadable audio for this track")
        }

    private class DownloadAttempt(val stream: Stream?, val offered: Boolean, val error: Throwable?)

    private suspend fun downloadStreamOnce(
        videoId: String,
        maxKbps: Int,
        requireM4a: Boolean,
        tracker: ResolveAttemptTracker,
    ): DownloadAttempt {
        var offered = false
        val formatSelect: (JsonObject) -> List<Audio> = { response ->
            val candidates = if (requireM4a) {
                pickAac(response, maxKbps)
            } else {
                pickOpus(response, maxKbps)
            }
            candidates.also { if (it.isNotEmpty()) offered = true }
        }

        val webSignedInFirst = CloudProxy.shouldProxyRequests() && Innertube.cookie != null
        if (webSignedInFirst) {
            webStream(videoId, formatSelect, authenticated = true, tracker = tracker)
                ?.let { return DownloadAttempt(it, offered, null) }
        }

        repeat(DOWNLOAD_ATTEMPTS) { attempt ->
            if (attempt > 0) delay(DOWNLOAD_RETRY_MS)
            val responses = mutableMapOf<PlayerClient, JsonObject>()
            playerStream(
                videoId,
                formatSelect,
                responses,
                tracker,
            )?.let { return DownloadAttempt(it, offered, null) }
        }

        if (!webSignedInFirst && Innertube.cookie != null) {
            webStream(videoId, formatSelect, authenticated = true, tracker = tracker)
                ?.let { return DownloadAttempt(it, offered, null) }
        }

        innerTubeXStream(videoId, maxKbps, requireM4a, tracker)
            ?.takeIf { if (requireM4a) it.downloadExtension == "m4a" else true }
            ?.let { return DownloadAttempt(it, offered, null) }

        webStream(videoId, formatSelect, authenticated = false, tracker = tracker)
            ?.let { return DownloadAttempt(it, offered, null) }

        val format = if (requireM4a) "MP4" else "Opus"
        TrackLog.w(TAG, "no client or InnerTubeX minted a usable $format URL for $videoId; extracting")
        val extracted = runCatching {
            newPipeStream(videoId) { candidates ->
                val matching = candidates.filter {
                    if (requireM4a) it.second.isM4a else it.second.isWebmOpus
                }
                underCeiling(matching, maxKbps)
                    ?.also { offered = true }
            }
        }
        extracted.getOrNull()?.let { return DownloadAttempt(it, offered, null) }
        val failure = extracted.exceptionOrNull()
        if (failure is CancellationException) throw failure
        TrackLog.w(TAG, "extraction found no $format for $videoId: ${failure?.message}")
        return DownloadAttempt(null, offered, failure)
    }

    /**
     * Walks [CLIENTS] until one produces a URL that actually serves audio.
     *
     * Every step is allowed to fail without taking the attempt with it: a
     * client can be refused the track, hand back formats none of which [select]
     * accepts or none of which can be unciphered, or mint a URL that turns out
     * to be dead. Only running out of clients is a failure.
     *
     * [responses] memoises the player response per client for the caller that
     * walks twice — see [resolveForDownload]. A client that is asked again
     * inside one walk is a bug, not a cost, so the default is a fresh map.
     *
     * @return the validated stream, or null to fall through to [newPipeStream].
     */
    private suspend fun playerStream(
        videoId: String,
        select: (JsonObject) -> List<Audio>,
        responses: MutableMap<PlayerClient, JsonObject> = mutableMapOf(),
        tracker: ResolveAttemptTracker? = null,
    ): Stream? = walkPlayerClients(
        videoId = videoId,
        clients = clientOrder(),
        recordPreferred = true,
        responses = responses,
        select = { ClientCandidates(select(it)) },
        unlockUrl = { streamUrl(videoId, it) },
        describe = { "${it.mimeType} @ ${it.kbps}kbps" },
        expectPrefix = "audio/",
        probeRangeBytes = PROBE_RANGE_BYTES,
    ) { picked, playable, _, _ ->
        TrackLog.d(TAG, "resolved $videoId via player client @ ${picked.kbps}kbps")
        Stream(playable, picked.kbps, picked.mimeType)
    }.also { tracker?.merge(it) }.value

    /** Resolves a widescreen video stream (with paired audio for adaptive streams) directly for [videoId], skipping square art-track stills cleanly. */
    private suspend fun resolveVideoDirect(videoId: String, maxHeight: Int): VideoStream? {
        val startedProxied = CloudProxy.shouldProxyRequests()
        val tracker = ResolveAttemptTracker()
        val first = resolveVideoDirectOnce(videoId, maxHeight, tracker)
        if (first.stream != null || first.stoppedEarly) return first.stream

        val botOrRefusal = tracker.botCheckObserved || tracker.refusalObserved || isIpBotBlock(first.error)
        val canFallback = !startedProxied &&
            first.error?.let(::permanentReason) == null &&
            botOrRefusal &&
            (CloudProxy.activateAutoFallback("video $videoId") || CloudProxy.shouldProxyRequests())
        if (!canFallback) {
            if (botOrRefusal) logBotBlockCloudDiagnostic("video $videoId", startedProxied)
            return null
        }

        TrackLog.w(TAG, "retrying music video $videoId via NepTune Cloud Proxy after direct bot/refusal block")
        return resolveVideoDirectOnce(videoId, maxHeight, ResolveAttemptTracker()).stream
    }

    private class VideoAttempt(val stream: VideoStream?, val stoppedEarly: Boolean, val error: Throwable?)

    private suspend fun resolveVideoDirectOnce(
        videoId: String,
        maxHeight: Int,
        tracker: ResolveAttemptTracker,
    ): VideoAttempt {
        val webSignedInFirst = CloudProxy.shouldProxyRequests() && Innertube.cookie != null
        if (webSignedInFirst) {
            val webFirst = webVideo(videoId, maxHeight, authenticated = true, tracker = tracker)
            if (webFirst.value != null || webFirst.stoppedEarly) {
                return VideoAttempt(webFirst.value, webFirst.stoppedEarly, null)
            }
        }

        val walk = walkPlayerClients(
            videoId = videoId,
            clients = VIDEO_CLIENTS,
            recordPreferred = false,
            select = { response ->
                val list = videoCandidates(response, maxHeight)
                ClientCandidates(list, stopWalk = list.isEmpty() && hasSquareVideoOnly(response))
            },
            unlockUrl = { unlockStreamUrl(videoId, it.url, it.signatureCipher) },
            describe = { "${it.width}x${it.height} ${it.mimeType}" },
            expectPrefix = "video/",
            probeRangeBytes = VIDEO_PROBE_RANGE_BYTES,
        ) { picked, playable, response, client ->
            pairVideoWithAudio(videoId, picked, playable, response, client.clientVersion)?.also {
                TrackLog.d(TAG, "resolved music video $videoId ${it.width}x${it.height} (${it.mimeType}, audio=${it.audioKbps}kbps)")
            }
        }
        tracker.merge(walk)
        if (walk.value != null || walk.stoppedEarly) return VideoAttempt(walk.value, walk.stoppedEarly, null)

        if (!webSignedInFirst && Innertube.cookie != null) {
            val authWeb = webVideo(videoId, maxHeight, authenticated = true, tracker = tracker)
            if (authWeb.value != null || authWeb.stoppedEarly) {
                return VideoAttempt(authWeb.value, authWeb.stoppedEarly, null)
            }
        }

        val anonWeb = webVideo(videoId, maxHeight, authenticated = false, tracker = tracker)
        if (anonWeb.value != null || anonWeb.stoppedEarly) {
            return VideoAttempt(anonWeb.value, anonWeb.stoppedEarly, null)
        }

        val extracted = runCatching { withExtractionRetries(videoId) { extractVideoStream(videoId, maxHeight) } }
        extracted.exceptionOrNull()?.let { if (it is CancellationException) throw it }
        return VideoAttempt(extracted.getOrNull(), stoppedEarly = false, extracted.exceptionOrNull())
    }

    private class ClientCandidates<T>(val items: List<T>, val stopWalk: Boolean = false)
    private class WalkResult<R>(
        val value: R?,
        val stoppedEarly: Boolean,
        val botCheckObserved: Boolean = false,
        val refusalObserved: Boolean = false,
    )

    private suspend fun <T, R> walkPlayerClients(
        videoId: String,
        clients: List<PlayerClient>,
        recordPreferred: Boolean,
        responses: MutableMap<PlayerClient, JsonObject> = mutableMapOf(),
        select: (JsonObject) -> ClientCandidates<T>,
        unlockUrl: suspend (T) -> String?,
        describe: (T) -> String,
        expectPrefix: String,
        probeRangeBytes: Long,
        wrap: suspend (T, String, JsonObject, PlayerClient) -> R?,
    ): WalkResult<R> {
        // Before anything asks. Without one, the good clients refuse outright
        // and the rest hand back URLs that only *look* like they work — see
        // [Innertube.ensureVisitorData].
        timed("$videoId ensureVisitorData") { Innertube.ensureVisitorData() }

        var timestamp: Int? = null
        var mintedFreshVisitor = false
        val triedSignedIn = mutableSetOf<PlayerClient>()
        var botCheckObserved = false
        var refusalObserved = false

        for (client in clients) {
            if (isStoodDown(videoId, client)) continue
            val clientStart = SystemClock.elapsedRealtime()
            try {
                if (client.needsSignatureTimestamp && timestamp == null) {
                    timestamp = timed("$videoId getSignatureTimestamp") {
                        signatureTimestamp(videoId)
                    } ?: continue
                }

                val response = responses[client] ?: try {
                    timed("$videoId ${client.clientName} player()") { Innertube.player(videoId, client, timestamp) }
                } catch (e: Innertube.UnplayableException) {
                    when {
                        e.isAgeGate && Innertube.cookie != null && !triedSignedIn.contains(client) -> {
                            triedSignedIn.add(client)
                            TrackLog.d(
                                TAG,
                                "${client.clientName} wants an age check for $videoId; asking again signed in",
                            )
                            timed("$videoId ${client.clientName} player() signed in") {
                                Innertube.player(videoId, client, timestamp, authenticated = true)
                            }
                        }
                        e.looksLikeBotCheck && !mintedFreshVisitor -> {
                            mintedFreshVisitor = true
                            TrackLog.d(TAG, "bot check from ${client.clientName}; minting a fresh visitor id")
                            timed("$videoId ensureVisitorData(refresh)") { Innertube.ensureVisitorData(refresh = true) }
                            timed("$videoId ${client.clientName} player() retry") {
                                Innertube.player(videoId, client, timestamp)
                            }
                        }
                        else -> throw e
                    }
                }
                val viaProxy = CloudProxy.shouldProxyRequests()
                responses[client] = response

                val selection = select(response)
                if (selection.stopWalk) return WalkResult(null, stoppedEarly = true, botCheckObserved, refusalObserved)
                val candidates = selection.items
                if (candidates.isEmpty()) {
                    TrackLog.d(TAG, "${client.clientName} offered no usable format for $videoId")
                    refusalObserved = true
                    refused(videoId, client)
                    continue
                }
                var format: T? = null
                var url: String? = null
                timed("$videoId ${client.clientName} streamUrl") {
                    for (candidate in candidates) {
                        val unlocked = unlockUrl(candidate)
                            ?.let { patchClientVersion(it, client.clientVersion) }
                        if (unlocked != null) {
                            format = candidate
                            url = unlocked
                            break
                        }
                    }
                }
                val picked = format
                val playable = url
                if (picked == null || playable == null) {
                    TrackLog.d(
                        TAG,
                        "${client.clientName} offered ${candidates.size} format(s) for $videoId but none " +
                            "could be unlocked (${candidates.joinToString { describe(it) }})",
                    )
                    refusalObserved = true
                    refused(videoId, client)
                    continue
                }

                CloudProxy.recordStreamOrigin(playable, viaProxy)
                val verdict = timed("$videoId ${client.clientName} probe") { probe(playable, expectPrefix, probeRangeBytes) }
                TrackLog.d(TAG, "TIMING $videoId ${client.clientName} total: ${SystemClock.elapsedRealtime() - clientStart}ms")
                when (verdict) {
                    Probe.OK -> {
                        val wrapped = wrap(picked, playable, response, client)
                        if (wrapped != null) {
                            served(client)
                            if (recordPreferred) preferred = client
                            return WalkResult(wrapped, stoppedEarly = false, botCheckObserved, refusalObserved)
                        }
                        TrackLog.w(TAG, "${client.clientName} resolved video for $videoId without usable audio; trying next client")
                    }
                    Probe.REFUSED -> {
                        refusalObserved = true
                        standDown(videoId, client)
                        refused(videoId, client)
                    }
                    Probe.UNREACHABLE -> Unit
                }
                TrackLog.w(
                    TAG,
                    "${client.clientName} minted an unusable URL for $videoId: " +
                        "$verdict for ${describe(picked)}",
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Innertube.UnplayableException) {
                    if (e.looksLikeBotCheck) {
                        botCheckObserved = true
                        standDownEverywhere(client)
                    } else {
                        if (!e.isPermanent) refusalObserved = true
                        refused(videoId, client)
                    }
                }
                TrackLog.w(TAG, "${client.clientName} failed for $videoId: ${e.message}")
            }
        }
        return WalkResult(null, stoppedEarly = false, botCheckObserved, refusalObserved)
    }

    /**
     * [CLIENTS], led by whichever one last worked.
     *
     * Google's decisions apply to the whole app for as long as they last, not
     * to one track, so the client that served the previous song is overwhelmingly
     * likely to serve this one — and starting there is what keeps the common
     * case at a single round trip.
     */
    private fun clientOrder(): List<PlayerClient> {
        val first = preferred ?: return CLIENTS
        return listOf(first) + CLIENTS.filterNot { it == first }
    }

    @Volatile
    private var preferred: PlayerClient? = null

    // ---- Format selection ---------------------------------------------------

    /** One audio entry of a player response, before its URL has been unlocked. */
    private class Audio(
        val url: String?,
        val signatureCipher: String?,
        val kbps: Int,
        val mimeType: String,
    ) {
        /**
         * YouTube's Opus is always carried in WebM and its AAC always in MP4 —
         * there is no Opus-in-MP4 on this endpoint — so the container the mime
         * type names is enough to tell the two ladders apart, and the container
         * is the thing a download actually cares about.
         */
        val isAac: Boolean get() = "mp4" in mimeType.lowercase(Locale.ROOT)
        val isOpus: Boolean get() = "opus" in mimeType.lowercase(Locale.ROOT)

        /** Bitrate in AAC-equivalent terms: Opus matches AAC at about two thirds the rate. */
        val qualityScore: Double get() = if (isOpus) kbps * OPUS_EFFICIENCY else kbps.toDouble()
    }

    private const val OPUS_EFFICIENCY = 1.5

    /** An upgrade has to gain this much, in AAC-equivalent kbps, to be worth a swap. */
    private const val UPGRADE_MIN_GAIN = 64.0

    private fun audioFormats(response: JsonObject): List<Audio> {
        rememberLoudness(response)
        return audioFormatList(response)
    }

    /**
     * YouTube's loudness figure for each track it answered, in dB relative to
     * its playback reference (positive is louder). Kept for the process's
     * lifetime; [com.opentune.playback.PlaybackService] turns it into one fixed
     * gain per track, the way YouTube itself normalizes.
     */
    private val loudness = ConcurrentHashMap<String, Double>()

    fun loudnessDbFor(videoId: String): Double? = loudness[videoId] ?: LoudnessStore.get(videoId)

    private fun keepLoudness(videoId: String, db: Double) {
        loudness[videoId] = db
        LoudnessStore.put(videoId, db)
    }

    private fun rememberLoudness(response: JsonObject) {
        val id = response["videoDetails"]?.jsonObject?.str("videoId") ?: return
        // Some clients leave playerConfig out; the audio formats carry the
        // same figure, which is where InnerTubeX looks next too.
        val db = response["playerConfig"]?.jsonObject?.get("audioConfig")?.jsonObject
            ?.get("loudnessDb")?.jsonPrimitive?.doubleOrNull
            ?: response["streamingData"]?.jsonObject?.get("adaptiveFormats")?.jsonArray
                ?.map { it.jsonObject }
                ?.firstOrNull { it.str("mimeType")?.startsWith("audio/") == true && it["loudnessDb"] != null }
                ?.get("loudnessDb")?.jsonPrimitive?.doubleOrNull
            ?: return
        keepLoudness(id, db)
    }

    private fun audioFormatList(response: JsonObject): List<Audio> =
        response["streamingData"]?.jsonObject
            ?.get("adaptiveFormats")?.jsonArray
            ?.map { it.jsonObject }
            ?.filter { it.str("mimeType")?.startsWith("audio/") == true }
            ?.map {
                Audio(
                    url = it.str("url"),
                    signatureCipher = it.str("signatureCipher") ?: it.str("cipher"),
                    kbps = ((it.str("bitrate")?.toLongOrNull() ?: 0L) / 1000).toInt(),
                    mimeType = it.str("mimeType").orEmpty(),
                )
            }
            ?.filter { it.url != null || it.signatureCipher != null }
            .orEmpty()

    /**
     * What playback wants, best first: the formats the connection's ceiling
     * allows, in the order they are worth trying.
     *
     * A list rather than a single pick because unlocking can fail per format —
     * see [playerStream] and [streamUrl].
     */
    private fun rankForPlayback(response: JsonObject): List<Audio> =
        rankByQuality(audioFormats(response), AppSettings.effectiveAudioQuality.maxKbps)

    /**
     * [candidates] in the order they are worth attempting: the highest at or
     * under [maxKbps] first and the rest of the ladder descending from it, then
     * anything above the ceiling ascending — because a rung over budget still
     * beats no audio at all, and the cheapest such rung is the least wrong.
     *
     * Unciphered formats are preferred within a bitrate tie, and moved ahead of
     * ciphered ones outright once the signature solver has been found broken:
     * a ciphered format is then not merely more expensive, it is unplayable, and
     * ordering it first would spend the client's turn on a certainty. See
     * [onSignatureSolverBroken].
     */
    private fun rankByQuality(candidates: List<Audio>, maxKbps: Int): List<Audio> {
        val order = compareByDescending<Audio> { it.url != null }
        val (withinBudget, overBudget) = candidates.partition { it.kbps <= maxKbps }
        // Ranked by how good it sounds, not by the raw bitrate: Opus is the
        // better codec, and YouTube's Opus is variable-rate, so its figure
        // often reads a little under AAC 140's while sounding clearly better.
        // AAC 256 (Premium's 141) still outranks Opus 160.
        val ranked = withinBudget.sortedWith(compareByDescending<Audio> { it.qualityScore }.then(order)) +
            overBudget.sortedWith(compareBy<Audio> { it.kbps }.then(order))
        return if (signatureSolverBroken) ranked.sortedWith(order) else ranked
    }

    /**
     * What an app-private download wants: Opus at the download setting's own
     * ceiling. Exported downloads use [pickAac] instead.
     *
     * The ceiling comes in as an argument rather than being read here, and it is
     * a different setting from the one [rankForPlayback] reads. The quality
     * ceilings budget a *stream* — bytes spent again on every replay of a track
     * being listened to — and a file saved to the device is the opposite case:
     * paid for once, kept, played from disk forever after. Capping a permanent
     * artefact at whichever network happened to be in hand would bake a
     * temporary decision into it, so a download is capped by a decision made
     * about downloads, or not at all.
     */
    private fun pickOpus(response: JsonObject, maxKbps: Int): List<Audio> =
        rankByQuality(audioFormats(response).filter { it.isOpus }, maxKbps)

    /** AAC-in-MP4 is required when a download is exported through MediaStore.Audio. */
    private fun pickAac(response: JsonObject, maxKbps: Int): List<Audio> =
        rankByQuality(audioFormats(response).filter { it.isAac }, maxKbps)

    private fun JsonObject.str(key: String): String? = this[key]?.jsonPrimitive?.content

    /**
     * Highest stream at or under the ceiling set for the connection in use; if
     * everything is above it (e.g. Low on a track that only has 130kbps+), take
     * the cheapest available rather than failing.
     */
    private fun <T> pickForQuality(candidates: List<Pair<Int, T>>): T? =
        underCeiling(candidates, AppSettings.effectiveAudioQuality.maxKbps)

    /**
     * Highest of [candidates] at or under [maxKbps]; if everything is above it
     * — Standard on a track whose AAC ladder starts at 256, say — the cheapest
     * available, because a rung over budget still beats no audio at all.
     */
    private fun <T> underCeiling(candidates: List<Pair<Int, T>>, maxKbps: Int): T? {
        if (candidates.isEmpty()) return null
        val withinBudget = candidates.filter { it.first <= maxKbps }
        return (withinBudget.maxByOrNull { it.first } ?: candidates.minByOrNull { it.first })
            ?.second
    }

    // ---- Video format selection ---------------------------------------------

    internal data class VideoCandidate(
        val url: String?,
        val signatureCipher: String?,
        val width: Int,
        val height: Int,
        val kbps: Int,
        val mimeType: String,
        val durationMs: Long,
        val adaptive: Boolean,
    )

    internal fun videoCandidates(response: JsonObject, maxHeight: Int = 1080): List<VideoCandidate> {
        val data = response["streamingData"]?.jsonObject ?: return emptyList()
        val fallbackDurationMs = (response["videoDetails"]?.jsonObject?.str("lengthSeconds")?.toLongOrNull() ?: 0L) * 1000L
        fun parse(list: kotlinx.serialization.json.JsonArray?, adaptive: Boolean): List<VideoCandidate> =
            list?.map { it.jsonObject }
                ?.filter { it.str("mimeType")?.lowercase(Locale.ROOT)?.startsWith("video/") == true }
                ?.mapNotNull { o ->
                    val w = o["width"]?.jsonPrimitive?.intOrNull ?: 0
                    val h = o["height"]?.jsonPrimitive?.intOrNull ?: 0
                    if (w <= 0 || h <= 0 || w.toFloat() / h < MIN_VIDEO_ASPECT) return@mapNotNull null
                    val url = o.str("url")
                    val cipher = o.str("signatureCipher") ?: o.str("cipher")
                    if (url == null && cipher == null) return@mapNotNull null
                    VideoCandidate(
                        url = url,
                        signatureCipher = cipher,
                        width = w,
                        height = h,
                        kbps = ((o.str("bitrate")?.toLongOrNull() ?: 0L) / 1000L).toInt(),
                        mimeType = o.str("mimeType").orEmpty(),
                        durationMs = o.str("approxDurationMs")?.toLongOrNull() ?: fallbackDurationMs,
                        adaptive = adaptive,
                    )
                }.orEmpty()
        val combined = parse(data["adaptiveFormats"]?.jsonArray, adaptive = true) +
            parse(data["formats"]?.jsonArray, adaptive = false)
        return rankVideoCandidates(combined, maxHeight)
    }

    internal fun rankVideoCandidates(candidates: List<VideoCandidate>, maxHeight: Int): List<VideoCandidate> {
        if (candidates.isEmpty()) return emptyList()
        val uncipheredFirst = compareByDescending<VideoCandidate> { it.url != null }
        val (withinBudget, overBudget) = candidates.partition { it.height <= maxHeight }
        val ranked = withinBudget.sortedWith(
            compareByDescending<VideoCandidate> { it.height }
                .thenByDescending { videoCodecRank(it.mimeType) }
                .thenByDescending { it.adaptive }
                .thenByDescending { it.kbps }
                .then(uncipheredFirst),
        ) + overBudget.sortedWith(
            compareBy<VideoCandidate> { it.height }
                .thenByDescending { videoCodecRank(it.mimeType) }
                .thenByDescending { it.adaptive }
                .thenByDescending { it.kbps }
                .then(uncipheredFirst),
        )
        return if (signatureSolverBroken) ranked.sortedWith(uncipheredFirst) else ranked
    }

    private fun hasSquareVideoOnly(response: JsonObject): Boolean {
        val data = response["streamingData"]?.jsonObject ?: return false
        val entries = data["adaptiveFormats"]?.jsonArray.orEmpty().map { it.jsonObject } +
            data["formats"]?.jsonArray.orEmpty().map { it.jsonObject }
        val dims = entries.filter { it.str("mimeType")?.lowercase(Locale.ROOT)?.startsWith("video/") == true }
            .mapNotNull { o ->
                val w = o["width"]?.jsonPrimitive?.intOrNull ?: 0
                val h = o["height"]?.jsonPrimitive?.intOrNull ?: 0
                if (w > 0 && h > 0) w to h else null
            }
        return dims.isNotEmpty() && dims.all { (w, h) -> w.toFloat() / h < MIN_VIDEO_ASPECT }
    }

    private fun videoCodecRank(mimeType: String): Int {
        val m = mimeType.lowercase(Locale.ROOT)
        return when {
            "avc1" in m || ("mp4" in m && "av01" !in m && "vp" !in m) -> 3
            "vp9" in m || "vp09" in m -> 2
            else -> 1
        }
    }

    // ---- Unlocking ----------------------------------------------------------

    /** The playable URL behind a format, or null if it can't be unlocked. */
    private suspend fun streamUrl(
        videoId: String,
        format: Audio,
        poToken: String? = null,
    ): String? = unlockStreamUrl(videoId, format.url, format.signatureCipher, poToken)

    private suspend fun unlockStreamUrl(
        videoId: String,
        direct: String?,
        signatureCipher: String?,
        poToken: String? = null,
    ): String? {
        if (direct != null) {
            return appendPoToken(deobfuscate(videoId, direct, poToken), poToken)
        }

        val cipher = signatureCipher ?: return null
        val preferCloud = (signatureSolverBroken || CloudProxy.shouldProxyRequests()) &&
            CloudProxy.canAssistYoutubeDecipher()
        if (preferCloud) {
            CloudProxy.decipherYoutubeUrl(
                url = null,
                signatureCipher = cipher,
                poToken = poToken,
            )?.let { return appendPoToken(it, poToken) }
        }
        if (!signatureSolverBroken) {
            solveSignatureCipherLocally(videoId, cipher)?.let { localSolved ->
                return appendPoToken(deobfuscate(videoId, localSolved, poToken), poToken)
            }
        }
        if (!preferCloud && CloudProxy.canAssistYoutubeDecipher()) {
            CloudProxy.decipherYoutubeUrl(
                url = null,
                signatureCipher = cipher,
                poToken = poToken,
            )?.let { return appendPoToken(it, poToken) }
        }
        return null
    }

    private suspend fun solveSignatureCipherLocally(videoId: String, cipher: String): String? {
        val params = cipher.split("&")
            .mapNotNull { part ->
                val i = part.indexOf('=').takeIf { it > 0 } ?: return@mapNotNull null
                URLDecoder.decode(part.substring(0, i), "UTF-8") to
                    URLDecoder.decode(part.substring(i + 1), "UTF-8")
            }
            .toMap()

        val base = params["url"] ?: return null
        val signature = params["s"] ?: return null
        val into = params["sp"] ?: "signature"
        val solved = runCatching {
            jsPlayerManager { YoutubeJavaScriptPlayerManager.deobfuscateSignature(videoId, signature) }
        }.getOrElse {
            TrackLog.w(TAG, "signature cipher failed: ${it.message}")
            if (it.isUnparseablePlayer()) onSignatureSolverBroken(it)
            return null
        }
        val separator = if ("?" in base) "&" else "?"
        return "$base$separator$into=$solved"
    }

    internal fun appendPoToken(url: String, poToken: String?): String {
        val token = poToken?.takeIf { it.isNotBlank() } ?: return url
        val parsed = url.toHttpUrlOrNull() ?: return url
        if (!parsed.queryParameter("pot").isNullOrBlank()) return url
        if (parsed.queryParameter("sabr") == "1") return url
        return parsed.newBuilder().addQueryParameter("pot", token).build().toString()
    }

    /**
     * Whether NewPipe cannot read the current `base.js` at all, as opposed to
     * having failed to solve one particular signature.
     *
     * The wording is the only thing that distinguishes them, which is
     * unsatisfying and still worth acting on: "Could not parse deobfuscation
     * function" is thrown before this app's input is looked at, so it says
     * nothing about the track and everything about the pair of (this extractor
     * release, whatever player YouTube is currently serving).
     *
     * Matched narrowly on purpose. A false positive here costs every ciphered
     * format for the rest of the process — the ANDROID client and WEB_REMIX
     * both — so a broad "could not parse" would trade one track's failure for a
     * session's, which is the wrong way round. Every player-JS parse failure
     * NewPipe raises names the function or the script it could not read.
     */
    private fun Throwable.isUnparseablePlayer(): Boolean {
        val text = generateSequence(this) { it.cause?.takeIf { c -> c !== it } }
            .mapNotNull { it.message }
            .joinToString(" ")
            .lowercase(Locale.ROOT)
        return "deobfuscation function" in text ||
            "player js" in text ||
            "player javascript" in text ||
            "javascript base url" in text
    }

    /**
     * NewPipe cannot solve signatures against the player YouTube is currently
     * serving, so nothing that depends on solving one is worth attempting again
     * this process.
     *
     * This is the actual root cause of the report, and the reason it looks like
     * an age-restriction bug when it isn't. Ordinary tracks never reach a
     * signature at all: the device clients at the top of [CLIENTS] hand back
     * plain `url` fields, so a broken solver is invisible on everything that
     * plays. An age-restricted track is the one case where every unciphered
     * client is refused and the *only* remaining route —
     * [authenticatedWebRemixStream] — is ciphered without exception, so the
     * broken solver is fatal exactly there and nowhere else. Hence "other songs
     * played fine", and hence clearing caches and restarting not helping: the
     * parse failure is deterministic, and NewPipe caches even the failed parse's
     * exception (see [jsPlayerMutex]).
     *
     * Recorded as a flag rather than acted on, because there is nothing to do
     * about it in this file beyond not paying for it repeatedly. What makes the
     * track play regardless is [playerStream]'s authenticated retry, which gets
     * an *unciphered* URL out of a device client and never touches this path.
     * Bumping NewPipeExtractor is not the fix: no release through v0.26.5
     * addresses this parse failure, and the last upstream fix in this area
     * shipped in 2025.
     */
    private fun onSignatureSolverBroken(cause: Throwable) {
        if (signatureSolverBroken) return
        signatureSolverBroken = true
        TrackLog.w(
            TAG,
            "this NewPipe release cannot read YouTube's current player JavaScript " +
                "(${cause.message}); ciphered formats are unavailable for the rest of this session — " +
                "signed-in device clients are the only route to an age-restricted track",
        )
    }

    @Volatile
    private var signatureSolverBroken = false

    /**
     * Transform the `n` parameter when present. If deobfuscation itself fails
     * we still return the original URL — a throttled stream beats no stream,
     * and [probe] gets the final say on whether it plays at all.
     */
    private suspend fun deobfuscate(videoId: String, url: String, poToken: String? = null): String {
        val needsWork = url.toHttpUrlOrNull()?.queryParameter("n")?.isNotBlank() == true
        if (!needsWork) return url
        val preferCloud = (signatureSolverBroken || CloudProxy.shouldProxyRequests()) &&
            CloudProxy.canAssistYoutubeDecipher()
        if (preferCloud) {
            CloudProxy.decipherYoutubeUrl(url = url, signatureCipher = null, poToken = poToken)
                ?.let { return it }
        }
        if (!signatureSolverBroken) {
            val local = runCatching {
                jsPlayerManager { YoutubeJavaScriptPlayerManager.getUrlWithThrottlingParameterDeobfuscated(videoId, url) }
            }.getOrElse {
                TrackLog.w(TAG, "n-param deobfuscation failed: ${it.message}")
                if (it.isUnparseablePlayer()) onSignatureSolverBroken(it)
                null
            }
            if (local != null) return local
        }
        if (!preferCloud && CloudProxy.canAssistYoutubeDecipher()) {
            CloudProxy.decipherYoutubeUrl(url = url, signatureCipher = null, poToken = poToken)
                ?.let { return it }
        }
        return url
    }

    /**
     * Guards every call into [YoutubeJavaScriptPlayerManager].
     *
     * Its player-JS cache — the parsed code, the deobfuscation function, and
     * even a *failed* parse's exception — lives in static fields with no
     * synchronization, shared by the whole process. This app resolves more
     * than one track at once by design (a track playing while its successor
     * pre-caches — see [AudioCache][com.opentune.playback.AudioCache]),
     * so two resolves can enter these calls together; the library was never
     * written for that, and serializing access is what keeps concurrent
     * resolves from corrupting that shared state.
     *
     * A failure here is passed straight out, and deliberately so. An earlier
     * version answered one by calling [clearAllCaches] and running the block
     * again, on the reasoning that the library caches a *failed* parse's
     * exception and replays it forever, so one bad parse would otherwise be
     * permanent for the process. Measured, that cure was far worse than the
     * disease, for two reasons that only show up on a device:
     *
     *  - The failure this app actually sees — "Could not parse deobfuscation
     *    function" against a `base.js` this NewPipe release doesn't understand
     *    — is deterministic. Re-fetching the script and parsing it again cannot
     *    end differently, so the retry only ever bought a second failure, at
     *    5s to 55s a time, holding this mutex while every concurrent resolve
     *    queued behind it.
     *  - [clearAllCaches] is all-or-nothing. It throws away the parsed player
     *    JS that the *working* paths depend on — the `n` parameter transform
     *    that [newPipeStream] runs for every format it extracts — along with
     *    the one broken function. So the price of the retry was charged twice:
     *    once here, and again on the fallback that was about to succeed, which
     *    went from 2.7s warm to 49.8s against the cache this had just emptied.
     *
     * Left alone, the cached exception makes the failure free — it is what
     * turns a broken signature solve into the ~0ms no it should always have
     * been, and what lets the walk move on to something that works. The cost
     * of not clearing is that a parse which failed for a reason that has since
     * passed stays failed until the process restarts; that is a real loss, and
     * a much smaller one than a fifty-second track.
     */
    private val jsPlayerMutex = Mutex()

    private suspend fun <T> jsPlayerManager(block: () -> T): T = jsPlayerMutex.withLock { block() }

    /**
     * YouTube's current player revision, as the number a client quotes to prove
     * it is running that player.
     *
     * Named and shared rather than fetched at each of the three call sites,
     * because there is now a fourth kind of caller that is nothing to do with
     * streaming: [PlaybackTracker] needs one to be issued a tracking block at
     * all, and it has no business knowing that the value comes from parsing
     * YouTube's player JavaScript.
     *
     * Memoised for the process. It is a property of YouTube's deployment, not of
     * a track — the videoId is passed only because NewPipe's API takes one, to
     * decide which player script to fetch — and it changes on the order of days,
     * against a first parse that costs seconds.
     */
    suspend fun signatureTimestamp(videoId: String): Int? {
        cachedSignatureTimestamp?.let { return it }
        val preferCloud = (CloudProxy.shouldProxyRequests() || signatureSolverBroken) &&
            CloudProxy.canAssistYoutubeDecipher()
        if (preferCloud) {
            CloudProxy.youtubeSignatureTimestamp()?.let {
                cachedSignatureTimestamp = it
                return it
            }
        }
        if (!signatureSolverBroken) {
            val local = runCatching {
                jsPlayerManager { YoutubeJavaScriptPlayerManager.getSignatureTimestamp(videoId) }
            }
                .onFailure {
                    TrackLog.w(TAG, "no signature timestamp: ${it.message}")
                    if (it.isUnparseablePlayer()) onSignatureSolverBroken(it)
                }
                .getOrNull()
            if (local != null) {
                cachedSignatureTimestamp = local
                return local
            }
        }
        if (!preferCloud && CloudProxy.canAssistYoutubeDecipher()) {
            CloudProxy.youtubeSignatureTimestamp()?.let {
                cachedSignatureTimestamp = it
                return it
            }
        }
        return null
    }

    @Volatile
    private var cachedSignatureTimestamp: Int? = null

    /**
     * Align the URL's `cver` with the client that actually asked.
     *
     * The player response fills it in from the request, but a signature or `n`
     * transform can be solved against player JavaScript of a different vintage,
     * and googlevideo answers a version it doesn't expect with a 403.
     */
    private fun patchClientVersion(url: String, clientVersion: String): String =
        if ("cver=" in url) url.replace(Regex("cver=[^&]+"), "cver=$clientVersion") else url

    // ---- Validation ---------------------------------------------------------

    private enum class Probe {
        /** Served media bytes; safe to play and to cache. */
        OK,

        /** Answered, but refused this request — the client is the problem. */
        REFUSED,

        /** Never got an answer worth interpreting; blame nothing in particular. */
        UNREACHABLE,
    }

    /**
     * Read the end of a URL before trusting it.
     *
     * This is the whole difference between a track that fails and a track that
     * fails *visibly and instantly*. A URL that 403s is indistinguishable from
     * a good one until something reads from it; hand it to ExoPlayer and the
     * failure surfaces as a track that spins and never starts.
     *
     * The range has to be as large as the real fetch will ask for, not a token
     * one. A URL minted for a session Google has reservations about serves
     * small ranges to anybody — enough to pass a small probe — and then refuses
     * the multi-megabyte ranges actual listening is made of with a 403.
     * [PROBE_RANGE_BYTES] matches the chunk size the player and read-ahead
     * fetch with, so a grudging URL fails here instead of on the playback path.
     * Sixteen kilobytes of the answer still have to actually arrive, so a
     * response that stalls after its headers is a failure too.
     *
     * The headers are the ones the media fetch will really use — see
     * [PlayerClient.forStreamUrl] — so this tests the request that matters
     * rather than a more favourable version of it.
     */
    private fun probe(
        url: String,
        expectPrefix: String = "audio/",
        rangeBytes: Long = PROBE_RANGE_BYTES,
    ): Probe {
        val builder = okhttp3.Request.Builder().url(url)
            .header("Range", "bytes=0-${rangeBytes - 1}")
        mediaHeadersFor(url).forEach { (name, value) ->
            builder.header(name, value)
        }
        return try {
            prober.newCall(builder.build()).execute().use { response ->
                when {
                    response.code in REFUSAL_CODES -> Probe.REFUSED
                    response.code !in 200..299 && response.code != 416 -> Probe.UNREACHABLE
                    // A refusal dressed as a success: an error page, or the
                    // consent/captcha interstitial, rather than media.
                    response.header("Content-Type")?.startsWith(expectPrefix) != true -> Probe.REFUSED
                    // Headers can arrive long before a body that never does —
                    // exactly the shaping this whole path exists to sidestep.
                    // Insisting on the bytes is the point: a trickle that
                    // yields its first byte and stalls is a failure too.
                    response.body?.source()?.request(PROBE_READ_BYTES) != true -> Probe.UNREACHABLE
                    else -> Probe.OK
                }
            }
        } catch (e: Exception) {
            TrackLog.w(TAG, "probe failed: ${e.message}")
            Probe.UNREACHABLE
        }
    }

    private val REFUSAL_CODES = setOf(403, 404, 410)

    /**
     * The probe's own client: the app's, but on a short leash.
     *
     * [Http.client]'s 30-second read timeout is right for a stream being
     * consumed as it arrives and far too patient for a yes/no question —
     * waiting it out is indistinguishable from the stall being tested for.
     * Built from the shared client, so the connection pool and DNS are the
     * same ones the real fetch will use.
     */
    private val prober by lazy {
        Http.client.newBuilder()
            .callTimeout(PROBE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
            .build()
    }

    private const val PROBE_TIMEOUT_SECONDS = 6L

    /**
     * How much the probe asks for, in one range.
     *
     * Has to match what the real fetch asks for ([ChunkedDataSource] and
     * [AudioCache] both fetch two-megabyte ranges), or a URL that grudges real
     * listening-sized requests — while still serving token ones — sails through
     * the probe and dies on the playback path instead.
     */
    private const val PROBE_RANGE_BYTES = 2L * 1024 * 1024

    /** How much of the answer must actually arrive, to catch a stalled body. */
    private const val PROBE_READ_BYTES = 16L * 1024

    // ---- Clients stood down -------------------------------------------------

    /**
     * Clients refused a given track, and until when.
     *
     * A refusal is rarely about the track alone — it usually means Google has
     * stopped answering that identity — but it is recorded per track because
     * that is the granularity it can be observed at. Keyed the same way it is
     * looked up, so a stale entry costs one retry rather than a lasting hole.
     */
    private val standDownUntil = ConcurrentHashMap<String, Long>()

    private const val STAND_DOWN_MS = 10 * 60 * 1000L

    private fun key(videoId: String, client: PlayerClient) =
        "$videoId|${client.clientName}@${client.clientVersion}"

    private fun standDown(videoId: String, client: PlayerClient) {
        standDownUntil[key(videoId, client)] = SystemClock.elapsedRealtime() + STAND_DOWN_MS
    }

    private fun isStoodDown(videoId: String, client: PlayerClient): Boolean =
        isStoodDown(key(videoId, client)) || isStoodDown(key(client))

    private fun isStoodDown(k: String): Boolean {
        val until = standDownUntil[k] ?: return false
        if (until > SystemClock.elapsedRealtime()) return true
        standDownUntil.remove(k)
        return false
    }

    /**
     * Which tracks each client has been refused since it last served one.
     *
     * [standDownEverywhere] is the right answer for a client that has stopped
     * being served, and reading the refusal is the hard part: Google says no in
     * whatever words it likes, and only some of them are recognisable. So this
     * does not try to read it. A client asked for one track and refused has
     * told us about that track; a client asked for three different tracks and
     * refused all three, without serving anything in between, has told us about
     * itself — whatever the wording. Videos rather than a count because one
     * track can put the same client through this twice (see [resolveForDownload],
     * which walks for AAC and then for anything), and two refusals of the same
     * track are one piece of evidence.
     */
    private val refusalsByClient = ConcurrentHashMap<String, MutableSet<String>>()

    /**
     * How much evidence is enough. Low, because the cost of being wrong is
     * bounded by [STAND_DOWN_MS] and the cost of being slow is paid on every
     * track: three tracks of the walk, then the rest of the ten minutes going
     * straight to what works.
     */
    private const val REFUSALS_BEFORE_STANDING_DOWN = 3

    /** A client answered about [videoId], and the answer was no use. */
    private fun refused(videoId: String, client: PlayerClient) {
        val refusedTracks = refusalsByClient.computeIfAbsent(key(client)) {
            ConcurrentHashMap.newKeySet<String>()
        }
        refusedTracks.add(videoId)
        if (refusedTracks.size >= REFUSALS_BEFORE_STANDING_DOWN) {
            // Cleared as it escalates, so that when the stand-down expires the
            // client is owed a fresh [REFUSALS_BEFORE_STANDING_DOWN] tracks
            // rather than being stood down again by the first one.
            refusalsByClient.remove(key(client))
            standDownEverywhere(client)
        }
    }

    /**
     * A client served a track, so what came before it was about those tracks
     * rather than about the client.
     */
    private fun served(client: PlayerClient) {
        refusalsByClient.remove(key(client))
    }

    /**
     * A client refused the session rather than the track — see [playerStream].
     *
     * Shares [standDownUntil] and its expiry with the per-track case, under a
     * key naming no video. The expiry is the whole reason this is safe to do
     * app-wide: Google's decisions here last hours but not forever, so one
     * track every [STAND_DOWN_MS] pays for a full walk and finds out whether
     * the client is being served again, while the rest go straight to what
     * works.
     */
    private fun standDownEverywhere(client: PlayerClient) {
        val k = key(client)
        if (!isStoodDown(k)) {
            TrackLog.d(TAG, "${client.clientName} is refusing this session; standing it down app-wide")
        }
        standDownUntil[k] = SystemClock.elapsedRealtime() + STAND_DOWN_MS
        // The walk starts from whichever client last worked; a client that is
        // now being skipped everywhere must not be that one.
        if (preferred == client) preferred = null
    }

    private fun key(client: PlayerClient) = "*|${client.clientName}@${client.clientVersion}"

    /**
     * A URL that [probe] cleared has been refused while actually playing.
     *
     * Everything above assumes a URL that served bytes once will keep serving
     * them, and mostly that holds. When it doesn't, nothing here would ever
     * find out: [probe] runs before playback and not again, so a client that
     * goes bad mid-session stays [preferred], and [recent] keeps handing back
     * the same dead URL for the rest of its TTL. Every following track then
     * fails the same way, and the app can only be talked out of it by being
     * restarted — which is the one symptom users actually report.
     *
     * So the refusal is fed back: forget the URL, stand the client down for
     * that track, and give up the preference so the next resolve starts from
     * the top of [CLIENTS] rather than from the client that just failed.
     *
     * Called from the playback path — see
     * [ChunkedDataSource][com.opentune.playback.ChunkedDataSource].
     */
    fun onPlaybackRefused(url: String, responseCode: Int) {
        if (responseCode !in REFUSAL_CODES) return
        // Only googlevideo's URLs say anything about a [PlayerClient]. Anything
        // else — a module's stream URL, a downloaded file — carries no `c`
        // parameter, and [PlayerClient.forStreamUrl] answers IOS for a URL it
        // can't read rather than nothing. So without this, a Tidal URL
        // answering 404 stands down the client that mints most of YouTube's,
        // and the next YouTube track pays for a failure on a different server.
        if (url.toHttpUrlOrNull()?.host?.endsWith("googlevideo.com") != true) return
        // A URL InnerTubeX minted is its refusal, not one of [CLIENTS]': it
        // excludes that client variant, and the next track starts on our walk.
        InnerTubeXResolver.onRefused(url)?.let { videoId ->
            recent.remove(videoId)
            if (engine == Engine.INNERTUBEX) {
                engine = Engine.OWN
                switchedAt = SystemClock.elapsedRealtime()
            }
            return
        }
        val client = PlayerClient.forStreamUrl(url)
        // Keyed by videoId, and the fetch only knows the googlevideo URL it was
        // handed; the map is a latency cache of a few dozen entries, so finding
        // the way back costs nothing worth measuring.
        recent.entries.firstOrNull { it.value.url == url }?.key?.let { videoId ->
            recent.remove(videoId)
            standDown(videoId, client)
        }
        evictAndStandDownVideo(url, client)
        // Independent of that lookup on purpose: standing down the preference
        // is what breaks the loop, and it must still happen if the URL has
        // already aged out of the cache.
        if (preferred == client) {
            TrackLog.w(TAG, "${client.clientName} refused a URL it had already served; standing it down")
            preferred = null
        }
    }

    /** Stands down the client behind a failing music video URL regardless of HTTP/codec error type. */
    fun standDownVideoUrl(url: String) {
        if (url.toHttpUrlOrNull()?.host?.endsWith("googlevideo.com") != true) return
        evictAndStandDownVideo(url, PlayerClient.forStreamUrl(url))
    }

    private fun evictAndStandDownVideo(url: String, client: PlayerClient) {
        val it = recentVideos.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            val stream = entry.value.stream ?: continue
            if (stream.url == url) {
                standDown(entry.key, client)
                if (stream.videoId != entry.key) standDown(stream.videoId, client)
                it.remove()
            }
        }
    }

    // ---- Failsafe -----------------------------------------------------------

    /**
     * NewPipe's full extractor, kept for the case where every player client has
     * been turned away — it re-derives everything itself and is updated
     * upstream when YouTube changes, so it works when nothing else does.
     *
     * Last rather than first because of what it costs: it scrapes the watch
     * page, which is the request Google shapes hardest, and a shaped response
     * can hold this call open for the better part of a minute. Worth waiting
     * out when the alternative is silence; not worth paying for every track.
     *
     * Driven through [StreamExtractor][org.schabi.newpipe.extractor.stream.StreamExtractor]
     * directly rather than through `StreamInfo.getInfo`, which is the obvious
     * call and the expensive one. `getInfo` assembles everything a video page
     * has — it drives forty-odd extractor methods, among them `getVideoStreams`
     * and `getVideoOnlyStreams`, and YouTube answers those with twenty to
     * thirty formats whose `n` parameter each has to be transformed by running
     * YouTube's player JavaScript. This app then discards every one of them and
     * keeps the audio. Fetching the page and asking only for [audioStreams]
     * pays that transform four or five times instead: measured on-device at
     * 49.8s against 2.3s for the same track over the same connection.
     */
    private suspend fun newPipeStream(
        videoId: String,
        select: (List<Pair<Int, AudioStream>>) -> AudioStream?,
    ): Stream {
        return withExtractionRetries(videoId) { extractStream(videoId, select) }
    }

    private suspend fun <T> withExtractionRetries(videoId: String, block: suspend () -> T): T {
        var failure: Exception? = null
        repeat(EXTRACTION_ATTEMPTS) { attempt ->
            if (attempt > 0) delay(EXTRACTION_RETRY_MS * attempt)
            try {
                return block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: LinkageError) {
                throw IOException("Extractor cannot run on this device: $e", e)
            } catch (e: Exception) {
                permanentReason(e)?.let { reason ->
                    TrackLog.w(TAG, "extraction will not succeed for $videoId: $reason")
                    throw e
                }
                TrackLog.w(
                    TAG,
                    "extraction attempt ${attempt + 1} of $EXTRACTION_ATTEMPTS failed for $videoId: ${e.message}",
                )
                failure = e
            }
        }
        throw failure ?: IllegalStateException("Track unavailable: no streams")
    }

    /**
     * Why [e] means "never", or null if it only means "not just now".
     *
     * The distinction is the difference between one failed track and a request
     * storm, and it is not available from the exception hierarchy: NewPipe files
     * a takedown, a region block and a truncated watch page under the same
     * [ParsingException] ancestry, so a `catch (e: Exception)` treats "this
     * video does not exist" exactly like "the page arrived cut in half". Every
     * retry in this app sat downstream of that conflation.
     *
     * Kept as a message rather than a boolean because the message is what the
     * listener eventually sees, and "This video is age-restricted" is a
     * different thing to be told than `ERROR_CODE_IO_UNSPECIFIED`.
     */
    internal fun permanentReason(e: Throwable): String? = when (e) {
        is PermanentlyUnplayableException -> e.message ?: "This track cannot be played"
        // The whole reason this function exists — see [newPipeStream].
        is AgeRestrictedContentException ->
            if (Innertube.cookie == null) {
                "This track is age-restricted. Sign in to YouTube to play it."
            } else {
                "YouTube will not serve this age-restricted track to this app."
            }
        is GeographicRestrictionException -> "This track isn't available in your country"
        is UnsupportedContentInCountryException -> "This track isn't available in your country"
        is PaidContentException -> "This track is paid content"
        is YoutubeMusicPremiumContentException -> "This track needs YouTube Music Premium"
        is PrivateContentException -> "This track is private"
        is AccountTerminatedException -> "The channel behind this track was terminated"
        is SoundCloudGoPlusContentException -> "This track needs SoundCloud Go+"
        is Innertube.UnplayableException ->
            when {
                // An age gate is only permanent once the session that could get
                // past it has been tried and refused. Signed out it is a
                // sentence with an action attached, and [resolve] must not cache
                // it in a way that survives the listener taking that action —
                // hence [onSessionChanged].
                e.isAgeGate ->
                    if (Innertube.cookie == null) {
                        "This track is age-restricted. Sign in to YouTube to play it."
                    } else {
                        null
                    }
                e.isPermanent -> e.message
                else -> null
            }
        // ExoPlayer and the coroutine machinery both wrap freely, and the
        // classification has to survive being wrapped or it never fires: the
        // failure that reaches [resolveUncached] arrives as whatever the last
        // layer chose to throw it as.
        else -> e.cause?.takeIf { it !== e }?.let(::permanentReason)
    }

    /** How many times the watch page is worth asking for before giving up. */
    private const val EXTRACTION_ATTEMPTS = 3

    /** Multiplied by the attempt number, so the wait grows if the first retry doesn't take. */
    private const val EXTRACTION_RETRY_MS = 1000L

    /**
     * One extraction at a time, across the whole app.
     *
     * Extraction is not the network-bound step it looks like. Fetching the
     * watch page is the small part; the expensive part is running YouTube's
     * player JavaScript through Rhino to transform each format's `n`
     * parameter, which is CPU work on a phone against static state NewPipe
     * shares process-wide. Run concurrently it does not share out, it
     * collapses — measured on-device at 1.8s alone, 16.2s with two in flight
     * (both finishing within 35ms of each other, which is the tell), and 30.3s
     * with three. Read-ahead is what puts three or four in flight: the track
     * being waited on plus [AudioCache][com.opentune.playback.AudioCache]'s
     * queue warm-up, every one of them an extraction now that no player client
     * is being served.
     *
     * So they are queued rather than raced. Serialised, three cost about two
     * seconds each in turn instead of thirty seconds each at once, and the one
     * a listener is actually waiting on is behind at most one other — see
     * `QUEUE_LOOKAHEAD`, kept at one for exactly this reason. The bound on how
     * long a single holder can keep the gate is [EXTRACTOR_TIMEOUT_SECONDS].
     */
    private val extractionGate = Mutex()

    private suspend fun extractStream(
        videoId: String,
        select: (List<Pair<Int, AudioStream>>) -> AudioStream?,
    ): Stream = extractionGate.withLock {
        withContext(Dispatchers.IO) {
            val waited = SystemClock.elapsedRealtime()
            val viaProxy = CloudProxy.shouldProxyRequests()
            val extractor = ServiceList.YouTube.getStreamExtractor(
                "https://www.youtube.com/watch?v=$videoId",
            )
            extractor.fetchPage()
            val candidates = extractor.audioStreams
                // Progressive only — DASH/HLS entries carry a manifest, not a URL.
                .filter {
                    !it.content.isNullOrBlank() &&
                        it.deliveryMethod == DeliveryMethod.PROGRESSIVE_HTTP
                }
            val stream = select(candidates.map { it.averageBitrate to it })
                ?: error("Track unavailable: no audio streams")
            TrackLog.d(
                TAG,
                "NewPipe picked ${stream.format?.name} @ ${stream.averageBitrate}kbps " +
                    "(extraction held the gate ${SystemClock.elapsedRealtime() - waited}ms)",
            )
            CloudProxy.recordStreamOrigin(stream.content, viaProxy)
            // stream.content is already playable, not raw: YoutubeStreamExtractor
            // resolves the signature cipher and the `n` parameter itself while
            // building audioStreams, through the same YoutubeJavaScriptPlayerManager
            // this file also calls directly. Running it through deobfuscate() again
            // was a second, redundant trip through that same machinery on every
            // fallback — real latency (and a second chance to hit whatever's
            // currently failing it) spent solving something already solved.
            Stream(
                url = stream.content,
                kbps = stream.averageBitrate,
                mimeType = stream.mime,
            )
        }
    }

    private suspend fun extractVideoStream(videoId: String, maxHeight: Int): VideoStream? {
        var adaptiveChosen: VideoCandidate? = null
        val extracted = extractionGate.withLock {
            withContext(Dispatchers.IO) {
                val waited = SystemClock.elapsedRealtime()
                val viaProxy = CloudProxy.shouldProxyRequests()
                val extractor = ServiceList.YouTube.getStreamExtractor("https://www.youtube.com/watch?v=$videoId")
                extractor.fetchPage()
                val durationMs = runCatching { extractor.length * 1000L }.getOrDefault(0L)
                val all = extractor.videoOnlyStreams.map { it to true } + extractor.videoStreams.map { it to false }
                val candidates = all.mapNotNull { (v, adaptive) ->
                    if (v.content.isNullOrBlank() || v.deliveryMethod != DeliveryMethod.PROGRESSIVE_HTTP) return@mapNotNull null
                    val parsedH = v.height.takeIf { it > 0 }
                        ?: v.resolution.orEmpty().takeWhile(Char::isDigit).toIntOrNull()
                        ?: 0
                    val parsedW = v.width.takeIf { it > 0 } ?: if (parsedH > 0) (parsedH * 16) / 9 else 0
                    if (parsedH <= 0 || parsedW <= 0 || parsedW.toFloat() / parsedH < MIN_VIDEO_ASPECT) return@mapNotNull null
                    VideoCandidate(
                        url = v.content,
                        signatureCipher = null,
                        width = parsedW,
                        height = parsedH,
                        kbps = (v.bitrate / 1000).coerceAtLeast(0),
                        mimeType = v.format?.mimeType.orEmpty(),
                        durationMs = durationMs,
                        adaptive = adaptive,
                    )
                }
                val ranked = rankVideoCandidates(candidates, maxHeight)
                val chosen = ranked.firstOrNull { candidate ->
                    val url = candidate.url ?: return@firstOrNull false
                    CloudProxy.recordStreamOrigin(url, viaProxy)
                    probe(url, expectPrefix = "video/", rangeBytes = VIDEO_PROBE_RANGE_BYTES) == Probe.OK
                } ?: return@withContext null
                val audio = if (!chosen.adaptive) {
                    null
                } else {
                    extractor.audioStreams
                        .filter { !it.content.isNullOrBlank() && it.deliveryMethod == DeliveryMethod.PROGRESSIVE_HTTP }
                        .sortedWith(
                            compareByDescending<AudioStream> { it.isM4a || it.isWebmOpus }
                                .thenByDescending { it.averageBitrate },
                        )
                        .firstNotNullOfOrNull { candidate ->
                            val audioUrl = candidate.content ?: return@firstNotNullOfOrNull null
                            CloudProxy.recordStreamOrigin(audioUrl, viaProxy)
                            if (probe(audioUrl, expectPrefix = "audio/", rangeBytes = PROBE_RANGE_BYTES) == Probe.OK) {
                                Stream(audioUrl, candidate.averageBitrate, candidate.mime)
                            } else null
                        }
                }
                TrackLog.d(
                    TAG,
                    "NewPipe picked video ${chosen.width}x${chosen.height} (${chosen.mimeType}, adaptive=${chosen.adaptive}, audio=${audio?.kbps ?: 0}kbps) " +
                        "(extraction held the gate ${SystemClock.elapsedRealtime() - waited}ms)",
                )
                if (chosen.adaptive && audio == null) {
                    adaptiveChosen = chosen
                    return@withContext null
                }
                VideoStream(
                    videoId = videoId,
                    url = chosen.url!!,
                    width = chosen.width,
                    height = chosen.height,
                    kbps = chosen.kbps,
                    mimeType = chosen.mimeType,
                    durationMs = chosen.durationMs,
                    audioUrl = audio?.url,
                    audioKbps = audio?.kbps ?: 0,
                    audioMimeType = audio?.mimeType,
                )
            }
        }
        if (extracted != null) return extracted
        val chosen = adaptiveChosen ?: return null
        val fallbackAudio = runCatching { playerStream(videoId, ::rankForPlayback) }
            .onFailure { if (it is CancellationException) throw it }
            .getOrNull() ?: return null
        return VideoStream(
            videoId = videoId,
            url = chosen.url!!,
            width = chosen.width,
            height = chosen.height,
            kbps = chosen.kbps,
            mimeType = chosen.mimeType,
            durationMs = chosen.durationMs,
            audioUrl = fallbackAudio.url,
            audioKbps = fallbackAudio.kbps,
            audioMimeType = fallbackAudio.mimeType,
        )
    }

    /**
     * The container, which is all NewPipe's mime type reports.
     *
     * `MediaFormat.WEBMA_OPUS` — what YouTube's Opus arrives as — carries the
     * mime type `audio/webm`, identical to the Vorbis-in-WebM entry beside it.
     * Accurate about the bytes, and useless for telling the codec apart, which
     * is what [isM4a] is asked of the format for instead.
     */
    private val AudioStream.mime: String get() = format?.mimeType.orEmpty()

    /**
     * Whether these bytes are AAC in MP4, asked of the format rather than its
     * name.
     *
     * The name would in fact do here — `MediaFormat.M4A` reports `audio/mp4`,
     * the same thing the player endpoint calls it — but the enum is what
     * actually carries the answer, and the sibling case is a standing warning
     * against reading these mime types as codecs: the format that means Opus
     * says `audio/webm`, so a download demanding Opus by name concluded the
     * track hadn't any and fell through, while playback took the very same
     * stream and played it as Opus.
     */
    private val AudioStream.isM4a: Boolean
        get() = format == MediaFormat.M4A

    private val AudioStream.isWebmOpus: Boolean
        get() = format == MediaFormat.WEBMA_OPUS

    // ---- Cache --------------------------------------------------------------

    /**
     * How many bytes the whole track is, or null if the URL doesn't say.
     *
     * Every progressive googlevideo URL carries the figure as `clen`. It is
     * worth reading from there because the alternative is an HTTP request that
     * reaches the end of the resource: a bounded range never reveals the total,
     * so read-ahead would have no way to know when it was finished. Resolving
     * is memoised, so asking costs nothing beyond the first time.
     */
    suspend fun contentLength(videoId: String): Long? =
        resolve(videoId).toHttpUrlOrNull()?.queryParameter("clen")?.toLongOrNull()

    private class Resolved(val url: String, val at: Long)
    private class ResolvedVideo(val stream: VideoStream?, val at: Long)

    /**
     * Stream URLs already resolved, by videoId — and, since [resolve] only ever
     * stores one that has served bytes, already known good rather than merely
     * recent.
     *
     * Google issues them with several hours of validity, so the ceiling here is
     * chosen for a different reason: a URL is tied to the playback session that
     * minted it, and holding one indefinitely means a stale entry survives long
     * enough to fail a play. Twenty minutes covers a track and the seeking
     * around it while staying well inside the window where the URL is good.
     */
    private val recent = ConcurrentHashMap<String, Resolved>()
    private val recentVideos = ConcurrentHashMap<String, ResolvedVideo>()

    /** Whether [videoId]'s address is at hand, so starting it needn't wait for one. */
    fun isFresh(videoId: String): Boolean =
        recent[videoId]?.let { SystemClock.elapsedRealtime() - it.at < URL_TTL_MS } == true

    private const val URL_TTL_MS = 20 * 60 * 1000L
    private const val VIDEO_MISS_TTL_MS = 3 * 60 * 1000L
    private const val VIDEO_PROBE_RANGE_BYTES = PROBE_RANGE_BYTES
    private const val MIN_VIDEO_ASPECT = 1.2f

    /** Enough for the queue in hand; this is a latency cache, not a store. */
    private const val MAX_REMEMBERED = 32

    /** See [resolveForDownload]: one walk to burn a stale visitor id, one to use its replacement. */
    private const val DOWNLOAD_ATTEMPTS = 2

    private const val ENGINE_RETRY_MS = 10 * 60 * 1000L

    /** Client variants InnerTubeX may try per track before the other engine is asked. */
    private const val INNERTUBEX_ATTEMPTS = 2

    /** Total time budget for InnerTubeX before falling back so broken extractors never stall playback. */
    private const val INNERTUBEX_TIMEOUT_MS = 10_000L

    /** Long enough for a freshly minted visitor id to be worth anything, short enough not to be felt. */
    private const val DOWNLOAD_RETRY_MS = 500L

    private fun remember(videoId: String, url: String) {
        if (recent.size >= MAX_REMEMBERED) {
            val cutoff = SystemClock.elapsedRealtime() - URL_TTL_MS
            recent.entries.removeAll { it.value.at < cutoff }
            if (recent.size >= MAX_REMEMBERED) recent.clear()
        }
        recent[videoId] = Resolved(url, SystemClock.elapsedRealtime())
    }

    private fun rememberVideo(videoId: String, stream: VideoStream?) {
        if (recentVideos.size >= MAX_REMEMBERED) {
            val cutoff = SystemClock.elapsedRealtime() - URL_TTL_MS
            recentVideos.entries.removeAll { it.value.at < cutoff }
            if (recentVideos.size >= MAX_REMEMBERED) recentVideos.clear()
        }
        recentVideos[videoId] = ResolvedVideo(stream, SystemClock.elapsedRealtime())
    }
}
