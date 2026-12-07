package com.opentune.cast

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.SystemClock
import com.opentune.data.DebugLog as Log
import com.opentune.playback.dsp.PcmTap
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Capabilities parsed from an `_raop._tcp` mDNS TXT record. */
data class AirPlayDevice(
    val codecs: Set<Int> = setOf(CODEC_ALAC),
    val encryptionTypes: Set<Int> = setOf(ENCRYPTION_NONE),
    val metadataCaps: Set<Int> = setOf(META_TEXT, META_ARTWORK, META_PROGRESS),
    val passwordRequired: Boolean = false,
    val sampleRate: Int = AirPlayAudioPipeline.TARGET_RATE,
    val sampleSize: Int = 16,
    val channels: Int = AirPlayAudioPipeline.CHANNELS,
    val transport: String = "UDP",
    val model: String? = null,
    val raopVersion: String? = null,
) {
    /** True when the receiver accepts classic RAOP v1 audio without FairPlay/HomeKit pairing. */
    val supportsClassicRaop: Boolean
        get() = (encryptionTypes.isEmpty() || ENCRYPTION_NONE in encryptionTypes || ENCRYPTION_RSA in encryptionTypes) &&
            (codecs.isEmpty() || CODEC_ALAC in codecs || CODEC_PCM in codecs)

    companion object {
        const val CODEC_PCM = 0
        const val CODEC_ALAC = 1

        const val ENCRYPTION_NONE = 0
        const val ENCRYPTION_RSA = 1

        const val META_TEXT = 0
        const val META_ARTWORK = 1
        const val META_PROGRESS = 2

        /** Splits `<MAC>@<FriendlyName>` into `(stableId, displayName)`. */
        fun parseServiceName(serviceName: String): Pair<String, String> {
            val at = serviceName.indexOf('@')
            if (at <= 0 || at >= serviceName.lastIndex) {
                return "raop:$serviceName" to serviceName
            }
            val mac = serviceName.substring(0, at).trim().uppercase(Locale.US)
            val display = serviceName.substring(at + 1).trim().ifBlank { serviceName }
            return "raop:$mac" to display
        }

        /** Parses RAOP TXT attributes into [AirPlayDevice]. */
        fun parseTxt(txt: Map<String, String>): AirPlayDevice {
            fun intSet(key: String, default: Set<Int>): Set<Int> {
                val raw = txt[key]?.takeIf { it.isNotBlank() } ?: return default
                return raw.split(',').mapNotNull { it.trim().toIntOrNull() }.toSet().ifEmpty { default }
            }
            return AirPlayDevice(
                codecs = intSet("cn", setOf(CODEC_ALAC)),
                encryptionTypes = intSet("et", setOf(ENCRYPTION_NONE)),
                metadataCaps = intSet("md", setOf(META_TEXT, META_ARTWORK, META_PROGRESS)),
                passwordRequired = txt["pw"]?.equals("true", ignoreCase = true) == true,
                sampleRate = txt["sr"]?.toIntOrNull() ?: AirPlayAudioPipeline.TARGET_RATE,
                sampleSize = txt["ss"]?.toIntOrNull() ?: 16,
                channels = txt["ch"]?.toIntOrNull() ?: AirPlayAudioPipeline.CHANNELS,
                transport = txt["tp"]?.takeIf { it.isNotBlank() } ?: "UDP",
                model = txt["am"]?.takeIf { it.isNotBlank() },
                raopVersion = txt["vs"]?.takeIf { it.isNotBlank() },
            )
        }
    }
}

/** Thrown when an AirPlay receiver demands RTSP Digest authentication or rejects the supplied password. */
class AirPlayAuthException(val wrongPassword: Boolean, message: String) : Exception(message)

/** RFC 2617 MD5 Digest authentication helper for password-protected RAOP receivers (`pw=true`). */
object RtspDigestAuth {
    data class Challenge(
        val realm: String,
        val nonce: String,
        val qop: String? = null,
        val opaque: String? = null,
    )

    private val PARAM_REGEX = Regex("""([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))""")

