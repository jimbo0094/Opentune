package com.opentune.data.cloud

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import com.opentune.data.TrackLog as Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.runBlocking
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import java.io.IOException
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * Coordinates routing YouTube API/resolution calls and `googlevideo.com` media streams through
 * the user's NepTune Cloud Server (`POST /v1/proxy/fetch`, `POST /v1/proxy/ticket`, `/v1/proxy/stream`).
 *
 * Operates in three per-device modes ([CloudProxyMode]):
 * - [CloudProxyMode.OFF]: never proxies.
 * - [CloudProxyMode.AUTO]: runs direct until YouTube issues a bot-check or IP refusal, then activates
 *   cloud proxying for [AUTO_FALLBACK_TTL_MS] or until the default OS network changes.
 * - [CloudProxyMode.ON]: always routes YouTube resolution + streams through the cloud server while signed in.
 */
object CloudProxy {
    private const val TAG = "CloudProxy"

    /** Marker attached to requests targeting the Cloud server itself so [interceptor] never recurses. */
    object BypassTag

    interface CredentialsProvider {
        val isAuthenticated: Boolean
        val serverUrl: String?
        suspend fun accessToken(forceRefresh: Boolean = false): String?
        suspend fun fetchYoutubeMeta(refresh: Boolean = false): CloudYoutubePlayerMetaResponse? = null
        suspend fun decipherYoutube(request: CloudYoutubeDecipherRequest): CloudYoutubeDecipherResponse? = null
    }

    internal const val AUTO_FALLBACK_TTL_MS = 30L * 60 * 1000L
    internal const val TICKET_REFRESH_MARGIN_MS = 2L * 60 * 1000L
    private const val PLAYER_META_TTL_MS = 30L * 60 * 1000L
    private const val MAX_UPSTREAM_HEADERS = 40
    private const val MAX_FETCH_REQUEST_BODY_BYTES = 4L * 1024 * 1024
    private const val MAX_MINTED_TRACKED = 512
    private const val MAX_TICKETS = 128

    private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    private val HOP_BY_HOP_REQUEST_HEADERS = setOf(
        "host",
        "content-length",
        "connection",
        "accept-encoding",
        "transfer-encoding",
        "upgrade",
        "keep-alive",
        "proxy-connection",
    )
    private val STREAM_FORWARDED_REQUEST_HEADERS = listOf(
        "Range",
        "If-Range",
        "If-None-Match",
        "If-Modified-Since",
        "Accept",
    )
    private val STREAM_FORWARDED_LOWER = STREAM_FORWARDED_REQUEST_HEADERS.map { it.lowercase(Locale.ROOT) }.toSet()
    private val OMITTED_FETCH_RESPONSE_HEADERS = setOf(
        "content-length",
        "content-encoding",
        "transfer-encoding",
        "connection",
    )

    private data class TicketCacheKey(
        val url: String,
        val headers: Map<String, String>,
    )

    private data class CachedTicket(
        val ticket: String,
        val expiresAtMs: Long,
        val serverUrl: String,
    )

    @Volatile internal var credentialsProvider: CredentialsProvider? = null
    @Volatile internal var clockMs: () -> Long = { System.currentTimeMillis() }

    /**
     * Invoked whenever active proxy routing transitions (`false -> true` or `true -> false`)
     * or the user changes [CloudProxyMode], so resolvers discard IP-bound state (`visitorData`, cached URLs).
     */
    @Volatile var onRoutingTransition: ((active: Boolean) -> Unit)? = null

    private val _mode = MutableStateFlow(CloudProxyMode.AUTO)
    val mode: StateFlow<CloudProxyMode> = _mode.asStateFlow()

    private val _routingActive = MutableStateFlow(false)
    val routingActive: StateFlow<Boolean> = _routingActive.asStateFlow()

    private data class RoutingState(val active: Boolean, val changed: Boolean)

    private data class CachedPlayerMeta(
        val signatureTimestamp: Int,
        val serverUrl: String,
        val atMs: Long,
    )

    @Volatile private var autoFallbackUntilMs: Long = 0L
    @Volatile private var lastActive: Boolean = false
    @Volatile private var networkWatcherStarted = 0
    @Volatile private var activeNetworkHandle: Long? = null
    @Volatile private var cachedPlayerMeta: CachedPlayerMeta? = null

