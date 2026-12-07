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
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NoRouteToHostException
import java.net.Proxy
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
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

/** Capabilities parsed from `_raop._tcp` and/or `_airplay._tcp` mDNS TXT records. */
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
    val features: Long = 0L,
    val statusFlags: Long = 0L,
    val manufacturer: String? = null,
    val publicKey: String? = null,
    val protocolVersion: Int = 1,
    val hasRaopRecord: Boolean = true,
    val raopPort: Int? = null,
    val airplayPort: Int? = null,
    val macAddress: String? = null,
) {
    /** True when the receiver accepts classic RAOP v1 audio without FairPlay/HomeKit pairing. */
    val supportsClassicRaop: Boolean
        get() = (encryptionTypes.isEmpty() || ENCRYPTION_NONE in encryptionTypes || ENCRYPTION_RSA in encryptionTypes) &&
            (codecs.isEmpty() || CODEC_ALAC in codecs || CODEC_PCM in codecs)

    /** True when mDNS `ft` / `features` advertises AirPlay 2 HAP pairing capability. */
    val advertisesAirPlay2Pairing: Boolean
        get() = (features and AIRPLAY2_PAIRING_FEATURE_MASK) != 0L || protocolVersion >= 2

    /** True when `et` lacks classic unencrypted (0) and RSA (1) RAOP encryption types. */
    val lacksClassicEncryption: Boolean
        get() = encryptionTypes.isNotEmpty() &&
            ENCRYPTION_NONE !in encryptionTypes &&
            ENCRYPTION_RSA !in encryptionTypes

    /** True when the receiver should run HAP transient pairing before ANNOUNCE/SETUP. */
    val requiresTransientPairing: Boolean
        get() = advertisesAirPlay2Pairing || lacksClassicEncryption

    /** True when model or manufacturer identifies a Denon / Marantz HEOS AVR. */
    val isDenonOrMarantz: Boolean
        get() = matchesDenonOrMarantz(model, manufacturer)

    companion object {
        const val CODEC_PCM = 0
        const val CODEC_ALAC = 1

        const val ENCRYPTION_NONE = 0
        const val ENCRYPTION_RSA = 1
        const val ENCRYPTION_FAIRPLAY = 3
        const val ENCRYPTION_MFI_SAP = 4
        const val ENCRYPTION_FAIRPLAY_SAPV25 = 5

        const val META_TEXT = 0
        const val META_ARTWORK = 1
        const val META_PROGRESS = 2

        // AirPlay 2 / HAP capability bits in 64-bit `ft` / `features` bitmask.
        const val FEATURE_CORE_UTILS_PAIRING = 1L shl 38
        const val FEATURE_BUFFERED_AUDIO = 1L shl 40
        const val FEATURE_PTP = 1L shl 41
        const val FEATURE_HK_PAIRING = 1L shl 46
        const val FEATURE_TRANSIENT_PAIRING = 1L shl 48
        const val FEATURE_UNIFIED_PAIR_SETUP = 1L shl 51

        private const val AIRPLAY2_PAIRING_FEATURE_MASK =
            FEATURE_CORE_UTILS_PAIRING or
                FEATURE_HK_PAIRING or
                FEATURE_TRANSIENT_PAIRING or
                FEATURE_UNIFIED_PAIR_SETUP

        const val STATUS_FLAG_PASSWORD_REQUIRED = 0x200L

        /** Splits `<MAC>@<FriendlyName>` into `(stableId, displayName)`. */
        fun parseServiceName(serviceName: String): Pair<String, String> {
            val at = serviceName.indexOf('@')
            if (at <= 0 || at >= serviceName.lastIndex) {
                return "raop:$serviceName" to serviceName
            }
            val mac = normalizeMac(serviceName.substring(0, at)) ?: serviceName.substring(0, at).trim().uppercase(Locale.US)
            val display = serviceName.substring(at + 1).trim().ifBlank { serviceName }
            return "raop:$mac" to display
        }

        /** Normalizes a MAC address such as `AA:BB:CC:DD:EE:FF` into `AABBCCDDEEFF`. */
        fun normalizeMac(raw: String?): String? {
            if (raw.isNullOrBlank()) return null
            val cleaned = raw.trim().replace(":", "").replace("-", "").uppercase(Locale.US)
            return cleaned.takeIf { it.isNotEmpty() }
        }

        /** Extracts a valid 12-hex-digit MAC address (`AABBCCDDEEFF`) from [raw], or null if not a MAC. */
        fun extractMac(raw: String?): String? {
            val cleaned = normalizeMac(raw) ?: return null
            if (cleaned.length != 12) return null
            return if (cleaned.all { it in '0'..'9' || it in 'A'..'F' }) cleaned else null
        }

        /** Extracts a 12-hex-digit MAC prefix from a `_raop._tcp` `<MAC>@<Name>` service name. */
        fun extractMacFromServiceName(serviceName: String): String? {
            val at = serviceName.indexOf('@')
            if (at <= 0) return null
            return extractMac(serviceName.substring(0, at))
        }

        /** Extracts a 12-hex-digit MAC address from a canonical target ID (`raop:<MAC>`). */
        fun extractMacFromId(id: String): String? {
            if (!id.startsWith("raop:")) return null
            val suffix = id.removePrefix("raop:")
            if (suffix.startsWith("host:")) return null
            return extractMac(suffix)
        }

        /** Parses AirPlay `ft` / `features` bitmask (`0x<low>` or `0x<low>,0x<high>`). */
        fun parseFeatures(raw: String?): Long {
            if (raw.isNullOrBlank()) return 0L
            val parts = raw.split(',').map { it.trim() }.filter { it.isNotEmpty() }
            if (parts.isEmpty()) return 0L
            val low = parseHexOrDec(parts[0])
            val high = if (parts.size >= 2) parseHexOrDec(parts[1]) else 0L
            return (low and 0xFFFF_FFFFL) or ((high and 0xFFFF_FFFFL) shl 32)
        }

        internal fun parseHexOrDec(raw: String?): Long {
            if (raw.isNullOrBlank()) return 0L
            val s = raw.trim()
            return if (s.startsWith("0x", ignoreCase = true)) {
                s.substring(2).toLongOrNull(16) ?: 0L
            } else {
                s.toLongOrNull(10) ?: s.toLongOrNull(16) ?: 0L
            }
        }

        internal fun matchesDenonOrMarantz(vararg fields: String?): Boolean {
            val haystack = fields.filterNotNull().joinToString(" ").lowercase(Locale.US)
            if (haystack.isBlank()) return false
            return "denon" in haystack ||
                "marantz" in haystack ||
                "heos" in haystack ||
                "avr-" in haystack ||
                "avc-" in haystack ||
                "avrx" in haystack
        }

        /** Parses `_raop._tcp` TXT attributes into [AirPlayDevice]. */
        fun parseTxt(
            txt: Map<String, String>,
            raopPort: Int? = null,
            macAddress: String? = null,
        ): AirPlayDevice {
            fun intSet(key: String, default: Set<Int>): Set<Int> {
                val raw = txt[key]?.takeIf { it.isNotBlank() } ?: return default
                return raw.split(',').mapNotNull { it.trim().toIntOrNull() }.toSet().ifEmpty { default }
            }
            val features = parseFeatures(txt["ft"] ?: txt["features"])
            val statusFlags = parseHexOrDec(txt["sf"] ?: txt["flags"])
            val pw = txt["pw"]?.equals("true", ignoreCase = true) == true
            val vv = txt["vv"]?.toIntOrNull() ?: 1
            return AirPlayDevice(
                codecs = intSet("cn", setOf(CODEC_ALAC)),
                encryptionTypes = intSet("et", setOf(ENCRYPTION_NONE)),
                metadataCaps = intSet("md", setOf(META_TEXT, META_ARTWORK, META_PROGRESS)),
                passwordRequired = pw,
                sampleRate = txt["sr"]?.toIntOrNull() ?: AirPlayAudioPipeline.TARGET_RATE,
                sampleSize = txt["ss"]?.toIntOrNull() ?: 16,
                channels = txt["ch"]?.toIntOrNull() ?: AirPlayAudioPipeline.CHANNELS,
                transport = txt["tp"]?.takeIf { it.isNotBlank() } ?: "UDP",
                model = (txt["am"] ?: txt["model"])?.takeIf { it.isNotBlank() },
                raopVersion = (txt["vs"] ?: txt["srcvers"])?.takeIf { it.isNotBlank() },
                features = features,
                statusFlags = statusFlags,
                manufacturer = txt["manufacturer"]?.takeIf { it.isNotBlank() },
                publicKey = txt["pk"]?.takeIf { it.isNotBlank() },
                protocolVersion = vv,
                hasRaopRecord = true,
                raopPort = raopPort?.takeIf { it > 0 },
                airplayPort = null,
                macAddress = extractMac(macAddress) ?: extractMac(txt["deviceid"]),
            )
        }

        /** Parses `_airplay._tcp` TXT attributes into [AirPlayDevice]. */
        fun parseAirPlayTxt(
            txt: Map<String, String>,
            airplayPort: Int? = null,
            macAddress: String? = null,
        ): AirPlayDevice {
            val features = parseFeatures(txt["features"] ?: txt["ft"])
            val statusFlags = parseHexOrDec(txt["flags"] ?: txt["sf"])
            val pw = txt["pw"]?.equals("true", ignoreCase = true) == true
            val vv = txt["vv"]?.toIntOrNull() ?: if (features != 0L) 2 else 1
            return AirPlayDevice(
                codecs = setOf(CODEC_ALAC, CODEC_PCM),
                encryptionTypes = emptySet(),
                metadataCaps = setOf(META_TEXT, META_ARTWORK, META_PROGRESS),
                passwordRequired = pw,
                sampleRate = AirPlayAudioPipeline.TARGET_RATE,
                sampleSize = 16,
                channels = AirPlayAudioPipeline.CHANNELS,
                transport = "UDP",
                model = (txt["model"] ?: txt["am"])?.takeIf { it.isNotBlank() },
                raopVersion = (txt["srcvers"] ?: txt["vs"])?.takeIf { it.isNotBlank() },
                features = features,
                statusFlags = statusFlags,
                manufacturer = txt["manufacturer"]?.takeIf { it.isNotBlank() },
                publicKey = txt["pk"]?.takeIf { it.isNotBlank() },
                protocolVersion = vv,
                hasRaopRecord = false,
                raopPort = null,
                airplayPort = airplayPort?.takeIf { it > 0 },
                macAddress = extractMac(macAddress) ?: extractMac(txt["deviceid"]),
            )
        }

        /** Merges `_raop._tcp` and `_airplay._tcp` attributes while always preserving the `_raop._tcp` audio port. */
        fun merge(first: AirPlayDevice, second: AirPlayDevice): AirPlayDevice {
            val primary = when {
                first.hasRaopRecord && !second.hasRaopRecord -> first
                second.hasRaopRecord && !first.hasRaopRecord -> second
                else -> second
            }
            val secondary = if (primary === first) second else first
            val mergedRaopPort = when {
                second.hasRaopRecord && second.raopPort != null -> second.raopPort
                first.hasRaopRecord && first.raopPort != null -> first.raopPort
                else -> primary.raopPort ?: secondary.raopPort
            }
            val mergedAirPlayPort = second.airplayPort ?: first.airplayPort
            return primary.copy(
                codecs = primary.codecs.ifEmpty { secondary.codecs },
                encryptionTypes = primary.encryptionTypes.ifEmpty { secondary.encryptionTypes },
                metadataCaps = primary.metadataCaps.ifEmpty { secondary.metadataCaps },
                passwordRequired = primary.passwordRequired || secondary.passwordRequired,
                model = primary.model ?: secondary.model,
                raopVersion = primary.raopVersion ?: secondary.raopVersion,
                features = primary.features or secondary.features,
                statusFlags = primary.statusFlags or secondary.statusFlags,
                manufacturer = primary.manufacturer ?: secondary.manufacturer,
                publicKey = primary.publicKey ?: secondary.publicKey,
                protocolVersion = maxOf(primary.protocolVersion, secondary.protocolVersion),
                hasRaopRecord = primary.hasRaopRecord || secondary.hasRaopRecord,
                raopPort = mergedRaopPort,
                airplayPort = mergedAirPlayPort,
                macAddress = primary.macAddress ?: secondary.macAddress,
            )
        }
    }
}