    fun parseChallenge(header: String?): Challenge? {
        if (header.isNullOrBlank()) return null
        val trimmed = header.trim()
        if (!trimmed.startsWith("Digest", ignoreCase = true)) return null
        val params = mutableMapOf<String, String>()
        for (match in PARAM_REGEX.findAll(trimmed.substring(6))) {
            val key = match.groupValues[1].lowercase(Locale.US)
            val value = match.groupValues[2].ifEmpty { match.groupValues[3] }
            params[key] = value
        }
        val realm = params["realm"] ?: return null
        val nonce = params["nonce"] ?: return null
        return Challenge(
            realm = realm,
            nonce = nonce,
            qop = params["qop"],
            opaque = params["opaque"],
        )
    }

    fun authorizationHeader(
        challenge: Challenge,
        method: String,
        uri: String,
        password: String,
        username: String = DEFAULT_USER,
        nonceCount: Int = 1,
        cnonce: String? = null,
    ): String {
        val ha1 = md5Hex("$username:${challenge.realm}:$password")
        val ha2 = md5Hex("$method:$uri")
        val useAuthQop = challenge.qop?.split(',')?.any { it.trim().equals("auth", ignoreCase = true) } == true
        val sb = StringBuilder()
        sb.append("Digest username=\"").append(username)
            .append("\", realm=\"").append(challenge.realm)
            .append("\", nonce=\"").append(challenge.nonce)
            .append("\", uri=\"").append(uri).append("\"")
        if (useAuthQop) {
            val nc = String.format(Locale.US, "%08x", nonceCount)
            val cn = cnonce ?: randomHex(8)
            val response = md5Hex("$ha1:${challenge.nonce}:$nc:$cn:auth:$ha2")
            sb.append(", qop=auth, nc=").append(nc)
                .append(", cnonce=\"").append(cn)
                .append("\", response=\"").append(response).append("\"")
        } else {
            val response = md5Hex("$ha1:${challenge.nonce}:$ha2")
            sb.append(", response=\"").append(response).append("\"")
        }
        challenge.opaque?.let { sb.append(", opaque=\"").append(it).append("\"") }
        return sb.toString()
    }

    internal fun md5Hex(text: String): String =
        MessageDigest.getInstance("MD5").digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun randomHex(bytes: Int): String {
        val b = ByteArray(bytes)
        SecureRandom().nextBytes(b)
        return b.joinToString("") { "%02x".format(it) }
    }

    const val DEFAULT_USER = "iTunes"
}

/**
 * Pure RTSP/RTP (RAOP) AirPlay 1 audio client.
 *
 * Receives live post-DSP PCM from [com.opentune.playback.dsp.DspAudioProcessor]
 * through [audioPipeline], resamples to 44.1 kHz / 16-bit stereo, encodes as
 * lossless uncompressed ALAC (or L16 PCM fallback), and streams over RTP/UDP
 * with RTCP sync, retransmit recovery, NTP timing, DMAP metadata, cover art,
 * RTSP Digest authentication, and receiver volume control.
 */
