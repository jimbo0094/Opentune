package com.opentune.data.cloud

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class CloudProxyTest {

    private var fakeClockMs = 1_000_000L
    private var server: LocalHttpServer? = null

    @Before
    fun setUp() {
        fakeClockMs = 1_000_000L
        CloudProxy.clockMs = { fakeClockMs }
        CloudProxy.onRoutingTransition = null
        CloudProxy.credentialsProvider = null
        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        CloudProxy.resetAutoFallback(clearMintedOrigins = true)
    }

    @After
    fun tearDown() {
        server?.close()
        server = null
        CloudProxy.clockMs = { System.currentTimeMillis() }
        CloudProxy.onRoutingTransition = null
        CloudProxy.credentialsProvider = null
        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        CloudProxy.resetAutoFallback(clearMintedOrigins = true)
    }

    @Test
    fun hostClassificationCoversYoutubeApisAndMediaWithoutThumbnails() {
        assertTrue(CloudProxy.isYouTubeApiHost("music.youtube.com"))
        assertTrue(CloudProxy.isYouTubeApiHost("www.youtube.com"))
        assertTrue(CloudProxy.isYouTubeApiHost("youtubei.googleapis.com"))
        assertTrue(CloudProxy.isYouTubeApiHost("jnn-pa.googleapis.com"))
        assertFalse(CloudProxy.isYouTubeApiHost("i.ytimg.com"))
        assertFalse(CloudProxy.isYouTubeApiHost("lh3.googleusercontent.com"))
        assertFalse(CloudProxy.isYouTubeApiHost("cloud.example.com"))

        assertTrue(CloudProxy.isGoogleVideoHost("rr1---sn-4g5ednsd.googlevideo.com"))
        assertTrue(CloudProxy.isGoogleVideoHost("googlevideo.com"))
        assertFalse(CloudProxy.isGoogleVideoHost("music.youtube.com"))
    }

    @Test
    fun modeTransitionsRespectAuthAutoCooldownAndNetworkChange() {
        var auth = false
        CloudProxy.credentialsProvider = object : CloudProxy.CredentialsProvider {
            override val isAuthenticated: Boolean get() = auth
            override val serverUrl: String get() = "https://cloud.example.com"
            override suspend fun accessToken(forceRefresh: Boolean): String = "jwt-1"
        }
        val transitions = mutableListOf<Boolean>()
        CloudProxy.onRoutingTransition = { transitions += it }

        // Signed out: never active even when ON
        CloudProxy.onModeChanged(CloudProxyMode.ON)
        assertFalse(CloudProxy.shouldProxyRequests())
        assertFalse(CloudProxy.activateAutoFallback("unauth"))

        // Sign in while ON -> becomes active
        auth = true
        CloudProxy.onAuthChanged(true)
        assertTrue(CloudProxy.shouldProxyRequests())
        assertEquals(listOf(true), transitions)

        // Switch to OFF -> deactivated
        CloudProxy.onModeChanged(CloudProxyMode.OFF)
        assertFalse(CloudProxy.shouldProxyRequests())
        assertFalse(CloudProxy.activateAutoFallback("off"))
        assertEquals(listOf(true, false), transitions)

        // Switch to AUTO -> direct initially, activates on bot block, expires after TTL
        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        assertFalse(CloudProxy.shouldProxyRequests())
        assertTrue(CloudProxy.canActivateAutoFallback())

        assertTrue(CloudProxy.activateAutoFallback("bot check"))
        assertTrue(CloudProxy.shouldProxyRequests())
        assertFalse(CloudProxy.canActivateAutoFallback())
        assertEquals(listOf(true, false, true), transitions)

        // Network switch resets AUTO fallback immediately
        CloudProxy.onDefaultNetworkChanged()
        assertFalse(CloudProxy.shouldProxyRequests())
        assertEquals(listOf(true, false, true, false), transitions)

        // Re-activate AUTO and test TTL expiry via fake clock
        assertTrue(CloudProxy.activateAutoFallback("bot check 2"))
        assertTrue(CloudProxy.shouldProxyRequests())
        fakeClockMs += CloudProxy.AUTO_FALLBACK_TTL_MS + 1L
        assertFalse(CloudProxy.shouldProxyRequests())
        assertEquals(listOf(true, false, true, false, true, false), transitions)
    }

    @Test
    fun streamOriginPinningSurvivesAutoCooldownUntilExplicitlyCleared() {
        CloudProxy.credentialsProvider = object : CloudProxy.CredentialsProvider {
            override val isAuthenticated: Boolean get() = true
            override val serverUrl: String get() = "https://cloud.example.com"
            override suspend fun accessToken(forceRefresh: Boolean): String = "jwt-1"
        }

        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        val directUrl = "https://rr1---sn-a.googlevideo.com/videoplayback?id=direct"
        assertFalse(CloudProxy.shouldProxyStream(directUrl))

        assertTrue(CloudProxy.activateAutoFallback("bot"))
        val proxiedUrl = "https://rr1---sn-a.googlevideo.com/videoplayback?id=proxied"
        assertTrue(CloudProxy.shouldProxyStream(proxiedUrl))

        // Old direct URL stays direct; proxied URL stays proxied even after TTL expires
        fakeClockMs += CloudProxy.AUTO_FALLBACK_TTL_MS + 10L
        assertFalse(CloudProxy.shouldProxyStream(directUrl))
        assertTrue(CloudProxy.shouldProxyStream(proxiedUrl))

        // Newly minted URL after expiry tries direct again
        val newDirectUrl = "https://rr1---sn-a.googlevideo.com/videoplayback?id=new"
        assertFalse(CloudProxy.shouldProxyStream(newDirectUrl))

        // Explicit OFF immediately disables proxying even for previously pinned URLs
        CloudProxy.onModeChanged(CloudProxyMode.OFF)
        assertFalse(CloudProxy.shouldProxyStream(proxiedUrl))
    }

    @Test
    fun interceptorProxiesApiFetchWithTokenRefreshAndRestoresResponse() {
        val fetchCalls = AtomicInteger(0)
        var lastSeenTargetUrl = ""
        var lastSeenProfile = ""
        var lastSeenUa = ""

        val localServer = LocalHttpServer { req ->
            if (req.path == "/v1/proxy/fetch") {
                val count = fetchCalls.incrementAndGet()
                val authHeader = req.headers["authorization"]
                val bodyText = req.body.toString(StandardCharsets.UTF_8)

                if (count == 1 && authHeader == "Bearer stale-token") {
                    return@LocalHttpServer HttpResp(
                        status = 401,
                        headers = mapOf("Content-Type" to "application/json"),
                        body = """{"error":{"code":"UNAUTHORIZED"}}""".toByteArray(StandardCharsets.UTF_8),
                    )
                }

                val reqJson = CloudClient.json.parseToJsonElement(bodyText).jsonObject
                lastSeenTargetUrl = reqJson["url"]!!.jsonPrimitive.content
                lastSeenProfile = reqJson["profile"]!!.jsonPrimitive.content
                lastSeenUa = reqJson["headers"]!!.jsonObject["User-Agent"]!!.jsonPrimitive.content

                val upstreamJson =
                    """{"playabilityStatus":{"status":"OK"},"echo":${reqJson["body"]!!.jsonPrimitive.content}}"""
                val b64 = Base64.getEncoder().encodeToString(upstreamJson.toByteArray(StandardCharsets.UTF_8))
                val wrapper = CloudClient.json.encodeToString(
                    CloudProxyFetchResponse.serializer(),
                    CloudProxyFetchResponse(
                        status = 200,
                        finalUrl = lastSeenTargetUrl,
                        headers = mapOf("content-type" to "application/json; charset=UTF-8", "x-test" to "ok"),
                        body = b64,
                        encoding = "base64",
                    ),
                ).toByteArray(StandardCharsets.UTF_8)
                HttpResp(200, mapOf("Content-Type" to "application/json"), wrapper)
            } else {
                HttpResp(404, emptyMap(), ByteArray(0))
            }
        }
        server = localServer
        val baseUrl = localServer.baseUrl

        var token = "stale-token"
        CloudProxy.credentialsProvider = object : CloudProxy.CredentialsProvider {
            override val isAuthenticated: Boolean get() = true
            override val serverUrl: String get() = baseUrl
            override suspend fun accessToken(forceRefresh: Boolean): String {
                if (forceRefresh) token = "fresh-token"
                return token
            }
        }
        CloudProxy.onModeChanged(CloudProxyMode.ON)

        val client = OkHttpClient.Builder().addInterceptor(CloudProxy.interceptor).build()
        val request = Request.Builder()
            .url("https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false")
            .header("User-Agent", "Android-Test-Client")
            .post("""{"videoId":"dQw4w9WgXcQ"}""".toRequestBody("application/json".toMediaType()))
            .build()

        client.newCall(request).execute().use { res ->
            assertEquals(200, res.code)
            assertEquals("ok", res.header("x-test"))
            val body = res.body.string()
            assertTrue(body.contains(""""status":"OK""""))
            assertTrue(body.contains(""""videoId":"dQw4w9WgXcQ""""))
        }

        assertEquals(2, fetchCalls.get())
        assertEquals("https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false", lastSeenTargetUrl)
        assertEquals("none", lastSeenProfile)
        assertEquals("Android-Test-Client", lastSeenUa)
    }

    @Test
    fun interceptorMintsCachesTicketsAndForwardsRangeChunks() {
        val ticketCalls = AtomicInteger(0)
        val streamCalls = AtomicInteger(0)
        val mediaBytes = ByteArray(16) { (it + 10).toByte() }
        var failNextStreamWith401 = false

        val localServer = LocalHttpServer { req ->
            when (req.path) {
                "/v1/proxy/ticket" -> {
                    val callNum = ticketCalls.incrementAndGet()
                    val reqJson = CloudClient.json.parseToJsonElement(
                        req.body.toString(StandardCharsets.UTF_8),
                    ).jsonObject
                    assertEquals("yt_stream", reqJson["profile"]!!.jsonPrimitive.content)
                    // Range must NOT be baked into ticket headers so chunks share one ticket
                    val hdrs = reqJson["headers"]!!.jsonObject
                    assertFalse(hdrs.containsKey("Range"))

                    val resp = CloudClient.json.encodeToString(
                        CloudProxyTicketResponse.serializer(),
                        CloudProxyTicketResponse(
                            ticket = "ticket-$callNum",
                            streamUrl = "",
                            expiresAt = fakeClockMs + 3_600_000L,
                        ),
                    ).toByteArray(StandardCharsets.UTF_8)
                    HttpResp(200, mapOf("Content-Type" to "application/json"), resp)
                }

                "/v1/proxy/stream" -> {
                    streamCalls.incrementAndGet()
                    if (failNextStreamWith401) {
                        failNextStreamWith401 = false
                        val err = """{"error":{"code":"TICKET_EXPIRED"}}""".toByteArray(StandardCharsets.UTF_8)
                        return@LocalHttpServer HttpResp(401, mapOf("Content-Type" to "application/json"), err)
                    }
                    val range = req.headers["range"]
                    if (range != null && range.startsWith("bytes=")) {
                        val (s, e) = range.removePrefix("bytes=").split("-").map { it.toInt() }
                        val slice = mediaBytes.copyOfRange(s, e + 1)
                        HttpResp(
                            status = 206,
                            headers = mapOf(
                                "Content-Type" to "audio/mp4",
                                "Content-Range" to "bytes $s-$e/${mediaBytes.size}",
                            ),
                            body = slice,
                        )
                    } else {
                        HttpResp(200, mapOf("Content-Type" to "audio/mp4"), mediaBytes)
                    }
                }

                else -> HttpResp(404, emptyMap(), ByteArray(0))
            }
        }
        server = localServer
        val baseUrl = localServer.baseUrl

        CloudProxy.credentialsProvider = object : CloudProxy.CredentialsProvider {
            override val isAuthenticated: Boolean get() = true
            override val serverUrl: String get() = baseUrl
            override suspend fun accessToken(forceRefresh: Boolean): String = "jwt-ok"
        }
        CloudProxy.onModeChanged(CloudProxyMode.ON)

        val client = OkHttpClient.Builder().addInterceptor(CloudProxy.interceptor).build()
        val mediaUrl = "https://rr1---sn-abc.googlevideo.com/videoplayback?c=ANDROID_MUSIC&itag=140"

        // First two range chunks reuse the single minted ticket
        client.newCall(
            Request.Builder().url(mediaUrl).header("User-Agent", "Music/1").header("Range", "bytes=0-3").build(),
        ).execute().use { res ->
            assertEquals(206, res.code)
            assertArrayEquals(byteArrayOf(10, 11, 12, 13), res.body.bytes())
        }
        client.newCall(
            Request.Builder().url(mediaUrl).header("User-Agent", "Music/1").header("Range", "bytes=4-7").build(),
        ).execute().use { res ->
            assertEquals(206, res.code)
            assertArrayEquals(byteArrayOf(14, 15, 16, 17), res.body.bytes())
        }
        assertEquals(1, ticketCalls.get())
        assertEquals(2, streamCalls.get())

        // If cloud-server rejects a cached ticket with JSON 401, CloudProxy re-mints and retries cleanly
        failNextStreamWith401 = true
        client.newCall(
            Request.Builder().url(mediaUrl).header("User-Agent", "Music/1").header("Range", "bytes=8-11").build(),
        ).execute().use { res ->
            assertEquals(206, res.code)
            assertArrayEquals(byteArrayOf(18, 19, 20, 21), res.body.bytes())
        }
        assertEquals(2, ticketCalls.get())
        assertEquals(4, streamCalls.get())
    }

    @Test
    fun youtubeSignatureTimestampAndDecipherRespectOffModeAndCache() = runBlocking {
        val metaCalls = AtomicInteger(0)
        val decipherCalls = AtomicInteger(0)
        var authed = true
        var lastDecipherPoToken: String? = null

        CloudProxy.credentialsProvider = object : CloudProxy.CredentialsProvider {
            override val isAuthenticated: Boolean get() = authed
            override val serverUrl: String get() = "https://cloud.example.com"
            override suspend fun accessToken(forceRefresh: Boolean): String = "jwt-1"
            override suspend fun fetchYoutubeMeta(refresh: Boolean): CloudYoutubePlayerMetaResponse {
                metaCalls.incrementAndGet()
                return CloudYoutubePlayerMetaResponse(playerId = "32ecd6ef", signatureTimestamp = 20802)
            }
            override suspend fun decipherYoutube(request: CloudYoutubeDecipherRequest): CloudYoutubeDecipherResponse {
                decipherCalls.incrementAndGet()
                lastDecipherPoToken = request.poToken
                return CloudYoutubeDecipherResponse(
                    playerId = "32ecd6ef",
                    signatureTimestamp = 20805,
                    urls = listOf("https://rr1---sn.googlevideo.com/videoplayback?sig=solved&pot=${request.poToken}"),
                )
            }
        }

        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        assertTrue(CloudProxy.canAssistYoutubeDecipher())

        // First signatureTimestamp hits Cloud meta; second within TTL uses cache
        assertEquals(20802, CloudProxy.youtubeSignatureTimestamp())
        assertEquals(20802, CloudProxy.youtubeSignatureTimestamp())
        assertEquals(1, metaCalls.get())

        // Deciphering updates cached signatureTimestamp and forwards poToken
        val solved = CloudProxy.decipherYoutubeUrl(
            url = null,
            signatureCipher = "s=ENC&sp=sig&url=https%3A%2F%2Frr1---sn.googlevideo.com%2Fvideoplayback",
            poToken = "pot-123",
        )
        assertEquals("https://rr1---sn.googlevideo.com/videoplayback?sig=solved&pot=pot-123", solved)
        assertEquals(1, decipherCalls.get())
        assertEquals("pot-123", lastDecipherPoToken)
        assertEquals(20805, CloudProxy.youtubeSignatureTimestamp())
        assertEquals(1, metaCalls.get())

        // Mode OFF disables Cloud YouTube decipher/meta calls completely
        CloudProxy.onModeChanged(CloudProxyMode.OFF)
        assertFalse(CloudProxy.canAssistYoutubeDecipher())
        assertNull(CloudProxy.youtubeSignatureTimestamp())
        assertNull(CloudProxy.decipherYoutubeUrl("https://rr1---sn.googlevideo.com/videoplayback?n=abc", null, "pot-123"))
        assertEquals(1, metaCalls.get())
        assertEquals(1, decipherCalls.get())

        // Switching back to AUTO cleared the cached signatureTimestamp, so meta is re-fetched once
        CloudProxy.onModeChanged(CloudProxyMode.AUTO)
        assertEquals(20802, CloudProxy.youtubeSignatureTimestamp())
        assertEquals(2, metaCalls.get())

        // Signing out disables decipher assistance and clears cached meta
        authed = false
        CloudProxy.onAuthChanged(false)
        assertFalse(CloudProxy.canAssistYoutubeDecipher())
        assertNull(CloudProxy.youtubeSignatureTimestamp())
        assertEquals(2, metaCalls.get())
    }

    private data class HttpReq(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private class HttpResp(
        val status: Int,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    /** Lightweight HTTP/1.1 ServerSocket test server available on all Android/JVM unit test toolchains. */
    private class LocalHttpServer(private val handler: (HttpReq) -> HttpResp) : AutoCloseable {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val closed = AtomicBoolean(false)
        val baseUrl: String = "http://127.0.0.1:${socket.localPort}"

        private val worker = thread(isDaemon = true, name = "test-http-server") {
            while (!closed.get()) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                handleClient(client)
            }
        }

        private fun handleClient(client: Socket) {
            client.use { s ->
                val input = BufferedInputStream(s.getInputStream())
                val requestLine = readLine(input) ?: return
                val parts = requestLine.split(" ")
                val method = parts.getOrElse(0) { "GET" }
                val rawTarget = parts.getOrElse(1) { "/" }
                val path = rawTarget.substringBefore('?')

                val headers = LinkedHashMap<String, String>()
                while (true) {
                    val line = readLine(input) ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0) {
                        val name = line.substring(0, idx).trim().lowercase(Locale.ROOT)
                        val value = line.substring(idx + 1).trim()
                        headers[name] = value
                    }
                }
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val body = ByteArray(contentLength)
                var read = 0
                while (read < contentLength) {
                    val n = input.read(body, read, contentLength - read)
                    if (n <= 0) break
                    read += n
                }

                val resp = handler(HttpReq(method, path, headers, body))
                val out = s.getOutputStream()
                val headerText = buildString {
                    append("HTTP/1.1 ").append(resp.status).append(" OK\r\n")
                    append("Content-Length: ").append(resp.body.size).append("\r\n")
                    append("Connection: close\r\n")
                    resp.headers.forEach { (k, v) ->
                        append(k).append(": ").append(v).append("\r\n")
                    }
                    append("\r\n")
                }
                out.write(headerText.toByteArray(StandardCharsets.US_ASCII))
                out.write(resp.body)
                out.flush()
            }
        }

        private fun readLine(input: BufferedInputStream): String? {
            val buf = ByteArrayOutputStream()
            while (true) {
                val b = input.read()
                if (b == -1) return if (buf.size() == 0) null else buf.toString("ISO-8859-1")
                if (b == '\n'.code) {
                    val bytes = buf.toByteArray()
                    val len = if (bytes.isNotEmpty() && bytes.last() == '\r'.code.toByte()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, len, StandardCharsets.ISO_8859_1)
                }
                buf.write(b)
            }
        }

        override fun close() {
            if (closed.compareAndSet(false, true)) {
                runCatching { socket.close() }
                runCatching { worker.join(500) }
            }
        }
    }
}