/** Thrown when an AirPlay receiver demands RTSP Digest / HAP password authentication or rejects the supplied password. */
class AirPlayAuthException(val wrongPassword: Boolean, message: String) : Exception(message)

/** Thrown when an AirPlay connection or RTSP/HAP handshake step fails with a user-actionable reason. */
class AirPlayException(
    message: String,
    val statusCode: Int? = null,
    cause: Throwable? = null,
) : Exception(message, cause)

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
 * Pure RTSP/RTP (RAOP) AirPlay 1 & AirPlay 2 (HAP Transient Pairing) audio client.
 *
 * Receives live post-DSP PCM from [com.opentune.playback.dsp.DspAudioProcessor]
 * through [audioPipeline], resamples to 44.1 kHz / 16-bit stereo, encodes as
 * lossless uncompressed ALAC (or L16 PCM fallback), performs automatic HAP
 * transient pairing (`POST /pair-setup` / `POST /pair-verify` + ChaCha20-Poly1305
 * RTSP encryption) for modern AirPlay 2 receivers such as macOS and Denon HEOS,
 * wakes standby Denon/Marantz AVRs on demand, and streams over RTP/UDP with
 * RTCP sync, retransmit recovery, NTP timing, DMAP metadata, cover art,
 * RTSP Digest authentication, and receiver volume control.
 */