    private val transitionLock = Any()
    private val mintedProxied = ConcurrentHashMap<String, Boolean>()
    private val ticketCache = ConcurrentHashMap<TicketCacheKey, CachedTicket>()
    private val ticketLocks = ConcurrentHashMap<TicketCacheKey, Any>()

    fun init(context: Context, initialMode: CloudProxyMode, provider: CredentialsProvider) {
        credentialsProvider = provider
        _mode.value = initialMode
        cachedPlayerMeta = null
        attachNetworkMonitor(context)
        recomputeActiveState(notify = false)
        Log.d(TAG, "initialized mode=${initialMode.id} available=${isAvailable()} active=${_routingActive.value}")
    }

    fun onModeChanged(newMode: CloudProxyMode) {
        _mode.value = newMode
        autoFallbackUntilMs = 0L
        ticketCache.clear()
        ticketLocks.clear()
        cachedPlayerMeta = null
        if (newMode == CloudProxyMode.OFF) {
            mintedProxied.clear()
        }
        recomputeActiveState(notify = true)
        Log.d(TAG, "mode changed to ${newMode.id} (available=${isAvailable()}, active=${_routingActive.value})")
    }

    fun onAuthChanged(authenticated: Boolean) {
        autoFallbackUntilMs = 0L
        ticketCache.clear()
        ticketLocks.clear()
        cachedPlayerMeta = null
        if (!authenticated) {
            mintedProxied.clear()
        }
        recomputeActiveState(notify = true)
        Log.d(TAG, "auth changed authenticated=$authenticated mode=${_mode.value.id} active=${_routingActive.value}")
    }

    fun isAvailable(): Boolean {
        val creds = credentialsProvider ?: return false
        return creds.isAuthenticated && !CloudClient.normalizeServerUrl(creds.serverUrl).isNullOrBlank()
    }

    /** True when the user allows Cloud-assisted YouTube cipher/meta resolution on this device. */
    fun canAssistYoutubeDecipher(): Boolean = _mode.value != CloudProxyMode.OFF && isAvailable()

    /** True when YouTube API/resolution requests should route via Cloud Proxy right now. */
    fun shouldProxyRequests(): Boolean = recomputeActiveState(notify = true).active

    fun canActivateAutoFallback(): Boolean =
        _mode.value == CloudProxyMode.AUTO && isAvailable() && !shouldProxyRequests()

    /** Enables Auto proxy fallback for [AUTO_FALLBACK_TTL_MS] if [mode] is [CloudProxyMode.AUTO]. */
    fun activateAutoFallback(reason: String): Boolean {
        if (_mode.value != CloudProxyMode.AUTO || !isAvailable()) return false
        autoFallbackUntilMs = clockMs() + AUTO_FALLBACK_TTL_MS
        Log.w(TAG, "Activating NepTune Cloud Proxy auto-fallback ($reason)")
        recomputeActiveState(notify = true)
        return true
    }

    /** Fetches and caches YouTube's current signatureTimestamp via NepTune Cloud when allowed. */
    suspend fun youtubeSignatureTimestamp(forceRefresh: Boolean = false): Int? {
        if (!canAssistYoutubeDecipher()) return null
        val creds = credentialsProvider ?: return null
        val serverUrl = CloudClient.normalizeServerUrl(creds.serverUrl) ?: return null
        val now = clockMs()
        if (!forceRefresh) {
            cachedPlayerMeta?.takeIf {
                it.serverUrl == serverUrl && it.signatureTimestamp > 0 && now - it.atMs < PLAYER_META_TTL_MS
            }?.let { return it.signatureTimestamp }
        }
        val meta = runCatching { creds.fetchYoutubeMeta(forceRefresh) }
            .onFailure { Log.w(TAG, "Cloud youtube/meta failed: ${it.message}") }
            .getOrNull()
            ?: return null
        val sts = meta.signatureTimestamp.takeIf { it > 0 } ?: return null
        cachedPlayerMeta = CachedPlayerMeta(sts, serverUrl, clockMs())
        return sts
    }

