package com.opentune.data.cloud

import com.opentune.data.DebugLog as Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.RSAPublicKey
import java.security.spec.PKCS8EncodedKeySpec
import java.text.SimpleDateFormat
import java.util.Base64
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Pure-JVM Android TV Remote Protocol v2 client for LAN reachability probing,
 * local LAN pairing (port 6467), and Wake-to-Play (port 6466) when the NepTune
 * Cloud server is hosted outside the user's home LAN (e.g. on a remote VPS).
 */
object AndroidTvWakeClient {
    private const val TAG = "AndroidTvWakeClient"
    const val REMOTE_PORT = 6466
    const val PAIRING_PORT = 6467

    /** Returns this device's active non-loopback LAN IPv4 address, or null if offline. */
    fun detectLocalLanIpv4(): String? {
        return runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return null
            val candidates = mutableListOf<String>()
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback || iface.isVirtual) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (addr.isSiteLocalAddress) return ip
                        candidates.add(ip)
                    }
                }
            }
            candidates.firstOrNull()
        }.getOrNull()
    }

    /** Fast TCP connect probe against Android TV Remote v2 port 6466. */
    suspend fun probePort(ip: String, port: Int = REMOTE_PORT, timeoutMs: Int = 900): Boolean =
        withContext(Dispatchers.IO) {
            val clean = ip.trim()
            if (clean.isEmpty()) return@withContext false
            runCatching {
                Socket().use { socket ->
                    socket.connect(InetSocketAddress(clean, port), timeoutMs)
                    true
                }
            }.getOrDefault(false)
        }

    private const val REQUESTED_FEATURES = (1 shl 0) or (1 shl 1) or (1 shl 5) or (1 shl 6) or (1 shl 9) // 611
    private const val KEYCODE_POWER = 26
    private const val KEYCODE_WAKEUP = 224

    /**
     * Connects to a paired Android TV on TLS port 6466, wakes it from standby via KEYCODE_POWER,
     * waits for `remote_start(started=true)`, and launches OpenTune TV via [appLink].
     */
    suspend fun wakeAndLaunch(
        ip: String,
        certPem: String,
        keyPem: String,
        appLink: String = "opentune://open",
    ): Boolean = withContext(Dispatchers.IO) {
        val sslSocket = openTlsSocket(ip.trim(), REMOTE_PORT, certPem, keyPem, timeoutMs = 8_000)
        try {
            val input = sslSocket.inputStream
            val output = sslSocket.outputStream

            var configured = false
            var activated = false
            var activeFeatures = REQUESTED_FEATURES
            var startedState: Boolean? = null

            fun processFrame(frame: ByteArray) {
                val fields = parseProtoFields(frame)
                for (f in fields) {
                    when {
                        f.field == 1 && !configured -> {
                            configured = true
                            val serverFeatures = f.bytes?.let { b ->
                                parseProtoFields(b).firstOrNull { it.field == 1 }?.varint
                            } ?: REQUESTED_FEATURES
                            val masked = REQUESTED_FEATURES and serverFeatures
                            activeFeatures = if (masked != 0) masked else REQUESTED_FEATURES
                            writeFrame(output, buildRemoteConfigure(activeFeatures))
                        }
                        f.field == 2 && !activated -> {
                            activated = true
                            writeFrame(output, buildRemoteSetActive(activeFeatures))
                        }
                        f.field == 8 && f.bytes != null -> {
                            val pingVal = parseProtoFields(f.bytes).firstOrNull { it.field == 1 }?.varint ?: 0
                            writeFrame(output, buildRemotePingResponse(pingVal))
                        }
                        f.field == 40 && f.bytes != null -> {
                            startedState = (parseProtoFields(f.bytes).firstOrNull { it.field == 1 }?.varint ?: 0) == 1
                        }
                    }
                }
            }

            fun pumpUntil(maxWaitMs: Long, stopWhen: () -> Boolean) {
                val deadline = System.currentTimeMillis() + maxWaitMs
                while (System.currentTimeMillis() < deadline && !stopWhen()) {
                    val rem = (deadline - System.currentTimeMillis()).coerceIn(50L, 1_500L).toInt()
                    sslSocket.soTimeout = rem
                    val frame = runCatching { readFrame(input) }.getOrNull() ?: continue
                    processFrame(frame)
                }
            }

            // 1. TV-initiated handshake
            pumpUntil(6_000L) { configured && activated && startedState != null }

            // 2. Wake from standby if asleep
            if (startedState == false) {
                writeFrame(output, buildRemoteKeyInject(KEYCODE_POWER, 3))
                pumpUntil(4_500L) { startedState == true }
                if (startedState != true) {
                    writeFrame(output, buildRemoteKeyInject(KEYCODE_WAKEUP, 3))
                    pumpUntil(2_500L) { startedState == true }
                }
                pumpUntil(500L) { false }
            } else if (startedState == null) {
                writeFrame(output, buildRemoteKeyInject(KEYCODE_WAKEUP, 3))
                pumpUntil(1_000L) { startedState == true }
            }

            // 3. Launch OpenTune TV deep link
            val link = appLink.trim().ifEmpty { "opentune://open" }
            writeFrame(output, buildRemoteAppLinkLaunch(link))
            pumpUntil(750L) { false }
            true
        } catch (t: Throwable) {
            Log.w(TAG, "Local LAN wake failed for $ip: ${t.message}")
            false
        } finally {
            runCatching { sslSocket.close() }
        }
    }

    /** Active local-LAN pairing session on port 6467 (used when cloud-server cannot reach the TV directly). */
    class LocalPairingSession(val ip: String) {
        private var socket: SSLSocket? = null
        private var serverCert: X509Certificate? = null
        val certPem: String
        val keyPem: String

        init {
            val generated = generateSelfSignedClientCert("NepTune Android")
            certPem = generated.first
            keyPem = generated.second
        }

        suspend fun start() = withContext(Dispatchers.IO) {
            val s = openTlsSocket(ip.trim(), PAIRING_PORT, certPem, keyPem, timeoutMs = 8_000)
            socket = s
            val peerCert = s.session.peerCertificates.firstOrNull() as? X509Certificate
                ?: error("Android TV did not present a TLS certificate")
            serverCert = peerCert

            val input = s.inputStream
            val output = s.outputStream

            writeFrame(output, buildPairingRequest())
            if (protoStatus(readFrame(input)) != 200) error("Android TV rejected pairing request")

            writeFrame(output, buildPairingOption())
            if (protoStatus(readFrame(input)) != 200) error("Android TV rejected pairing options")

            writeFrame(output, buildPairingConfig())
            if (protoStatus(readFrame(input)) != 200) error("Android TV rejected pairing configuration")

            s.soTimeout = 120_000
        }

        suspend fun confirm(hexCode: String): Pair<String, String> = withContext(Dispatchers.IO) {
            val s = socket ?: error("Pairing session closed; start pairing again")
            val tvCert = serverCert ?: error("Missing TV certificate")
            val clean = hexCode.replace(Regex("[^0-9a-fA-F]"), "").uppercase(Locale.US)
            require(clean.length == 6) { "Pairing code must be 6 hexadecimal characters" }

            val codeBytes = ByteArray(3) { i ->
                clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
            }
            val clientCert = parseX509(certPem)
            val clientPub = clientCert.publicKey as RSAPublicKey
            val serverPub = tvCert.publicKey as RSAPublicKey

            val digest = MessageDigest.getInstance("SHA-256").apply {
                update(stripLeadingZeros(clientPub.modulus.toByteArray()))
                update(stripLeadingZeros(clientPub.publicExponent.toByteArray()))
                update(stripLeadingZeros(serverPub.modulus.toByteArray()))
                update(stripLeadingZeros(serverPub.publicExponent.toByteArray()))
                update(codeBytes, 1, 2)
            }.digest()

            if (digest[0] != codeBytes[0]) {
                error("Wrong pairing code — check the 6 characters shown on your TV")
            }

            writeFrame(s.outputStream, buildPairingSecret(digest))
            val ackStatus = protoStatus(readFrame(s.inputStream))
            close()
            if (ackStatus != 200) error("Android TV did not accept the pairing code")
            certPem to keyPem
        }

        fun close() {
            runCatching { socket?.close() }
            socket = null
        }
    }

    // ---- TLS + PEM helpers ----

    private fun openTlsSocket(
        ip: String,
        port: Int,
        certPem: String,
        keyPem: String,
        timeoutMs: Int,
    ): SSLSocket {
        val cert = parseX509(certPem)
        val keyDer = decodePem(keyPem)
        val privateKey = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(keyDer))

        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setKeyEntry("client", privateKey, charArrayOf(), arrayOf(cert))
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(ks, charArrayOf())
        }
        val trustAll = arrayOf<TrustManager>(object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        })
        val ctx = SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, trustAll, SecureRandom())
        }
        val socket = ctx.socketFactory.createSocket() as SSLSocket
        socket.connect(InetSocketAddress(ip, port), timeoutMs)
        socket.soTimeout = timeoutMs
        socket.startHandshake()
        return socket
    }

    private fun parseX509(pem: String): X509Certificate {
        val der = decodePem(pem)
        return CertificateFactory.getInstance("X.509")
            .generateCertificate(ByteArrayInputStream(der)) as X509Certificate
    }

    private fun decodePem(pem: String): ByteArray {
        val body = pem.lines()
            .filterNot { it.startsWith("-----") }
            .joinToString("")
            .trim()
        return Base64.getDecoder().decode(body)
    }

    private fun toPem(label: String, der: ByteArray): String {
        val b64 = Base64.getEncoder().encodeToString(der)
        val lines = b64.chunked(64).joinToString("\n")
        return "-----BEGIN $label-----\n$lines\n-----END $label-----\n"
    }

    private fun stripLeadingZeros(bytes: ByteArray): ByteArray {
        var i = 0
        while (i < bytes.size - 1 && bytes[i] == 0.toByte()) i++
        return bytes.copyOfRange(i, bytes.size)
    }

    // ---- Pure-JVM ASN.1 DER self-signed X.509 v3 RSA client cert ----

    internal fun generateSelfSignedClientCert(commonName: String = "NepTune Android"): Pair<String, String> {
        val kpg = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, SecureRandom()) }
        val kp = kpg.generateKeyPair()

        val sha256Rsa = derSeq(derOid(intArrayOf(1, 2, 840, 113549, 1, 1, 11)), derTag(0x05, ByteArray(0)))
        val cnAttr = derSeq(derOid(intArrayOf(2, 5, 4, 3)), derTag(0x0c, commonName.toByteArray(Charsets.UTF_8)))
        val name = derSeq(derTag(0x31, cnAttr))

        val serial = ByteArray(12).also { SecureRandom().nextBytes(it) }
        serial[0] = ((serial[0].toInt() and 0x7f) or 0x01).toByte()

        val now = System.currentTimeMillis()
        val validity = derSeq(
            derUtcTime(Date(now - 86_400_000L)),
            derUtcTime(Date(now + 20L * 365L * 86_400_000L)),
        )

        val tbs = derSeq(
            derTag(0xa0, derInt(byteArrayOf(0x02))),
            derInt(serial),
            sha256Rsa,
            name,
            validity,
            name,
            kp.public.encoded,
        )

        val sig = Signature.getInstance("SHA256withRSA").apply {
            initSign(kp.private)
            update(tbs)
        }.sign()

        val certDer = derSeq(tbs, sha256Rsa, derTag(0x03, byteArrayOf(0x00) + sig))
        return toPem("CERTIFICATE", certDer) to toPem("PRIVATE KEY", kp.private.encoded)
    }

    private fun derLength(len: Int): ByteArray {
        if (len < 0x80) return byteArrayOf(len.toByte())
        val out = mutableListOf<Byte>()
        var n = len
        while (n > 0) {
            out.add(0, (n and 0xff).toByte())
            n = n ushr 8
        }
        return byteArrayOf((0x80 or out.size).toByte()) + out.toByteArray()
    }

    private fun derTag(tag: Int, content: ByteArray): ByteArray =
        byteArrayOf(tag.toByte()) + derLength(content.size) + content

    private fun derSeq(vararg parts: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        for (p in parts) out.write(p)
        return derTag(0x30, out.toByteArray())
    }

    private fun derInt(raw: ByteArray): ByteArray {
        val trimmed = stripLeadingZeros(raw)
        val prefixed = if ((trimmed[0].toInt() and 0x80) != 0) byteArrayOf(0x00) + trimmed else trimmed
        return derTag(0x02, prefixed)
    }

    private fun derOid(oid: IntArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(oid[0] * 40 + oid[1])
        for (i in 2 until oid.size) {
            var v = oid[i]
            if (v < 0x80) {
                out.write(v)
            } else {
                val tmp = mutableListOf<Int>()
                while (v > 0) {
                    tmp.add(0, v and 0x7f)
                    v = v ushr 7
                }
                for (j in 0 until tmp.size - 1) out.write(tmp[j] or 0x80)
                out.write(tmp.last())
            }
        }
        return derTag(0x06, out.toByteArray())
    }

    private fun derUtcTime(date: Date): ByteArray {
        val fmt = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return derTag(0x17, fmt.format(date).toByteArray(Charsets.US_ASCII))
    }

    // ---- Protobuf wire helpers ----

    private data class ProtoField(val field: Int, val wireType: Int, val varint: Int? = null, val bytes: ByteArray? = null)

    private fun encodeVarint(value: Int): ByteArray {
        val out = ByteArrayOutputStream()
        var v = value
        while ((v and 0x7f.inv()) != 0) {
            out.write((v and 0x7f) or 0x80)
            v = v ushr 7
        }
        out.write(v and 0x7f)
        return out.toByteArray()
    }

    private fun readVarint(input: InputStream): Int {
        var result = 0
        var shift = 0
        while (shift <= 35) {
            val b = input.read()
            if (b < 0) error("Unexpected EOF reading varint")
            result = result or ((b and 0x7f) shl shift)
            if ((b and 0x80) == 0) return result
            shift += 7
        }
        error("Malformed varint")
    }

    private fun writeFrame(output: OutputStream, payload: ByteArray) {
        output.write(encodeVarint(payload.size))
        output.write(payload)
        output.flush()
    }

    private fun readFrame(input: InputStream): ByteArray {
        val len = readVarint(input)
        val buf = ByteArray(len)
        var off = 0
        while (off < len) {
            val r = input.read(buf, off, len - off)
            if (r < 0) error("Unexpected EOF reading frame")
            off += r
        }
        return buf
    }

    private fun pbVarint(field: Int, value: Int): ByteArray =
        encodeVarint((field shl 3) or 0) + encodeVarint(value)

    private fun pbBytes(field: Int, bytes: ByteArray): ByteArray =
        encodeVarint((field shl 3) or 2) + encodeVarint(bytes.size) + bytes

    private fun pbString(field: Int, s: String): ByteArray =
        pbBytes(field, s.toByteArray(Charsets.UTF_8))

    private fun parseProtoFields(buf: ByteArray): List<ProtoField> {
        val out = mutableListOf<ProtoField>()
        var pos = 0
        fun nextVarint(): Int? {
            var result = 0
            var shift = 0
            while (pos < buf.size && shift <= 35) {
                val b = buf[pos++].toInt() and 0xff
                result = result or ((b and 0x7f) shl shift)
                if ((b and 0x80) == 0) return result
                shift += 7
            }
            return null
        }
        while (pos < buf.size) {
            val tag = nextVarint() ?: break
            val field = tag ushr 3
            val wire = tag and 0x7
            when (wire) {
                0 -> {
                    val v = nextVarint() ?: break
                    out.add(ProtoField(field, wire, varint = v))
                }
                2 -> {
                    val len = nextVarint() ?: break
                    if (pos + len > buf.size) break
                    out.add(ProtoField(field, wire, bytes = buf.copyOfRange(pos, pos + len)))
                    pos += len
                }
                5 -> pos += 4
                1 -> pos += 8
                else -> break
            }
        }
        return out
    }

    private fun protoStatus(frame: ByteArray): Int =
        parseProtoFields(frame).firstOrNull { it.field == 2 }?.varint ?: -1

    private fun buildPairingRequest(): ByteArray {
        val req = pbString(1, "NepTune") + pbString(2, "NepTune Phone")
        return pbVarint(1, 2) + pbVarint(2, 200) + pbBytes(10, req)
    }

    private fun buildPairingOption(): ByteArray {
        val enc = pbVarint(1, 3) + pbVarint(2, 6)
        val opt = pbBytes(1, enc) + pbVarint(3, 1)
        return pbVarint(1, 2) + pbVarint(2, 200) + pbBytes(20, opt)
    }

    private fun buildPairingConfig(): ByteArray {
        val enc = pbVarint(1, 3) + pbVarint(2, 6)
        val cfg = pbBytes(1, enc) + pbVarint(2, 1)
        return pbVarint(1, 2) + pbVarint(2, 200) + pbBytes(30, cfg)
    }

    private fun buildPairingSecret(secret: ByteArray): ByteArray =
        pbVarint(1, 2) + pbVarint(2, 200) + pbBytes(40, pbBytes(1, secret))

    private fun buildRemoteConfigure(activeFeatures: Int): ByteArray {
        val info = pbVarint(3, 1) +
            pbString(4, "1") +
            pbString(5, "com.opentune") +
            pbString(6, "1.0.0")
        return pbBytes(1, pbVarint(1, activeFeatures) + pbBytes(2, info))
    }

    private fun buildRemoteSetActive(activeFeatures: Int): ByteArray = pbBytes(2, pbVarint(1, activeFeatures))

    private fun buildRemotePingResponse(v: Int): ByteArray = pbBytes(9, pbVarint(1, v))

    private fun buildRemoteKeyInject(keyCode: Int, direction: Int = 3): ByteArray =
        pbBytes(10, pbVarint(1, keyCode) + pbVarint(2, direction))

    private fun buildRemoteAppLinkLaunch(appLink: String): ByteArray =
        pbBytes(90, pbString(1, appLink))
}