class AirPlay(
    override val name: String,
    private val host: String,
    private val port: Int = 5000,
    private val device: AirPlayDevice = AirPlayDevice(),
    private val password: String? = null,
    private val appContext: Context? = null,
) : Receiver {

    override val pushesPcm: Boolean = true
    val audioPipeline = AirPlayAudioPipeline()
    override val pcmTap: PcmTap = audioPipeline

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val rtspMutex = Mutex()
    private val closed = AtomicBoolean(false)
    private val cseq = AtomicInteger(1)
    private val digestNc = AtomicInteger(1)

    private val random = SecureRandom()
    private val clientInstance = LongArray(1).also { it[0] = random.nextLong() }[0]
        .let { String.format(Locale.US, "%016X", it) }
    private val dacpId = clientInstance
    private val activeRemote = (random.nextInt() and 0x7FFF_FFFF).toString()
    private val sessionIdNum = (random.nextInt() and 0x7FFF_FFFF).coerceAtLeast(1).toString()
    private val ssrc = random.nextInt()

    private val _status = MutableStateFlow(
        RemoteStatus(
            state = RemoteState.IDLE,
            volume = DEFAULT_VOLUME,
            positionKnown = false,
        ),
    )
    override val status: StateFlow<RemoteStatus> = _status

    private var socket: Socket? = null
    private var input: BufferedInputStream? = null
    private var output: BufferedOutputStream? = null
    private var rtspUri: String = ""
    private var sessionHeader: String? = null
    private var digestChallenge: RtspDigestAuth.Challenge? = null
    private var transport: RaopTransport? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var artworkJob: Job? = null
    private var currentDurationMs: Long = 0L

    /** Runs the full RAOP RTSP handshake (`OPTIONS` → `ANNOUNCE` → `SETUP` → `RECORD`) and starts UDP streaming. */
    suspend fun connect() = withContext(Dispatchers.IO) {
        if (!device.supportsClassicRaop) {
            throw IllegalStateException(
                com.opentune.i18n.Tr.f("{0} requires AirPlay 2 pairing, which isn't supported yet", name),
            )
        }
        val tcp = Socket(Proxy.NO_PROXY)
        try {
            tcp.tcpNoDelay = true
            tcp.soTimeout = RTSP_READ_TIMEOUT_MS
            tcp.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
            socket = tcp
            input = BufferedInputStream(tcp.getInputStream())
            output = BufferedOutputStream(tcp.getOutputStream())

            val localIp = tcp.localAddress.hostAddress ?: "127.0.0.1"
            rtspUri = "rtsp://$localIp/$sessionIdNum"

            val codec = if (AirPlayDevice.CODEC_ALAC in device.codecs || device.codecs.isEmpty()) {
                RaopCodec.ALAC
            } else {
                RaopCodec.PCM
            }
            val crypto = if (AirPlayDevice.ENCRYPTION_NONE !in device.encryptionTypes &&
                AirPlayDevice.ENCRYPTION_RSA in device.encryptionTypes
            ) {
                RaopCrypto()
            } else {
                null
            }

            val initialSeq = random.nextInt(0x10000)
            val initialRtpTime = (random.nextInt() and 0x7FFF_FFFF).toLong()
            val raop = RaopTransport(audioPipeline, codec, crypto, initialSeq, initialRtpTime, ssrc)
            transport = raop

            // 1. OPTIONS (optional handshake probe; tolerate non-200 except 401 auth errors).
            val optionsResp = rtspRequest("OPTIONS", "*")
            if (optionsResp.code == 401) {
                throw AirPlayAuthException(password != null, "Authentication failed on $name")
            }

            // 2. ANNOUNCE with SDP describing codec & optional RSA/AES keys.
            val sdp = buildSdp(localIp, host, sessionIdNum, codec, crypto)
            val announceResp = rtspRequest(
                method = "ANNOUNCE",
                uri = rtspUri,
                contentType = "application/sdp",
                body = sdp.toByteArray(Charsets.UTF_8),
            )
            check(announceResp.code == 200) { "ANNOUNCE failed on $name (${announceResp.code})" }

            // 3. SETUP UDP transport ports.
            val setupTransport = "RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;" +
                "control_port=${raop.localControlPort};timing_port=${raop.localTimingPort}"
            val setupResp = rtspRequest(
                method = "SETUP",
                uri = rtspUri,
                extraHeaders = mapOf("Transport" to setupTransport),
            )
            check(setupResp.code == 200) { "SETUP failed on $name (${setupResp.code})" }
            sessionHeader = setupResp.header("Session")?.substringBefore(';')?.trim()
            val transportParams = parseTransportHeader(setupResp.header("Transport").orEmpty())
            val serverPort = transportParams["server_port"]?.toIntOrNull()
                ?: error("Missing server_port from $name")
            val remoteControlPort = transportParams["control_port"]?.toIntOrNull() ?: 0

            // 4. RECORD to start the receiver's audio pipeline.
            val recordResp = rtspRequest(
                method = "RECORD",
                uri = rtspUri,
                extraHeaders = mapOf(
                    "Range" to "npt=0-",
                    "RTP-Info" to "seq=$initialSeq;rtptime=$initialRtpTime",
                ),
            )
            check(recordResp.code == 200) { "RECORD failed on $name (${recordResp.code})" }
            val latencyFrames = recordResp.header("Audio-Latency")?.trim()?.toIntOrNull()
                ?: DEFAULT_AUDIO_LATENCY_FRAMES

            // 5. Initial volume level.
            runCatching {
                rtspRequest(
                    method = "SET_PARAMETER",
                    uri = rtspUri,
                    contentType = "text/parameters",
                    body = RaopMetadata.formatVolume(DEFAULT_VOLUME).toByteArray(Charsets.UTF_8),
                )
            }

            acquireWifiLock()
            raop.start(
                address = tcp.inetAddress,
                serverPort = serverPort,
                remoteControlPort = remoteControlPort,
                audioLatencyFrames = latencyFrames,
                startPlaying = false,
            )

            _status.value = RemoteStatus(
                state = RemoteState.PAUSED,
                at = SystemClock.elapsedRealtime(),
                volume = DEFAULT_VOLUME,
                positionKnown = false,
            )
            startKeepAlive()
        } catch (e: Exception) {
            close()
            throw e
        }
    }

    override suspend fun load(media: CastMedia, positionMs: Long, play: Boolean) {
        if (closed.get()) return
        currentDurationMs = media.durationMs
        transport?.setPlaying(play)
        _status.value = _status.value.copy(
            state = if (play) RemoteState.PLAYING else RemoteState.PAUSED,
            positionMs = positionMs,
            at = SystemClock.elapsedRealtime(),
            mediaId = media.id,
            positionKnown = false,
        )

        withContext(Dispatchers.IO) {
            val rtpNow = transport?.currentRtpTime() ?: 0L
            if (AirPlayDevice.META_TEXT in device.metadataCaps || device.metadataCaps.isEmpty()) {
                runCatching {
                    val dmap = RaopMetadata.encodeDmap(media)
                    rtspRequest(
                        method = "SET_PARAMETER",
                        uri = rtspUri,
                        extraHeaders = mapOf("RTP-Info" to "rtptime=$rtpNow"),
                        contentType = "application/x-dmap-tagged",
                        body = dmap,
                    )
                }.onFailure { Log.w(TAG, "DMAP metadata update failed on $name", it) }
            }

            if (AirPlayDevice.META_PROGRESS in device.metadataCaps || device.metadataCaps.isEmpty()) {
                sendProgress(positionMs, media.durationMs)
            }
        }

        if (AirPlayDevice.META_ARTWORK in device.metadataCaps || device.metadataCaps.isEmpty()) {
            artworkJob?.cancel()
            artworkJob = scope.launch {
                val art = RaopMetadata.loadArtwork(appContext, media) ?: return@launch
                if (closed.get()) return@launch
                val rtpNow = transport?.currentRtpTime() ?: 0L
                runCatching {
                    rtspRequest(
                        method = "SET_PARAMETER",
                        uri = rtspUri,
                        extraHeaders = mapOf("RTP-Info" to "rtptime=$rtpNow"),
                        contentType = art.first,
                        body = art.second,
                    )
                }.onFailure { Log.w(TAG, "Artwork update failed on $name", it) }
            }
        }
    }

    override suspend fun play() {
        if (closed.get()) return
        transport?.setPlaying(true)
        _status.value = _status.value.copy(
            state = RemoteState.PLAYING,
            at = SystemClock.elapsedRealtime(),
        )
    }

    override suspend fun pause() {
        if (closed.get()) return
        transport?.setPlaying(false)
        val flushed = transport?.flush()
        _status.value = _status.value.copy(
            state = RemoteState.PAUSED,
            at = SystemClock.elapsedRealtime(),
        )
        if (flushed != null) {
            withContext(Dispatchers.IO) {
                runCatching {
                    rtspRequest(
                        method = "FLUSH",
                        uri = rtspUri,
                        extraHeaders = mapOf("RTP-Info" to "seq=${flushed.first};rtptime=${flushed.second}"),
                    )
                }.onFailure { handleConnectionError(it) }
            }
        }
    }

    override suspend fun seek(positionMs: Long) {
        if (closed.get()) return
        val flushed = transport?.flush()
        _status.value = _status.value.copy(
            positionMs = positionMs,
            at = SystemClock.elapsedRealtime(),
        )
        withContext(Dispatchers.IO) {
            if (flushed != null) {
                runCatching {
                    rtspRequest(
                        method = "FLUSH",
                        uri = rtspUri,
                        extraHeaders = mapOf("RTP-Info" to "seq=${flushed.first};rtptime=${flushed.second}"),
                    )
                }.onFailure { handleConnectionError(it) }
            }
            if (AirPlayDevice.META_PROGRESS in device.metadataCaps || device.metadataCaps.isEmpty()) {
                sendProgress(positionMs, currentDurationMs)
            }
        }
    }

    override suspend fun setVolume(level: Float) {
        if (closed.get() || !level.isFinite()) return
        val clamped = level.coerceIn(0f, 1f)
        withContext(Dispatchers.IO) {
            val resp = rtspRequest(
                method = "SET_PARAMETER",
                uri = rtspUri,
                contentType = "text/parameters",
                body = RaopMetadata.formatVolume(clamped).toByteArray(Charsets.UTF_8),
            )
            if (resp.code in 200..299) {
                _status.value = _status.value.copy(volume = clamped, at = SystemClock.elapsedRealtime())
            }
        }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        artworkJob?.cancel()
        val raop = transport
        transport = null
        raop?.close()
        audioPipeline.flush()
        releaseWifiLock()
        val s = socket
        socket = null
        scope.launch {
            if (s != null && !s.isClosed && rtspUri.isNotEmpty()) {
                runCatching {
                    kotlinx.coroutines.withTimeoutOrNull(1_500) { rtspRequest("TEARDOWN", rtspUri) }
                }
            }
            runCatching { s?.close() }
            scope.cancel()
        }
    }

    private suspend fun sendProgress(positionMs: Long, durationMs: Long) {
        if (durationMs <= 0L) return
        val rtpNow = transport?.currentRtpTime() ?: return
        val posSamples = (positionMs.coerceAtLeast(0L) * AirPlayAudioPipeline.TARGET_RATE) / 1000L
        val durSamples = (durationMs.coerceAtLeast(0L) * AirPlayAudioPipeline.TARGET_RATE) / 1000L
        val startRtp = rtpNow - posSamples
        val endRtp = startRtp + durSamples
        runCatching {
            rtspRequest(
                method = "SET_PARAMETER",
                uri = rtspUri,
                contentType = "text/parameters",
                body = RaopMetadata.formatProgress(startRtp, rtpNow, endRtp).toByteArray(Charsets.UTF_8),
            )
        }
    }

    private fun startKeepAlive() {
        scope.launch {
            while (isActive && !closed.get()) {
                delay(KEEP_ALIVE_MS)
                if (closed.get()) break
                runCatching { rtspRequest("OPTIONS", "*") }.onFailure { handleConnectionError(it) }
            }
        }
    }

    private fun handleConnectionError(error: Throwable) {
        if (closed.get()) return
        Log.w(TAG, "Connection lost to $name", error)
        _status.value = _status.value.copy(state = RemoteState.GONE, at = SystemClock.elapsedRealtime())
    }

    private fun acquireWifiLock() {
        val ctx = appContext ?: return
        val wm = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        } else {
            @Suppress("DEPRECATION")
            WifiManager.WIFI_MODE_FULL_HIGH_PERF
        }
        wifiLock = runCatching {
            wm.createWifiLock(mode, "opentune-airplay").apply {
                setReferenceCounted(false)
                acquire()
            }
        }.getOrNull()
    }

    private fun releaseWifiLock() {
        runCatching { wifiLock?.takeIf { it.isHeld }?.release() }
        wifiLock = null
    }

    private suspend fun rtspRequest(
        method: String,
        uri: String,
        extraHeaders: Map<String, String> = emptyMap(),
        contentType: String? = null,
        body: ByteArray? = null,
    ): RtspResponse = rtspMutex.withLock {
        val first = sendOnce(method, uri, extraHeaders, contentType, body)
        if (first.code != 401) return@withLock first

        val challenge = RtspDigestAuth.parseChallenge(first.header("WWW-Authenticate"))
            ?: throw AirPlayAuthException(password != null, "$name rejected authentication")
        val pwd = password
            ?: throw AirPlayAuthException(wrongPassword = false, com.opentune.i18n.Tr.f("{0} requires a password", name))
        digestChallenge = challenge
        val retry = sendOnce(method, uri, extraHeaders, contentType, body, explicitPassword = pwd)
        if (retry.code == 401) {
            throw AirPlayAuthException(wrongPassword = true, com.opentune.i18n.Tr.f("Wrong password for {0}", name))
        }
        retry
    }

    private fun sendOnce(
        method: String,
        uri: String,
        extraHeaders: Map<String, String>,
        contentType: String?,
        body: ByteArray?,
        explicitPassword: String? = password,
    ): RtspResponse {
        val out = output ?: throw IllegalStateException("RTSP socket not connected")
        val inp = input ?: throw IllegalStateException("RTSP socket not connected")
        val seqNum = cseq.getAndIncrement()

        val sb = StringBuilder()
        sb.append(method).append(' ').append(uri).append(" RTSP/1.0\r\n")
        sb.append("CSeq: ").append(seqNum).append("\r\n")
        sb.append("User-Agent: OpenTune/1.0\r\n")
        sb.append("Client-Instance: ").append(clientInstance).append("\r\n")
        sb.append("DACP-ID: ").append(dacpId).append("\r\n")
        sb.append("Active-Remote: ").append(activeRemote).append("\r\n")
        sessionHeader?.let { sb.append("Session: ").append(it).append("\r\n") }
        val challenge = digestChallenge
        if (challenge != null && explicitPassword != null) {
            val auth = RtspDigestAuth.authorizationHeader(
                challenge = challenge,
                method = method,
                uri = uri,
                password = explicitPassword,
                nonceCount = digestNc.getAndIncrement(),
            )
            sb.append("Authorization: ").append(auth).append("\r\n")
        }
        for ((k, v) in extraHeaders) {
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        if (contentType != null) {
            sb.append("Content-Type: ").append(contentType).append("\r\n")
        }
        if (body != null && body.isNotEmpty()) {
            sb.append("Content-Length: ").append(body.size).append("\r\n")
        }
        sb.append("\r\n")

        out.write(sb.toString().toByteArray(Charsets.UTF_8))
        if (body != null && body.isNotEmpty()) {
            out.write(body)
        }
        out.flush()
        return readResponse(inp)
    }

    private fun readResponse(inp: BufferedInputStream): RtspResponse {
        val statusLine = readLine(inp) ?: throw java.io.EOFException("RTSP connection closed")
        val parts = statusLine.split(' ', limit = 3)
        val code = parts.getOrNull(1)?.toIntOrNull()
            ?: throw IllegalStateException("Malformed RTSP status line: $statusLine")
        val headers = LinkedHashMap<String, String>()
        while (true) {
            val line = readLine(inp) ?: break
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                val key = line.substring(0, colon).trim().lowercase(Locale.US)
                val value = line.substring(colon + 1).trim()
                headers[key] = value
            }
        }
        val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
        val body = if (contentLength > 0) {
            val buf = ByteArray(contentLength)
            var off = 0
            while (off < contentLength) {
                val n = inp.read(buf, off, contentLength - off)
                if (n < 0) break
                off += n
            }
            buf
        } else {
            ByteArray(0)
        }
        return RtspResponse(code, headers, body)
    }

    private fun readLine(inp: BufferedInputStream): String? {
        val baos = ByteArrayOutputStream(128)
        var sawAny = false
        while (true) {
            val b = inp.read()
            if (b < 0) return if (sawAny) baos.toString("UTF-8") else null
            sawAny = true
            if (b == '\n'.code) break
            if (b != '\r'.code) baos.write(b)
        }
        return baos.toString("UTF-8")
    }

    private data class RtspResponse(
        val code: Int,
        val headers: Map<String, String>,
        val body: ByteArray,
    ) {
        fun header(name: String): String? = headers[name.lowercase(Locale.US)]
    }

    companion object {
        private const val TAG = "AirPlay"
        private const val CONNECT_TIMEOUT_MS = 5_000
        private const val RTSP_READ_TIMEOUT_MS = 6_000
        private const val KEEP_ALIVE_MS = 25_000L
        private const val DEFAULT_AUDIO_LATENCY_FRAMES = 88_200
        const val DEFAULT_VOLUME = 0.75f

        internal fun buildSdp(
            localIp: String,
            remoteHost: String,
            sessionId: String,
            codec: RaopCodec,
            crypto: RaopCrypto?,
        ): String = buildString {
            append("v=0\r\n")
            append("o=iTunes ").append(sessionId).append(" 0 IN IP4 ").append(localIp).append("\r\n")
            append("s=iTunes\r\n")
            append("c=IN IP4 ").append(remoteHost).append("\r\n")
            append("t=0 0\r\n")
            append("m=audio 0 RTP/AVP 96\r\n")
            when (codec) {
                RaopCodec.ALAC -> {
                    append("a=rtpmap:96 AppleLossless\r\n")
                    append("a=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\n")
                }
                RaopCodec.PCM -> {
                    append("a=rtpmap:96 L16/44100/2\r\n")
                }
            }
            if (crypto != null) {
                append("a=rsaaeskey:").append(crypto.rsaAesKeyBase64()).append("\r\n")
                append("a=aesiv:").append(crypto.aesIvBase64()).append("\r\n")
            }
        }

        internal fun parseTransportHeader(header: String): Map<String, String> =
            header.split(';').mapNotNull { part ->
                val eq = part.indexOf('=')
                if (eq <= 0) null
                else part.substring(0, eq).trim().lowercase(Locale.US) to part.substring(eq + 1).trim()
            }.toMap()
    }
}