    /** Deciphers a YouTube stream URL or `signatureCipher` via NepTune Cloud (`youtubei.js`). */
    suspend fun decipherYoutubeUrl(
        url: String?,
        signatureCipher: String?,
        poToken: String? = null,
    ): String? {
        if (!canAssistYoutubeDecipher()) return null
        if (url.isNullOrBlank() && signatureCipher.isNullOrBlank()) return null
        val creds = credentialsProvider ?: return null
        val serverUrl = CloudClient.normalizeServerUrl(creds.serverUrl) ?: return null
        val resp = runCatching {
            creds.decipherYoutube(
                CloudYoutubeDecipherRequest(
                    items = listOf(CloudYoutubeDecipherItem(url = url, signatureCipher = signatureCipher)),
                    poToken = poToken?.takeIf { it.isNotBlank() },
                ),
            )
        }.onFailure {
            Log.w(TAG, "Cloud youtube/decipher failed: ${it.message}")
        }.getOrNull() ?: return null

        if (resp.signatureTimestamp > 0) {
            cachedPlayerMeta = CachedPlayerMeta(resp.signatureTimestamp, serverUrl, clockMs())
        }
        return resp.urls.firstOrNull()?.takeIf { it.isNotBlank() }
    }

    fun resetAutoFallback(clearMintedOrigins: Boolean = false) {
        autoFallbackUntilMs = 0L
        if (clearMintedOrigins) {
            mintedProxied.clear()
            ticketCache.clear()
            ticketLocks.clear()
        }
        recomputeActiveState(notify = true)
    }

    /**
     * Records whether [url] (or its underlying media URL) was minted via Cloud Proxy ([proxied] = true)
     * or directly ([proxied] = false), so subsequent probes/seeks/range chunks stick to the same exit IP.
     */
    fun recordStreamOrigin(url: String, proxied: Boolean) {
        if (url.isBlank()) return
        if (mintedProxied.size >= MAX_MINTED_TRACKED) {
            mintedProxied.clear()
        }
        mintedProxied[url] = proxied
    }

    internal fun shouldProxyStream(url: String): Boolean {
        if (_mode.value == CloudProxyMode.OFF || !isAvailable()) return false
        mintedProxied[url]?.let { return it }
        val nowProxying = shouldProxyRequests()
        recordStreamOrigin(url, nowProxying)
        return nowProxying
    }

    internal fun isYouTubeApiHost(host: String): Boolean {
        val h = host.lowercase(Locale.ROOT)
        return h == "youtube.com" ||
            h.endsWith(".youtube.com") ||
            h == "youtubei.googleapis.com" ||
            h.endsWith(".youtubei.googleapis.com") ||
            h == "youtu.be" ||
            h == "youtube-nocookie.com" ||
            h.endsWith(".youtube-nocookie.com") ||
            h == "jnn-pa.googleapis.com"
    }

    internal fun isGoogleVideoHost(host: String): Boolean {
        val h = host.lowercase(Locale.ROOT)
        return h == "googlevideo.com" || h.endsWith(".googlevideo.com")
    }

    /** OkHttp application interceptor attached to shared [com.opentune.data.Http.client]. */
    val interceptor = Interceptor { chain ->
        val request = chain.request()
        if (request.tag(BypassTag::class.java) != null || isCloudServerHost(request.url)) {
            return@Interceptor chain.proceed(request)
        }
        val host = request.url.host
        val urlStr = request.url.toString()
        when {
            isGoogleVideoHost(host) && shouldProxyStream(urlStr) -> proxyMediaStream(chain, request)
            isYouTubeApiHost(host) && shouldProxyRequests() -> proxyApiFetch(chain, request)
            else -> chain.proceed(request)
        }
    }

    private fun recomputeActiveState(notify: Boolean): RoutingState {
        val active = if (!isAvailable()) {
            autoFallbackUntilMs = 0L
            false
        } else {
            when (_mode.value) {
                CloudProxyMode.OFF -> false
                CloudProxyMode.ON -> true
                CloudProxyMode.AUTO -> {
                    val until = autoFallbackUntilMs
                    if (until > clockMs()) {
                        true
                    } else {
                        if (until != 0L) autoFallbackUntilMs = 0L
                        false
                    }
                }
            }
        }
        var changed = false
        synchronized(transitionLock) {
            if (lastActive != active) {
                lastActive = active
                changed = true
            }
        }
        _routingActive.value = active
        if (changed && notify) {
            onRoutingTransition?.invoke(active)
        }
        return RoutingState(active = active, changed = changed)
    }