class AirPlay(
    override val name: String,
    private val host: String,
    private val port: Int = DEFAULT_RAOP_PORT,
    private val device: AirPlayDevice = AirPlayDevice(),
    private val password: String? = null,
    private val appContext: Context? = null,
    private val wakeTelnetPort: Int = DENON_TELNET_PORT,
    private val wakeHttpPorts: List<Int> = DENON_HTTP_PORTS,
    private val wakeRetryDelayMs: Long = DENON_WAKE_RETRY_DELAY_MS,
    private val fallbackRaopPort: Int = DEFAULT_RAOP_PORT,
    private val wolPort: Int = WakeOnLan.DEFAULT_PORT,
    private val wolAddress: InetAddress? = null,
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
    private val activeRemote = ((random.nextInt() and 0x7FFF_FFFF).coerceAtLeast(1)).toString()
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
    private var input: InputStream? = null
    private var output: OutputStream? = null
    private var rtspUri: String = ""
    private var sessionHeader: String? = null
    private var digestChallenge: RtspDigestAuth.Challenge? = null
    private var transport: RaopTransport? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var artworkJob: Job? = null
    private var currentDurationMs: Long = 0L
    @Volatile private var activePort: Int = device.raopPort?.takeIf { it > 0 } ?: port
    @Volatile private var hapPaired = false
    @Volatile private var connected = false

    private class NeedHapPairingException(val code: Int, val reason: String) : Exception("RTSP $code $reason")

    /**
     * Runs the AirPlay / RAOP handshake (including automatic Wake-on-LAN / Denon AVR wake-up
     * and AirPlay 2 HAP transient pairing when required) and starts UDP audio streaming.
     */
    suspend fun connect() = withContext(Dispatchers.IO) {
        var wakeSent = false
        try {
            val initialTcp = openSocketWithWakeIfNeeded { wakeSent = true }
            attachSocket(initialTcp)

            try {
                runHandshakeWithReactivePairing()
            } catch (e: Exception) {
                val standbyError = e is EOFException ||
                    (e is AirPlayException && (e.statusCode == 503 || e.statusCode == 453))
                if (!wakeSent && standbyError && canWakeDevice()) {
                    Log.i(TAG, "$name appears to be in standby (${e.message}); sending Wake-on-LAN / PowerOn")
                    wakeSent = true
                    sendWakeSignals()
                    delay(wakeRetryDelayMs)
                    reconnectFreshSocket()
                    runHandshakeWithReactivePairing()
                } else {
                    throw e
                }
            }

            connected = true
            _status.value = RemoteStatus(
                state = RemoteState.PAUSED,
                at = SystemClock.elapsedRealtime(),
                volume = DEFAULT_VOLUME,
                positionKnown = false,
            )
            startKeepAlive()
        } catch (e: kotlinx.coroutines.CancellationException) {
            close()
            throw e
        } catch (e: AirPlayAuthException) {
            close()
            throw e
        } catch (e: AirPlayException) {
            close()
            throw e
        } catch (e: IOException) {
            close()
            throw AirPlayException(describeIoError(e), cause = e)
        } catch (e: Exception) {
            close()
            throw AirPlayException(e.message?.takeIf { it.isNotBlank() } ?: "Failed to connect to $name", cause = e)
        }
    }

    private suspend fun runHandshakeWithReactivePairing() {
        try {
            runHandshake(useHapPairing = device.requiresTransientPairing)
        } catch (needPairing: NeedHapPairingException) {
            Log.i(
                TAG,
                "$name returned RTSP ${needPairing.code} (${needPairing.reason}); retrying with AirPlay 2 HAP transient pairing",
            )
            reconnectFreshSocket()
            runHandshake(useHapPairing = true)
        }
    }

    private suspend fun runHandshake(useHapPairing: Boolean) {
        val tcp = socket ?: throw AirPlayException("Not connected to $name")
        val localIp = tcp.localAddress.hostAddress ?: "127.0.0.1"
        val hostPart = if (':' in localIp) "[$localIp]" else localIp
        rtspUri = "rtsp://$hostPart/$sessionIdNum"

        if (useHapPairing && !hapPaired) {
            performHapPairing()
        }

        // 1. OPTIONS (handshake probe; detect 401 auth or 403/470 AirPlay 2 pairing requirement).
        val optionsResp = rtspRequest("OPTIONS", "*")
        if (optionsResp.code == 401) {
            throw AirPlayAuthException(password != null, "Authentication failed on $name")
        }
        if (!hapPaired && (optionsResp.code == 403 || optionsResp.code == 470)) {
            throw NeedHapPairingException(optionsResp.code, optionsResp.reason)
        }

        val initialCodec = if (AirPlayDevice.CODEC_ALAC in device.codecs || device.codecs.isEmpty()) {
            RaopCodec.ALAC
        } else {
            RaopCodec.PCM
        }
        val crypto = if (!hapPaired &&
            AirPlayDevice.ENCRYPTION_NONE !in device.encryptionTypes &&
            AirPlayDevice.ENCRYPTION_RSA in device.encryptionTypes
        ) {
            RaopCrypto()
        } else {
            null
        }

        // 2. ANNOUNCE with SDP describing ALAC (or L16 fallback) and optional RSA/AES keys.
        var activeCodec = initialCodec
        var announceResp = sendAnnounce(localIp, activeCodec, crypto)
        if (!hapPaired && (announceResp.code == 403 || announceResp.code == 470)) {
            throw NeedHapPairingException(announceResp.code, announceResp.reason)
        }
        if ((announceResp.code == 415 || announceResp.code == 400) &&
            activeCodec == RaopCodec.ALAC &&
            (AirPlayDevice.CODEC_PCM in device.codecs || device.codecs.isEmpty())
        ) {
            Log.i(TAG, "ANNOUNCE ALAC rejected (${announceResp.code}) on $name; falling back to L16 PCM")
            activeCodec = RaopCodec.PCM
            announceResp = sendAnnounce(localIp, activeCodec, crypto)
        }
        if (announceResp.code != 200) {
            throw AirPlayException(
                "ANNOUNCE failed on $name: RTSP ${announceResp.code} ${announceResp.reason}".trim(),
                announceResp.code,
            )
        }

        val initialSeq = random.nextInt(0x10000)
        val initialRtpTime = ((random.nextInt() and 0x7FFF_FFFF).toLong()).coerceAtLeast(1_000_000L)
        val raop = RaopTransport(audioPipeline, activeCodec, crypto, initialSeq, initialRtpTime, ssrc)
        transport?.close()
        transport = raop
        // Start NTP timing responder before SETUP so receiver clock probes during SETUP/RECORD are answered at once.
        raop.startTiming()

        // 3. SETUP UDP transport ports.
        val setupTransport = "RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;" +
            "control_port=${raop.localControlPort};timing_port=${raop.localTimingPort}"
        val setupResp = rtspRequest(
            method = "SETUP",
            uri = rtspUri,
            extraHeaders = mapOf("Transport" to setupTransport),
        )
        if (!hapPaired && (setupResp.code == 403 || setupResp.code == 470)) {
            raop.close()
            transport = null
            throw NeedHapPairingException(setupResp.code, setupResp.reason)
        }
        if (setupResp.code != 200) {
            throw AirPlayException(
                "SETUP failed on $name: RTSP ${setupResp.code} ${setupResp.reason}".trim(),
                setupResp.code,
            )
        }
        sessionHeader = setupResp.header("Session")?.substringBefore(';')?.trim()
        val transportParams = parseTransportHeader(setupResp.header("Transport").orEmpty())
        val serverPort = transportParams["server_port"]?.toIntOrNull()
            ?: throw AirPlayException("SETUP response from $name is missing server_port")
        val remoteControlPort = transportParams["control_port"]?.toIntOrNull() ?: 0
        val remoteTimingPort = transportParams["timing_port"]?.toIntOrNull() ?: 0

        // 4. RECORD to start the receiver's audio pipeline.
        val recordResp = rtspRequest(
            method = "RECORD",
            uri = rtspUri,
            extraHeaders = mapOf(
                "Range" to "npt=0-",
                "RTP-Info" to "seq=$initialSeq;rtptime=$initialRtpTime",
            ),
        )
        if (recordResp.code != 200) {
            throw AirPlayException(
                "RECORD failed on $name: RTSP ${recordResp.code} ${recordResp.reason}".trim(),
                recordResp.code,
            )
        }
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
            remoteTimingPort = remoteTimingPort,
        )
    }

    private suspend fun sendAnnounce(localIp: String, codec: RaopCodec, crypto: RaopCrypto?): RtspResponse {
        val sdp = buildSdp(localIp, host, sessionIdNum, codec, crypto)
        return rtspRequest(
            method = "ANNOUNCE",
            uri = rtspUri,
            contentType = "application/sdp",
            body = sdp.toByteArray(Charsets.UTF_8),
        )
    }

    /**
     * Performs AirPlay 2 HAP Transient Pairing (`POST /pair-setup` M1–M4, PIN 3939 or user password),
     * falling back to full HAP `POST /pair-setup` (M1–M6) + `POST /pair-verify` (M1–M4) if the receiver
     * rejects the transient flag, then upgrades the RTSP TCP streams to ChaCha20-Poly1305 encryption.
     */
    private suspend fun performHapPairing() {
        val pin = password ?: AirPlayHap.TRANSIENT_PIN
        val userSupplied = password != null
        val sendPost: suspend (String, Map<String, String>, ByteArray) -> AirPlayHap.RtspStepResponse =
            { path, headers, body ->
                val resp = rtspRequest(
                    method = "POST",
                    uri = path,
                    extraHeaders = headers,
                    contentType = "application/octet-stream",
                    body = body,
                )
                AirPlayHap.RtspStepResponse(resp.code, resp.reason, resp.body)
            }

        val keys = try {
            AirPlayHap.pairSetupTransient(
                receiverName = name,
                pin = pin,
                userSuppliedPassword = userSupplied,
                sendPost = sendPost,
            )
        } catch (rejected: AirPlayHap.TransientRejectedException) {
            Log.i(TAG, "Transient pair-setup rejected on $name (${rejected.message}); trying full pair-setup + pair-verify")
            reconnectFreshSocket()
            AirPlayHap.pairSetupAndVerify(
                receiverName = name,
                pin = pin,
                userSuppliedPassword = userSupplied,
                sendPost = sendPost,
            )
        }

        rtspMutex.withLock {
            val rawIn = input ?: throw AirPlayException("RTSP input stream closed during HAP upgrade")
            val rawOut = output ?: throw AirPlayException("RTSP output stream closed during HAP upgrade")
            input = HapInputStream(rawIn, keys.readKey)
            output = HapOutputStream(rawOut, keys.writeKey)
            hapPaired = true
        }
    }

    internal fun candidatePorts(): List<Int> {
        val primary = device.raopPort?.takeIf { it > 0 } ?: port
        return if (primary == AIRPLAY_PORT || (!device.hasRaopRecord && primary != fallbackRaopPort)) {
            listOf(primary, fallbackRaopPort).filter { it > 0 }.distinct()
        } else {
            listOf(primary)
        }
    }

    private fun openFirstReachableSocket(): Socket {
        val ports = candidatePorts()
        var lastError: IOException? = null
        for ((index, candidate) in ports.withIndex()) {
            try {
                val tcp = openTcpSocketOnPort(candidate)
                activePort = candidate
                return tcp
            } catch (e: ConnectException) {
                lastError = e
                val hasNext = index < ports.lastIndex
                if (hasNext) {
                    Log.i(TAG, "$name refused connection on $host:$candidate; trying RAOP fallback port ${ports[index + 1]}")
                }
            } catch (e: IOException) {
                lastError = e
                if (index == ports.lastIndex) throw e
            }
        }
        throw lastError ?: ConnectException("Connection refused on $host:${ports.joinToString("/")}")
    }

    private suspend fun openSocketWithWakeIfNeeded(onWakeSent: () -> Unit): Socket {
        try {
            return openFirstReachableSocket()
        } catch (firstError: IOException) {
            if (!canWakeDevice()) throw firstError
            val portsLabel = candidatePorts().joinToString("/")
            Log.i(TAG, "Connection to $name ($host:$portsLabel) failed (${firstError.message}); sending Wake-on-LAN / PowerOn")
            onWakeSent()
            sendWakeSignals()
            var lastError: IOException = firstError
            repeat(DENON_WAKE_ATTEMPTS) { attempt ->
                delay(wakeRetryDelayMs)
                if (attempt == 1) {
                    // Re-send WoL once in case the first UDP broadcast was dropped while Wi-Fi was waking.
                    device.macAddress?.let { mac ->
                        WakeOnLan.send(mac = mac, targetHost = host, port = wolPort, overrideAddress = wolAddress)
                    }
                }
                try {
                    return openFirstReachableSocket()
                } catch (retryError: IOException) {
                    lastError = retryError
                }
            }
            throw AirPlayException(
                "$name did not respond on $host:$portsLabel after Wake-on-LAN / PowerOn (${lastError.message ?: lastError.javaClass.simpleName})",
                cause = lastError,
            )
        }
    }

    private fun openTcpSocketOnPort(targetPort: Int): Socket = Socket(Proxy.NO_PROXY).apply {
        tcpNoDelay = true
        soTimeout = RTSP_READ_TIMEOUT_MS
        connect(InetSocketAddress(host, targetPort), CONNECT_TIMEOUT_MS)
    }

    private fun attachSocket(tcp: Socket) {
        socket = tcp
        input = BufferedInputStream(tcp.getInputStream())
        output = BufferedOutputStream(tcp.getOutputStream())
        cseq.set(1)
        sessionHeader = null
        digestChallenge = null
        hapPaired = false
    }

    private fun reconnectFreshSocket() {
        runCatching { socket?.close() }
        socket = null
        input = null
        output = null
        attachSocket(openTcpSocketOnPort(activePort))
    }

    private fun isDenonOrMarantzDevice(): Boolean =
        device.isDenonOrMarantz || AirPlayDevice.matchesDenonOrMarantz(name)

    private fun canWakeDevice(): Boolean =
        isDenonOrMarantzDevice() || WakeOnLan.parseMac(device.macAddress) != null

    private fun sendWakeSignals() {
        device.macAddress?.let { mac ->
            WakeOnLan.send(mac = mac, targetHost = host, port = wolPort, overrideAddress = wolAddress)
        }
        if (isDenonOrMarantzDevice()) {
            wakeDenonAvr(host, wakeTelnetPort, wakeHttpPorts)
        }
    }

    private fun describeIoError(e: IOException): String {
        val portsLabel = candidatePorts().joinToString("/")
        return when (e) {
            is ConnectException -> "$name refused connection on $host:$portsLabel"
            is SocketTimeoutException -> "Timed out connecting to $name ($host:$portsLabel)"
            is UnknownHostException -> "Could not resolve host for $name ($host)"
            is NoRouteToHostException -> "No network route to $name ($host:$portsLabel)"
            is EOFException -> "$name closed the connection unexpectedly"
            else -> "Network error with $name: ${e.message ?: e.javaClass.simpleName}"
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
        val wasConnected = connected
        connected = false
        scope.launch {
            if (s != null && !s.isClosed && wasConnected && rtspUri.isNotEmpty()) {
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
        val out = output ?: throw AirPlayException("RTSP socket not connected to $name")
        val inp = input ?: throw AirPlayException("RTSP socket not connected to $name")
        val seqNum = cseq.getAndIncrement()

        val sb = StringBuilder()
        sb.append(method).append(' ').append(uri).append(" RTSP/1.0\r\n")
        sb.append("CSeq: ").append(seqNum).append("\r\n")
        sb.append("DACP-ID: ").append(dacpId).append("\r\n")
        sb.append("Active-Remote: ").append(activeRemote).append("\r\n")
        sb.append("Client-Instance: ").append(clientInstance).append("\r\n")
        sb.append("User-Agent: ").append(USER_AGENT).append("\r\n")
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

    private fun readResponse(inp: InputStream): RtspResponse {
        val statusLine = readLine(inp) ?: throw EOFException("RTSP connection closed by $name")
        val parts = statusLine.split(' ', limit = 3)
        val code = parts.getOrNull(1)?.toIntOrNull()
            ?: throw AirPlayException("Malformed RTSP status line from $name: $statusLine")
        val reason = parts.getOrNull(2).orEmpty().trim()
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
        return RtspResponse(code, reason, headers, body)
    }

    private fun readLine(inp: InputStream): String? {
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
        val reason: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    ) {
        fun header(name: String): String? = headers[name.lowercase(Locale.US)]
    }

    companion object {
        private const val TAG = "AirPlay"
        const val USER_AGENT = "AirPlay/540.31"
        const val DEFAULT_RAOP_PORT = 5000
        const val AIRPLAY_PORT = 7000
        private const val CONNECT_TIMEOUT_MS = 5_000
        private const val RTSP_READ_TIMEOUT_MS = 6_000
        private const val KEEP_ALIVE_MS = 25_000L
        private const val DEFAULT_AUDIO_LATENCY_FRAMES = 88_200
        private const val DENON_WAKE_ATTEMPTS = 3
        private const val DENON_WAKE_RETRY_DELAY_MS = 1_500L
        private const val DENON_TELNET_PORT = 23
        private const val DENON_TELNET_TIMEOUT_MS = 1_500
        private const val DENON_HTTP_TIMEOUT_MS = 2_500
        private val DENON_HTTP_PORTS = listOf(8080, 80)
        const val DEFAULT_VOLUME = 0.75f

        /**
         * Wakes a Denon/Marantz AVR from network standby by sending Telnet `PWON\r` on port 23
         * and HTTP `GET /goform/formiPhoneAppPower.xml?1+PowerOn` on port 8080 (HEOS) / port 80.
         */
        internal fun wakeDenonAvr(
            host: String,
            telnetPort: Int = DENON_TELNET_PORT,
            httpPorts: List<Int> = DENON_HTTP_PORTS,
        ): Boolean {
            val telnetOk = if (telnetPort > 0) sendDenonTelnetPowerOn(host, telnetPort) else false
            var httpOk = false
            for (httpPort in httpPorts) {
                if (httpPort <= 0) continue
                if (sendDenonHttpPowerOn(host, httpPort)) {
                    httpOk = true
                    break
                }
            }
            return telnetOk || httpOk
        }

        internal fun sendDenonTelnetPowerOn(host: String, telnetPort: Int = DENON_TELNET_PORT): Boolean = runCatching {
            Socket(Proxy.NO_PROXY).use { sock ->
                sock.tcpNoDelay = true
                sock.soTimeout = 300
                sock.connect(InetSocketAddress(host, telnetPort), DENON_TELNET_TIMEOUT_MS)
                val out = sock.getOutputStream()
                out.write("PWON\r".toByteArray(Charsets.US_ASCII))
                out.flush()
                runCatching { sock.getInputStream().read() }
                Log.i(TAG, "Denon Telnet PWON sent to $host:$telnetPort")
                true
            }
        }.onFailure {
            Log.w(TAG, "Denon Telnet PWON failed for $host:$telnetPort", it)
        }.getOrDefault(false)

        internal fun sendDenonHttpPowerOn(host: String, httpPort: Int = 8080): Boolean = runCatching {
            val hostPart = if (':' in host) "[$host]" else host
            val portPart = if (httpPort == 80) "" else ":$httpPort"
            val url = URL("http://$hostPart$portPart/goform/formiPhoneAppPower.xml?1+PowerOn")
            val conn = (url.openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = DENON_HTTP_TIMEOUT_MS
                readTimeout = DENON_HTTP_TIMEOUT_MS
                instanceFollowRedirects = false
            }
            try {
                val code = conn.responseCode
                Log.i(TAG, "Denon PowerOn GET $url -> HTTP $code")
                code in 200..399
            } finally {
                conn.disconnect()
            }
        }.onFailure {
            Log.w(TAG, "Denon PowerOn HTTP wake failed for $host:$httpPort", it)
        }.getOrDefault(false)

        internal fun buildSdp(
            localIp: String,
            remoteHost: String,
            sessionId: String,
            codec: RaopCodec,
            crypto: RaopCrypto?,
        ): String = buildString {
            val localIpType = if (':' in localIp) "IP6" else "IP4"
            val remoteIpType = if (':' in remoteHost) "IP6" else "IP4"
            append("v=0\r\n")
            append("o=iTunes ").append(sessionId).append(" 0 IN ").append(localIpType).append(' ').append(localIp).append("\r\n")
            append("s=iTunes\r\n")
            append("c=IN ").append(remoteIpType).append(' ').append(remoteHost).append("\r\n")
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
