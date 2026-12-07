package com.opentune.cast

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import com.opentune.playback.dsp.DspAudioProcessor
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Collections
import java.util.Locale
import kotlin.concurrent.thread
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(UnstableApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class AirPlayTest {

    @After
    fun cleanUpDspGlobals() {
        DspAudioProcessor.silenced = false
        DspAudioProcessor.pcmTap = null
        DspAudioProcessor.masterGain = 1f
    }

    @Test
    fun parsesRaopServiceNameAndTxt() {
        val (id, display) = AirPlayDevice.parseServiceName("5855CA1A2B3C@Living Room")
        assertEquals("raop:5855CA1A2B3C", id)
        assertEquals("Living Room", display)

        val dev = AirPlayDevice.parseTxt(
            mapOf(
                "cn" to "0,1",
                "et" to "0,1",
                "md" to "0,1,2",
                "pw" to "true",
                "sr" to "44100",
                "ss" to "16",
                "ch" to "2",
                "tp" to "UDP",
                "am" to "ShairportSync",
                "vs" to "220.68",
            ),
        )
        assertEquals(setOf(0, 1), dev.codecs)
        assertEquals(setOf(0, 1), dev.encryptionTypes)
        assertEquals(setOf(0, 1, 2), dev.metadataCaps)
        assertTrue(dev.passwordRequired)
        assertTrue(dev.supportsClassicRaop)
        assertEquals("ShairportSync", dev.model)

        val fairPlayOnly = AirPlayDevice.parseTxt(mapOf("et" to "3,5", "cn" to "1"))
        assertFalse(fairPlayOnly.supportsClassicRaop)
    }

    @Test
    fun encodesUncompressedAlac352FramesBitExact() {
        val frames = RaopAudioEncoder.FRAMES_PER_PACKET
        val pcm = ShortArray(frames * 2)
        for (i in 0 until frames) {
            pcm[i * 2] = ((i * 37) - 5000).toShort()
            pcm[i * 2 + 1] = ((i * -53) + 7000).toShort()
        }
        val out = ByteArray(RaopAudioEncoder.ALAC_UNCOMPRESSED_352_BYTES + 16)
        val written = RaopAudioEncoder.encodeAlacUncompressed(pcm, frames, out)
        assertEquals(RaopAudioEncoder.ALAC_UNCOMPRESSED_352_BYTES, written)

        val reader = BitReader(out)
        assertEquals(1, reader.readBits(3)) // ID_CPE
        assertEquals(0, reader.readBits(4)) // element instance
        assertEquals(0, reader.readBits(12)) // unused
        assertEquals(0, reader.readBits(1)) // hasSize = 0 (352 default)
        assertEquals(0, reader.readBits(2)) // wasted bytes
        assertEquals(1, reader.readBits(1)) // escape / uncompressed
        for (i in 0 until frames) {
            assertEquals(pcm[i * 2].toInt() and 0xFFFF, reader.readBits(16))
            assertEquals(pcm[i * 2 + 1].toInt() and 0xFFFF, reader.readBits(16))
        }
        assertEquals(7, reader.readBits(3)) // ID_END
    }

    @Test
    fun encodesDmapProgressAndVolumeDb() {
        val media = CastMedia(
            id = "track-42",
            url = "",
            contentType = "audio/L16",
            title = "Midnight City",
            artist = "M83",
            album = "Hurry Up, We're Dreaming",
            imageUrl = null,
            durationMs = 243_000L,
        )
        val dmap = RaopMetadata.encodeDmap(media)
        val buf = ByteBuffer.wrap(dmap).order(ByteOrder.BIG_ENDIAN)
        assertEquals("mlit", readTag(buf))
        val containerLen = buf.int
        assertEquals(dmap.size - 8, containerLen)

        val tags = mutableMapOf<String, ByteArray>()
        while (buf.hasRemaining()) {
            val tag = readTag(buf)
            val len = buf.int
            val value = ByteArray(len)
            buf.get(value)
            tags[tag] = value
        }
        assertEquals("Midnight City", String(tags["minm"]!!, Charsets.UTF_8))
        assertEquals("M83", String(tags["asar"]!!, Charsets.UTF_8))
        assertEquals("Hurry Up, We're Dreaming", String(tags["asal"]!!, Charsets.UTF_8))
        assertEquals(243_000, ByteBuffer.wrap(tags["astm"]!!).order(ByteOrder.BIG_ENDIAN).int)
        assertEquals(8, tags["mper"]!!.size)

        assertEquals(RaopMetadata.MUTE_DB, RaopMetadata.volumeToDb(0f), 0.01f)
        assertEquals(-15.0f, RaopMetadata.volumeToDb(0.5f), 0.01f)
        assertEquals(0.0f, RaopMetadata.volumeToDb(1f), 0.01f)
        assertEquals("progress: 100/200/300\r\n", RaopMetadata.formatProgress(100, 200, 300))
    }

    @Test
    fun tapsAndResamples48kHzWhileMutingLocalOutput() {
        val pipeline = AirPlayAudioPipeline()
        DspAudioProcessor.pcmTap = pipeline
        DspAudioProcessor.silenced = true

        val activeDsp = DspAudioProcessor().apply { tapEnabled = true }
        activeDsp.configure(AudioProcessor.AudioFormat(48_000, 2, C.ENCODING_PCM_FLOAT))
        activeDsp.flush()

        // Feed 4,800 frames (100 ms at 48 kHz) of a 440 Hz sine wave in 960-frame chunks.
        val chunkFrames = 960
        var phase = 0
        repeat(5) {
            val input = ByteBuffer.allocateDirect(chunkFrames * 2 * 4).order(ByteOrder.nativeOrder())
            for (i in 0 until chunkFrames) {
                val s = (sin(2.0 * PI * 440.0 * phase / 48_000.0) * 0.5).toFloat()
                input.putFloat(s)
                input.putFloat(-s)
                phase++
            }
            input.flip()
            activeDsp.queueInput(input)
            val localOut = activeDsp.output.order(ByteOrder.nativeOrder())
            assertEquals(chunkFrames * 2 * 4, localOut.remaining())
            while (localOut.remaining() >= 4) {
                assertEquals("local output must stay muted", 0f, localOut.getFloat(), 0f)
            }
        }

        // Expect ~4,410 stereo frames at 44.1 kHz (within a few frames of history latency).
        val available = pipeline.availableFrames()
        assertTrue("expected ~4410 resampled frames, got $available", available in 4395..4415)
        val out = ShortArray(available * 2)
        assertEquals(available, pipeline.readFrames(out, available))
        assertTrue("resampled PCM should carry signal", out.any { abs(it.toInt()) > 5_000 })

        // A secondary processor with tapEnabled=false must never push frames into pcmTap.
        pipeline.flush()
        val tailDsp = DspAudioProcessor().apply { tapEnabled = false }
        tailDsp.configure(AudioProcessor.AudioFormat(44_100, 2, C.ENCODING_PCM_FLOAT))
        tailDsp.flush()
        val silentCheck = ByteBuffer.allocateDirect(512 * 8).order(ByteOrder.nativeOrder()).apply {
            repeat(1024) { putFloat(0.25f) }
            flip()
        }
        tailDsp.queueInput(silentCheck)
        assertEquals(0, pipeline.availableFrames())
    }

    @Test
    fun computesRtspDigestAuthHeader() {
        val challenge = RtspDigestAuth.parseChallenge("""Digest realm="raop", nonce="0123456789abcdef"""")
        assertNotNull(challenge)
        val uri = "rtsp://127.0.0.1/12345"
        val header = RtspDigestAuth.authorizationHeader(
            challenge = challenge!!,
            method = "ANNOUNCE",
            uri = uri,
            password = "secret",
        )
        val ha1 = RtspDigestAuth.md5Hex("iTunes:raop:secret")
        val ha2 = RtspDigestAuth.md5Hex("ANNOUNCE:$uri")
        val expected = RtspDigestAuth.md5Hex("$ha1:0123456789abcdef:$ha2")
        assertTrue("header should contain expected MD5 response: $header", "response=\"$expected\"" in header)
        assertTrue("header should contain iTunes username: $header", "username=\"iTunes\"" in header)
    }

    @Test
    fun fullRtspHandshakeWithDigestAuthMetadataFlushAndRtp() {
        val expectedPassword = "airplay-secret"
        val realm = "raop-test"
        val nonce = "cafebabe12345678"

        val audioRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val controlRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val timingRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val server = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val methods = Collections.synchronizedList(mutableListOf<String>())
        val contentTypes = Collections.synchronizedList(mutableListOf<String>())
        @Volatile var clientTimingPort = 0

        val serverThread = thread(isDaemon = true) {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    sock.use { client ->
                        val inp = BufferedInputStream(client.getInputStream())
                        val out = client.getOutputStream()
                        while (true) {
                            val req = readRtspRequest(inp) ?: break
                            methods.add(req.method)
                            req.headers["content-type"]?.let(contentTypes::add)
                            val cseq = req.headers["cseq"] ?: "1"

                            // Require Digest auth on ANNOUNCE and SETUP.
                            if (req.method == "ANNOUNCE" || req.method == "SETUP") {
                                val auth = req.headers["authorization"]
                                val expectedHa1 = RtspDigestAuth.md5Hex("iTunes:$realm:$expectedPassword")
                                val expectedHa2 = RtspDigestAuth.md5Hex("${req.method}:${req.uri}")
                                val expectedResp = RtspDigestAuth.md5Hex("$expectedHa1:$nonce:$expectedHa2")
                                if (auth == null || "response=\"$expectedResp\"" !in auth) {
                                    val reply = "RTSP/1.0 401 Unauthorized\r\n" +
                                        "CSeq: $cseq\r\n" +
                                        "WWW-Authenticate: Digest realm=\"$realm\", nonce=\"$nonce\"\r\n\r\n"
                                    out.write(reply.toByteArray(Charsets.UTF_8))
                                    out.flush()
                                    continue
                                }
                            }

                            val extra = when (req.method) {
                                "SETUP" -> {
                                    val tParams = AirPlay.parseTransportHeader(req.headers["transport"].orEmpty())
                                    clientTimingPort = tParams["timing_port"]?.toIntOrNull() ?: 0
                                    "Session: 1\r\n" +
                                        "Transport: RTP/AVP/UDP;unicast;mode=record;" +
                                        "server_port=${audioRx.localPort};control_port=${controlRx.localPort};" +
                                        "timing_port=${timingRx.localPort}\r\n"
                                }
                                "RECORD" -> "Audio-Latency: 11025\r\n"
                                else -> ""
                            }
                            val reply = "RTSP/1.0 200 OK\r\nCSeq: $cseq\r\n$extra\r\n"
                            out.write(reply.toByteArray(Charsets.UTF_8))
                            out.flush()
                            if (req.method == "TEARDOWN") break
                        }
                    }
                }
            }
        }

        try {
            val device = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_NONE),
                metadataCaps = setOf(AirPlayDevice.META_TEXT, AirPlayDevice.META_PROGRESS),
                passwordRequired = true,
            )

            // 1. Wrong password must raise AirPlayAuthException(wrongPassword = true).
            val badClient = AirPlay("Mock Speaker", "127.0.0.1", server.localPort, device, password = "wrong")
            try {
                runBlocking { badClient.connect() }
                fail("expected AirPlayAuthException for wrong password")
            } catch (e: AirPlayAuthException) {
                assertTrue(e.wrongPassword)
            } finally {
                badClient.close()
            }

            methods.clear()
            contentTypes.clear()

            // 2. Correct password completes handshake, streams RTP + RTCP Sync, answers NTP Timing, and handles controls.
            val client = AirPlay("Mock Speaker", "127.0.0.1", server.localPort, device, password = expectedPassword)
            try {
                runBlocking {
                    client.connect()
                    client.load(
                        CastMedia("s1", "", "audio/L16", "Around the World", "Daft Punk", "Homework", null, 429_000L),
                        positionMs = 0L,
                        play = true,
                    )
                    // Feed 2048 frames at 48 kHz so multiple 352-frame 44.1 kHz packets are emitted.
                    val pcm = FloatArray(2048 * 2) { idx -> if (idx % 2 == 0) 0.25f else -0.25f }
                    client.audioPipeline.onPcm(pcm, 2048, 2, 48_000)

                    val audioBuf = ByteArray(2048)
                    val audioPkt = DatagramPacket(audioBuf, audioBuf.size)
                    audioRx.receive(audioPkt)
                    assertEquals(12 + RaopAudioEncoder.ALAC_UNCOMPRESSED_352_BYTES, audioPkt.length)
                    assertEquals(96, audioBuf[1].toInt() and 0x7F)

                    val syncBuf = ByteArray(64)
                    val syncPkt = DatagramPacket(syncBuf, syncBuf.size)
                    controlRx.receive(syncPkt)
                    assertEquals(20, syncPkt.length)
                    assertEquals(0x54, syncBuf[1].toInt() and 0x7F)

                    // Probe client's NTP Timing responder.
                    assertTrue("client timing port should be announced in SETUP", clientTimingPort > 0)
                    val timingReq = ByteArray(32).apply {
                        this[0] = 0x80.toByte()
                        this[1] = 0xD2.toByte() // PT=0x52 timing request
                        this[24] = 0x11; this[25] = 0x22; this[26] = 0x33; this[27] = 0x44
                    }
                    timingRx.send(DatagramPacket(timingReq, timingReq.size, InetAddress.getLoopbackAddress(), clientTimingPort))
                    val timingRespBuf = ByteArray(64)
                    val timingResp = DatagramPacket(timingRespBuf, timingRespBuf.size)
                    timingRx.receive(timingResp)
                    assertEquals(32, timingResp.length)
                    assertEquals(0x53, timingRespBuf[1].toInt() and 0x7F)
                    assertEquals(0x11.toByte(), timingRespBuf[8])
                    assertEquals(0x44.toByte(), timingRespBuf[11])

                    client.setVolume(0.5f)
                    assertEquals(0.5f, client.status.value.volume!!, 0.01f)
                    client.seek(15_000L)
                    client.pause()
                }
            } finally {
                client.close()
            }

            // Wait briefly for TEARDOWN to finish on IO thread.
            val deadline = System.currentTimeMillis() + 1_500
            while ("TEARDOWN" !in methods && System.currentTimeMillis() < deadline) {
                Thread.sleep(25)
            }

            assertTrue("OPTIONS should run", "OPTIONS" in methods)
            assertTrue("ANNOUNCE should retry after 401", methods.count { it == "ANNOUNCE" } >= 2)
            assertTrue("SETUP should run", "SETUP" in methods)
            assertTrue("RECORD should run", "RECORD" in methods)
            assertTrue("SET_PARAMETER should run", "SET_PARAMETER" in methods)
            assertTrue("FLUSH should run", "FLUSH" in methods)
            assertTrue("TEARDOWN should run", "TEARDOWN" in methods)
            assertTrue("DMAP metadata should be sent", "application/x-dmap-tagged" in contentTypes)
            assertTrue("text/parameters should be sent", "text/parameters" in contentTypes)
        } finally {
            runCatching { server.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            runCatching { timingRx.close() }
            serverThread.interrupt()
        }
    }

    private data class MockRtspRequest(
        val method: String,
        val uri: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private fun readRtspRequest(inp: BufferedInputStream): MockRtspRequest? {
        val reqLine = readLine(inp) ?: return null
        val parts = reqLine.split(' ', limit = 3)
        if (parts.size < 2) return null
        val headers = LinkedHashMap<String, String>()
        while (true) {
            val line = readLine(inp) ?: break
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                headers[line.substring(0, colon).trim().lowercase(Locale.US)] = line.substring(colon + 1).trim()
            }
        }
        val len = headers["content-length"]?.toIntOrNull() ?: 0
        val body = ByteArray(len)
        var off = 0
        while (off < len) {
            val n = inp.read(body, off, len - off)
            if (n < 0) break
            off += n
        }
        return MockRtspRequest(parts[0], parts[1], headers, body)
    }

    private fun readLine(inp: BufferedInputStream): String? {
        val baos = ByteArrayOutputStream(128)
        var any = false
        while (true) {
            val b = inp.read()
            if (b < 0) return if (any) baos.toString("UTF-8") else null
            any = true
            if (b == '\n'.code) break
            if (b != '\r'.code) baos.write(b)
        }
        return baos.toString("UTF-8")
    }

    private fun readTag(buf: ByteBuffer): String {
        val b = ByteArray(4)
        buf.get(b)
        return String(b, Charsets.US_ASCII)
    }

    private class BitReader(private val data: ByteArray) {
        private var bitPos = 0

        fun readBits(count: Int): Int {
            var result = 0
            repeat(count) {
                val byteIdx = bitPos ushr 3
                val shift = 7 - (bitPos and 7)
                val bit = (data[byteIdx].toInt() ushr shift) and 1
                result = (result shl 1) or bit
                bitPos++
            }
            return result
        }
    }
}