    private fun attachNetworkMonitor(context: Context) {
        val app = context.applicationContext ?: return
        val id = System.identityHashCode(app)
        if (networkWatcherStarted == id) return
        networkWatcherStarted = id
        val cm = runCatching { app.getSystemService(ConnectivityManager::class.java) }.getOrNull() ?: return
        activeNetworkHandle = runCatching { cm.activeNetwork?.networkHandle }.getOrNull()
        runCatching {
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val handle = network.networkHandle
                    val prev = activeNetworkHandle
                    activeNetworkHandle = handle
                    if (prev != null && prev != handle) {
                        onDefaultNetworkChanged()
                    }
                }

                override fun onLost(network: Network) {
                    if (activeNetworkHandle == network.networkHandle) {
                        activeNetworkHandle = null
                        onDefaultNetworkChanged()
                    }
                }
            })
        }
    }

    internal fun onDefaultNetworkChanged() {
        if (autoFallbackUntilMs > 0L) {
            Log.d(TAG, "Default network changed; clearing auto-fallback proxy state")
            resetAutoFallback(clearMintedOrigins = true)
        }
    }

    private fun isCloudServerHost(url: HttpUrl): Boolean {
        val base = CloudClient.normalizeServerUrl(credentialsProvider?.serverUrl)?.toHttpUrlOrNull() ?: return false
        return url.host.equals(base.host, ignoreCase = true) &&
            url.port == base.port &&
            url.scheme.equals(base.scheme, ignoreCase = true)
    }

    private fun proxyApiFetch(chain: Interceptor.Chain, request: Request): Response {
        val creds = credentialsProvider ?: return chain.proceed(request)
        val serverUrl = CloudClient.normalizeServerUrl(creds.serverUrl) ?: return chain.proceed(request)
        val initialToken = runBlocking { creds.accessToken(forceRefresh = false) }
            ?: run {
                Log.w(TAG, "Cloud proxy access token unavailable; aborting proxy fetch for ${request.url.host}")
                throw IOException("NepTune Cloud access token unavailable for proxy fetch")
            }

        val headers = collectHeaders(request, excludeStreamForwarding = false)
        val bodyText = readRequestBodyText(request)
        val payload = CloudClient.json.encodeToString(
            CloudProxyFetchRequest(
                url = request.url.toString(),
                method = request.method.uppercase(Locale.ROOT),
                profile = "none",
                headers = headers,
                body = bodyText,
                responseType = "base64",
            ),
        )

        fun executeOnce(token: String): Response {
            val proxyReq = Request.Builder()
                .url("$serverUrl/v1/proxy/fetch")
                .header("Authorization", "Bearer $token")
                .header("Accept", "application/json")
                .post(payload.toRequestBody(JSON_MEDIA))
                .tag(BypassTag::class.java, BypassTag)
                .build()
            return chain.proceed(proxyReq)
        }

        var proxyRes = executeOnce(initialToken)
        if (proxyRes.code == 401 && !chain.call().isCanceled()) {
            proxyRes.close()
            val refreshed = runBlocking { creds.accessToken(forceRefresh = true) }
                ?: throw IOException("NepTune Cloud authentication expired during proxy fetch")
            proxyRes = executeOnce(refreshed)
        }

        val proxyProtocol = proxyRes.protocol
        if (!proxyRes.isSuccessful) {
            val code = proxyRes.code
            val snippet = runCatching { proxyRes.body.string().take(240) }.getOrNull().orEmpty()
            proxyRes.close()
            throw IOException("Cloud proxy fetch HTTP $code: $snippet")
        }

        val rawJson = try {
            proxyRes.body.string()
        } finally {
            proxyRes.close()
        }
        val fetched = CloudClient.json.decodeFromString<CloudProxyFetchResponse>(rawJson)
        val decodedBytes = when {
            request.method.equals("HEAD", ignoreCase = true) -> ByteArray(0)
            fetched.encoding == "base64" -> Base64.getDecoder().decode(fetched.body)
            else -> fetched.body.toByteArray(StandardCharsets.UTF_8)
        }

        val respHeaders = Headers.Builder()
        var contentTypeHeader: String? = null
        for ((name, value) in fetched.headers) {
            if (name.lowercase(Locale.ROOT) in OMITTED_FETCH_RESPONSE_HEADERS) continue
            if (name.equals("content-type", ignoreCase = true)) {
                contentTypeHeader = value
            }
            runCatching { respHeaders.addUnsafeNonAscii(name, value) }
                .onFailure { runCatching { respHeaders.add(name, value) } }
        }
        respHeaders.set("Content-Length", decodedBytes.size.toString())

        val finalUrl = fetched.finalUrl.takeIf { it.isNotBlank() }?.toHttpUrlOrNull()
        val finalRequest = if (finalUrl != null) request.newBuilder().url(finalUrl).build() else request

        return Response.Builder()
            .request(finalRequest)
            .protocol(proxyProtocol)
            .code(fetched.status)
            .message(httpStatusReason(fetched.status))
            .headers(respHeaders.build())
            .body(decodedBytes.toResponseBody(contentTypeHeader?.toMediaTypeOrNull()))
            .build()
    }

    private fun proxyMediaStream(chain: Interceptor.Chain, request: Request): Response {
        val creds = credentialsProvider ?: return chain.proceed(request)
        val serverUrl = CloudClient.normalizeServerUrl(creds.serverUrl) ?: return chain.proceed(request)
        val targetUrl = request.url.toString()
        val ticketHeaders = collectHeaders(request, excludeStreamForwarding = true)
        val key = TicketCacheKey(targetUrl, ticketHeaders)

        var ticket = getOrMintTicket(chain, creds, serverUrl, key, forceRefreshTicket = false)
            ?: run {
                Log.w(TAG, "Failed to mint Cloud stream ticket for ${request.url.host}; aborting media stream")
                throw IOException("Failed to mint Cloud stream ticket")
            }

        val streamReq = buildStreamRequest(request, serverUrl, ticket)
        val res = chain.proceed(streamReq)
        if (res.code == 401 && res.header("Content-Type")?.contains("application/json", ignoreCase = true) == true) {
            res.close()
            if (chain.call().isCanceled()) throw IOException("Canceled")
            ticketCache.remove(key)
            val freshTicket = getOrMintTicket(chain, creds, serverUrl, key, forceRefreshTicket = true)
                ?: throw IOException("Failed to renew Cloud stream ticket")
            return chain.proceed(buildStreamRequest(request, serverUrl, freshTicket))
        }
        return res
    }

    private fun buildStreamRequest(original: Request, serverUrl: String, ticket: String): Request {
        val encoded = URLEncoder.encode(ticket, StandardCharsets.UTF_8.name())
        val builder = Request.Builder()
            .url("$serverUrl/v1/proxy/stream?st=$encoded")
            .tag(BypassTag::class.java, BypassTag)
        for (hdr in STREAM_FORWARDED_REQUEST_HEADERS) {
            val value = original.header(hdr)
            if (!value.isNullOrBlank()) {
                builder.header(hdr, value)
            }
        }
        val body = original.body
        if (original.method.equals("HEAD", ignoreCase = true)) {
            builder.head()
        } else if (body != null) {
            body.contentType()?.let { builder.header("Content-Type", it.toString()) }
            builder.method(original.method, body)
        } else {
            builder.method(original.method, null)
        }
        return builder.build()
    }

    private fun getOrMintTicket(
        chain: Interceptor.Chain,
        creds: CredentialsProvider,
        serverUrl: String,
        key: TicketCacheKey,
        forceRefreshTicket: Boolean,
    ): String? {
        val now = clockMs()
        if (!forceRefreshTicket) {
            ticketCache[key]?.takeIf {
                it.serverUrl == serverUrl && it.expiresAtMs - TICKET_REFRESH_MARGIN_MS > now
            }?.let { return it.ticket }
        }
        val lock = ticketLocks.computeIfAbsent(key) { Any() }
        synchronized(lock) {
            val currentTime = clockMs()
            if (!forceRefreshTicket) {
                ticketCache[key]?.takeIf {
                    it.serverUrl == serverUrl && it.expiresAtMs - TICKET_REFRESH_MARGIN_MS > currentTime
                }?.let { return it.ticket }
            }
            val initialToken = runBlocking { creds.accessToken(forceRefresh = forceRefreshTicket) }
                ?: run {
                    Log.w(TAG, "Cloud access token unavailable while minting stream ticket (forceRefresh=$forceRefreshTicket)")
                    return null
                }
            val payload = CloudClient.json.encodeToString(
                CloudProxyTicketRequest(
                    url = key.url,
                    profile = "yt_stream",
                    headers = key.headers,
                ),
            )

            fun requestTicket(token: String): Response {
                val req = Request.Builder()
                    .url("$serverUrl/v1/proxy/ticket")
                    .header("Authorization", "Bearer $token")
                    .header("Accept", "application/json")
                    .post(payload.toRequestBody(JSON_MEDIA))
                    .tag(BypassTag::class.java, BypassTag)
                    .build()
                return chain.proceed(req)
            }

            var res = requestTicket(initialToken)
            if (res.code == 401 && !chain.call().isCanceled()) {
                res.close()
                val refreshed = runBlocking { creds.accessToken(forceRefresh = true) }
                    ?: throw IOException("NepTune Cloud authentication expired during stream ticket mint")
                res = requestTicket(refreshed)
            }

            if (!res.isSuccessful) {
                val code = res.code
                val msg = runCatching { res.body.string().take(200) }.getOrNull().orEmpty()
                res.close()
                throw IOException("Cloud stream ticket HTTP $code: $msg")
            }

            val bodyJson = try {
                res.body.string()
            } finally {
                res.close()
            }
            val parsed = CloudClient.json.decodeFromString<CloudProxyTicketResponse>(bodyJson)
            if (ticketCache.size >= MAX_TICKETS) {
                val cutoff = clockMs() + TICKET_REFRESH_MARGIN_MS
                ticketCache.entries.removeAll { it.value.expiresAtMs <= cutoff }
                if (ticketCache.size >= MAX_TICKETS) ticketCache.clear()
            }
            ticketCache[key] = CachedTicket(parsed.ticket, parsed.expiresAt, serverUrl)
            return parsed.ticket
        }
    }

    private fun collectHeaders(request: Request, excludeStreamForwarding: Boolean): Map<String, String> {
        val grouped = LinkedHashMap<String, MutableList<String>>()
        for (i in 0 until request.headers.size) {
            val name = request.headers.name(i)
            val lower = name.lowercase(Locale.ROOT)
            if (lower in HOP_BY_HOP_REQUEST_HEADERS) continue
            if (excludeStreamForwarding && lower in STREAM_FORWARDED_LOWER) continue
            grouped.getOrPut(name) { mutableListOf() }.add(request.headers.value(i))
        }
        val bodyContentType = request.body?.contentType()?.toString()
        if (!excludeStreamForwarding && bodyContentType != null && grouped.keys.none { it.equals("content-type", true) }) {
            grouped["Content-Type"] = mutableListOf(bodyContentType)
        }
        val out = LinkedHashMap<String, String>(grouped.size)
        for ((name, values) in grouped) {
            if (out.size >= MAX_UPSTREAM_HEADERS) break
            val separator = if (name.equals("cookie", ignoreCase = true)) "; " else ", "
            out[name] = values.joinToString(separator)
        }
        return out
    }

    private fun readRequestBodyText(request: Request): String? {
        val body = request.body ?: return null
        if (body.isDuplex() || body.isOneShot()) return null
        val len = runCatching { body.contentLength() }.getOrDefault(-1L)
        if (len > MAX_FETCH_REQUEST_BODY_BYTES) {
            throw IOException("Request body exceeds Cloud proxy fetch limit ($len bytes)")
        }
        val buffer = Buffer()
        body.writeTo(buffer)
        if (buffer.size > MAX_FETCH_REQUEST_BODY_BYTES) {
            buffer.clear()
            throw IOException("Request body exceeds Cloud proxy fetch limit")
        }
        return buffer.readUtf8()
    }

    private fun httpStatusReason(code: Int): String = when (code) {
        200 -> "OK"
        204 -> "No Content"
        206 -> "Partial Content"
        304 -> "Not Modified"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        410 -> "Gone"
        416 -> "Range Not Satisfiable"
        429 -> "Too Many Requests"
        500 -> "Internal Server Error"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        504 -> "Gateway Timeout"
        else -> ""
    }
}
