package com.opentune.cast

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.test.core.app.ApplicationProvider
import com.opentune.playback.dsp.DspAudioProcessor
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.GeneralSecurityException
import java.util.Collections
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertArrayEquals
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
    fun raopMetadataUsesHighResArtworkAndScalesTo1200() {
        assertEquals(1200, RaopMetadata.MAX_ART_DIM)
        assertEquals(
            listOf("https://lh3.googleusercontent.com/art=w1440-h1440-l95-rj"),
            RaopMetadata.artworkCandidates("https://lh3.googleusercontent.com/art=w120-h120-l90-rj"),
        )
        assertEquals(
            listOf("https://lh3.googleusercontent.com/art=w1440-h1440-l95-rj"),
            RaopMetadata.artworkCandidates("https://lh3.googleusercontent.com/art=s120"),
        )
        assertEquals(
            listOf(
                "https://i.ytimg.com/vi/abc12345678/maxresdefault.jpg",
                "https://i.ytimg.com/vi/abc12345678/hqdefault.jpg",
            ),
            RaopMetadata.artworkCandidates("https://i.ytimg.com/vi/abc12345678/hqdefault.jpg"),
        )

        // A 1000x1000 cover stays at full 1000x1000 (no longer crushed to 600px).
        val medium = Bitmap.createBitmap(1000, 1000, Bitmap.Config.ARGB_8888)
        val mediumBytes = ByteArrayOutputStream().apply {
            medium.compress(Bitmap.CompressFormat.JPEG, 90, this)
            medium.recycle()
        }.toByteArray()
        val kept = RaopMetadata.prepareImage(mediumBytes)
        assertNotNull(kept)
        assertEquals("image/jpeg", kept!!.first)
        val keptBounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(kept.second, 0, kept.second.size, keptBounds)
        assertEquals(1000, keptBounds.outWidth)
        assertEquals(1000, keptBounds.outHeight)

        // A 1440x1440 cover scales cleanly down to 1200x1200.
        val large = Bitmap.createBitmap(1440, 1440, Bitmap.Config.ARGB_8888)
        val largeBytes = ByteArrayOutputStream().apply {
            large.compress(Bitmap.CompressFormat.JPEG, 90, this)
            large.recycle()
        }.toByteArray()
        val scaled = RaopMetadata.prepareImage(largeBytes)
        assertNotNull(scaled)
        assertEquals("image/jpeg", scaled!!.first)
        val scaledBounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(scaled.second, 0, scaled.second.size, scaledBounds)
        assertEquals(1200, scaledBounds.outWidth)
        assertEquals(1200, scaledBounds.outHeight)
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
        val userAgents = Collections.synchronizedList(mutableListOf<String>())
        val sawDacpAndClientHeaders = AtomicBoolean(false)
        val clientTimingPort = AtomicInteger(0)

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
                            req.headers["user-agent"]?.let(userAgents::add)
                            if (!req.headers["dacp-id"].isNullOrBlank() &&
                                !req.headers["active-remote"].isNullOrBlank() &&
                                !req.headers["client-instance"].isNullOrBlank()
                            ) {
                                sawDacpAndClientHeaders.set(true)
                            }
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
                                    clientTimingPort.set(tParams["timing_port"]?.toIntOrNull() ?: 0)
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
                    val timingPort = clientTimingPort.get()
                    assertTrue("client timing port should be announced in SETUP", timingPort > 0)
                    val timingReq = ByteArray(32).apply {
                        this[0] = 0x80.toByte()
                        this[1] = 0xD2.toByte() // PT=0x52 timing request
                        this[24] = 0x11; this[25] = 0x22; this[26] = 0x33; this[27] = 0x44
                    }
                    timingRx.send(DatagramPacket(timingReq, timingReq.size, InetAddress.getLoopbackAddress(), timingPort))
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
            assertTrue("User-Agent must be AirPlay/540.31", userAgents.isNotEmpty() && userAgents.all { it == AirPlay.USER_AGENT })
            assertTrue("DACP-ID, Active-Remote and Client-Instance headers must be sent", sawDacpAndClientHeaders.get())
        } finally {
            runCatching { server.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            runCatching { timingRx.close() }
            serverThread.interrupt()
        }
    }

    @Test
    fun parsesAirPlay2FeaturesAndMergesRaopAndAirPlayDuplicates() {
        // Typical macOS / Denon AirPlay 2 ft bitmask with bit 48 (SupportsTransientPairing) & bit 38 (CoreUtils).
        val denonAirPlayTxt = mapOf(
            "deviceid" to "AA:BB:CC:DD:EE:FF",
            "features" to "0x4A7FFFF7,0x10040",
            "flags" to "0x44",
            "model" to "AVR-X2700H",
            "manufacturer" to "Denon",
            "srcvers" to "366.0",
            "vv" to "2",
        )
        val denonRaopTxt = mapOf(
            "cn" to "0,1,2,3",
            "et" to "0,3,5",
            "md" to "0,1,2",
            "ft" to "0x4A7FFFF7,0x10040",
            "am" to "AVR-X2700H",
            "vs" to "366.0",
            "sr" to "44100",
            "ss" to "16",
            "ch" to "2",
            "tp" to "UDP",
        )
        val ap2 = AirPlayDevice.parseAirPlayTxt(denonAirPlayTxt, airplayPort = 7000)
        val raop = AirPlayDevice.parseTxt(denonRaopTxt, raopPort = 5000)
        assertTrue(ap2.advertisesAirPlay2Pairing)
        assertTrue(ap2.requiresTransientPairing)
        assertTrue(ap2.isDenonOrMarantz)
        assertTrue(raop.advertisesAirPlay2Pairing)
        assertTrue(raop.requiresTransientPairing)

        val ap2Target = CastTarget(
            id = "raop:AABBCCDDEEFF",
            name = "Denon AVR-X1800H",
            kind = CastTarget.Kind.AIRPLAY,
            host = "192.168.1.50",
            port = 7000,
            model = ap2.model,
            airplay = ap2,
        )
        val raopTarget = CastTarget(
            id = "raop:AABBCCDDEEFF",
            name = "Denon AVR-X1800H",
            kind = CastTarget.Kind.AIRPLAY,
            host = "192.168.1.50",
            port = 5000,
            model = raop.model,
            airplay = raop,
        )

        // Arrival order 1: _airplay._tcp (port 7000) first, then _raop._tcp (port 5000) -> RAOP port wins.
        val merged1 = Cast.mergeTargetIntoList(Cast.mergeTargetIntoList(emptyList(), ap2Target), raopTarget)
        assertEquals(1, merged1.size)
        assertEquals("raop:AABBCCDDEEFF", merged1[0].id)
        assertEquals("Denon", merged1[0].airplay?.manufacturer)
        assertEquals(setOf(0, 1, 2, 3), merged1[0].airplay?.codecs)
        assertEquals(setOf(0, 3, 5), merged1[0].airplay?.encryptionTypes)
        assertEquals(5000, merged1[0].port)
        assertEquals(5000, merged1[0].airplay?.raopPort)
        assertEquals(7000, merged1[0].airplay?.airplayPort)
        assertTrue(merged1[0].airplay!!.requiresTransientPairing)
        assertTrue(merged1[0].airplay!!.isDenonOrMarantz)

        // Arrival order 2: _raop._tcp (port 5000) first, then _airplay._tcp (port 7000), then another _airplay._tcp -> RAOP port stays 5000!
        val merged2 = Cast.mergeTargetIntoList(
            Cast.mergeTargetIntoList(Cast.mergeTargetIntoList(emptyList(), raopTarget), ap2Target),
            ap2Target,
        )
        assertEquals(1, merged2.size)
        assertEquals("Denon", merged2[0].airplay?.manufacturer)
        assertEquals(setOf(0, 1, 2, 3), merged2[0].airplay?.codecs)
        assertEquals(setOf(0, 3, 5), merged2[0].airplay?.encryptionTypes)
        assertEquals(5000, merged2[0].port)
        assertEquals(5000, merged2[0].airplay?.raopPort)

        // Missing deviceid fallback on _airplay._tcp still merges by host + name and preserves RAOP port.
        val noMacAp2 = ap2Target.copy(id = "raop:host:192.168.1.50")
        val mergedByHost = Cast.mergeTargetIntoList(Cast.mergeTargetIntoList(emptyList(), noMacAp2), raopTarget)
        assertEquals(1, mergedByHost.size)
        assertEquals("raop:AABBCCDDEEFF", mergedByHost[0].id)
        assertEquals(5000, mergedByHost[0].port)
    }

    @Test
    fun verifiesHapCryptoPrimitivesAgainstRfcTestVectors() {
        // 1. HAP TLV8 with >255-byte fragmentation (384 bytes = 255 + 129).
        val bigKey = ByteArray(384) { (it * 7 + 3).toByte() }
        val encodedTlv = HapTlv.encode(
            HapTlv.TAG_STATE to byteArrayOf(0x03),
            HapTlv.TAG_PUBLIC_KEY to bigKey,
            HapTlv.TAG_FLAGS to byteArrayOf(HapTlv.FLAG_TRANSIENT.toByte(), 0, 0, 0),
        )
        val decodedTlv = HapTlv.decode(encodedTlv)
        assertArrayEquals(byteArrayOf(0x03), decodedTlv[HapTlv.TAG_STATE])
        assertArrayEquals(bigKey, decodedTlv[HapTlv.TAG_PUBLIC_KEY])
        assertArrayEquals(byteArrayOf(0x10, 0, 0, 0), decodedTlv[HapTlv.TAG_FLAGS])

        // 2. RFC 8439 Section 2.8.2 ChaCha20-Poly1305 AEAD test vector.
        val ccKey = hexToBytes("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f")
        val ccNonce = hexToBytes("070000004041424344454647")
        val ccAad = hexToBytes("50515253c0c1c2c3c4c5c6c7")
        val ccPlaintext = "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it."
            .toByteArray(Charsets.UTF_8)
        val expectedCiphertext = hexToBytes(
            "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
                "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
                "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
                "3ff4def08e4b7a9de576d26586cec64b6116",
        )
        val expectedTag = hexToBytes("1ae10b594f09e26a7e902ecbd0600691")
        val sealed = ChaCha20Poly1305.encrypt(ccKey, ccNonce, ccPlaintext, ccAad)
        assertArrayEquals(expectedCiphertext + expectedTag, sealed)
        assertArrayEquals(ccPlaintext, ChaCha20Poly1305.decrypt(ccKey, ccNonce, sealed, ccAad))

        // Tampered tag must be rejected.
        val tampered = sealed.copyOf().also { it[it.lastIndex] = (it[it.lastIndex].toInt() xor 1).toByte() }
        try {
            ChaCha20Poly1305.decrypt(ccKey, ccNonce, tampered, ccAad)
            fail("Expected GeneralSecurityException on tampered ChaCha20-Poly1305 tag")
        } catch (_: GeneralSecurityException) {
            // Expected.
        }

        // 3. RFC 7748 Section 6.1 X25519 test vector.
        val alicePriv = hexToBytes("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")
        val bobPriv = hexToBytes("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb")
        val alicePub = Curve25519.publicKey(alicePriv)
        val bobPub = Curve25519.publicKey(bobPriv)
        assertArrayEquals(hexToBytes("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"), alicePub)
        assertArrayEquals(hexToBytes("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"), bobPub)
        val sharedAlice = Curve25519.sharedSecret(alicePriv, bobPub)
        val sharedBob = Curve25519.sharedSecret(bobPriv, alicePub)
        assertArrayEquals(hexToBytes("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742"), sharedAlice)
        assertArrayEquals(sharedAlice, sharedBob)

        // 4. RFC 8032 Section 7.1 Ed25519 test vector 1 (empty message).
        val edSeed = hexToBytes("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val edPub = Ed25519.publicKey(edSeed)
        assertArrayEquals(hexToBytes("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a"), edPub)
        val edSig = Ed25519.sign(edSeed, ByteArray(0))
        assertArrayEquals(
            hexToBytes(
                "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
                    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
            ),
            edSig,
        )
        assertTrue(Ed25519.verify(edPub, ByteArray(0), edSig))
        assertFalse(Ed25519.verify(edPub, byteArrayOf(1), edSig))

        // 5. SRP-6a 3072-bit client/server proof round-trip with PIN 3939.
        val srpServer = Srp6a.ServerSession(AirPlayHap.SRP_USERNAME, AirPlayHap.TRANSIENT_PIN)
        val srpClient = Srp6a.computeClientProof(AirPlayHap.SRP_USERNAME, AirPlayHap.TRANSIENT_PIN, srpServer.salt, srpServer.publicKeyB)
        val serverResult = srpServer.verifyClient(srpClient.publicKeyA, srpClient.proofM1)
        assertNotNull(serverResult)
        assertArrayEquals(srpClient.expectedM2, serverResult!!.first)
        assertArrayEquals(srpClient.sessionKey, serverResult.second)

        val badClient = Srp6a.computeClientProof(AirPlayHap.SRP_USERNAME, "0000", srpServer.salt, srpServer.publicKeyB)
        assertTrue(srpServer.verifyClient(badClient.publicKeyA, badClient.proofM1) == null)

        // 6. HAP encrypted stream framing across multiple >1024-byte blocks.
        val keys = AirPlayHap.deriveControlKeys(srpClient.sessionKey)
        val wire = ByteArrayOutputStream()
        val payload = ByteArray(2500) { (it * 13 + 5).toByte() }
        HapOutputStream(wire, keys.writeKey).apply {
            write(payload)
            flush()
        }
        val decrypted = HapInputStream(ByteArrayInputStream(wire.toByteArray()), keys.writeKey).readBytes()
        assertArrayEquals(payload, decrypted)
    }

    @Test
    fun airPlay2TransientPairingProactiveAndReactiveOn470() {
        val audioRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val controlRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val timingRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val server = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val observedMethods = Collections.synchronizedList(mutableListOf<String>())
        val encryptedMethods = Collections.synchronizedList(mutableListOf<String>())

        val serverThread = thread(isDaemon = true) {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    sock.use { client ->
                        var inp: InputStream = BufferedInputStream(client.getInputStream())
                        var out: OutputStream = client.getOutputStream()
                        var srp: Srp6a.ServerSession? = null
                        var encrypted = false

                        while (true) {
                            val req = readRtspRequest(inp) ?: break
                            observedMethods.add("${req.method} ${req.uri}")
                            if (encrypted) encryptedMethods.add(req.method)
                            val cseq = req.headers["cseq"] ?: "1"

                            if (req.method == "POST" && req.uri == "/pair-setup") {
                                val tlv = HapTlv.decode(req.body)
                                val state = tlv[HapTlv.TAG_STATE]?.firstOrNull()?.toInt() ?: 0
                                if (state == 1) {
                                    val flags = tlv[HapTlv.TAG_FLAGS]?.firstOrNull()?.toInt() ?: 0
                                    assertTrue("Transient flag 0x10 expected", (flags and HapTlv.FLAG_TRANSIENT) != 0)
                                    val session = Srp6a.ServerSession(AirPlayHap.SRP_USERNAME, AirPlayHap.TRANSIENT_PIN)
                                    srp = session
                                    val m2 = HapTlv.encode(
                                        HapTlv.TAG_STATE to byteArrayOf(0x02),
                                        HapTlv.TAG_PUBLIC_KEY to session.publicKeyB,
                                        HapTlv.TAG_SALT to session.salt,
                                    )
                                    writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m2)
                                } else if (state == 3) {
                                    val verified = srp!!.verifyClient(tlv[HapTlv.TAG_PUBLIC_KEY]!!, tlv[HapTlv.TAG_PROOF]!!)
                                    assertNotNull("SRP-6a client proof should verify with PIN 3939", verified)
                                    val (m2Proof, sharedK) = verified!!
                                    val m4 = HapTlv.encode(
                                        HapTlv.TAG_STATE to byteArrayOf(0x04),
                                        HapTlv.TAG_PROOF to m2Proof,
                                    )
                                    writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m4)
                                    // Upgrade server side to HAP ChaCha20-Poly1305 (server reads client writeKey, writes client readKey).
                                    val keys = AirPlayHap.deriveControlKeys(sharedK)
                                    inp = HapInputStream(inp, keys.writeKey)
                                    out = HapOutputStream(out, keys.readKey)
                                    encrypted = true
                                }
                                continue
                            }

                            if (!encrypted) {
                                // Simulate macOS / Denon rejecting unauthenticated RTSP with 470.
                                writeRtspResponse(out, 470, "Connection Authorization Required", cseq)
                                break
                            }

                            assertEquals(AirPlay.USER_AGENT, req.headers["user-agent"])
                            val extra = when (req.method) {
                                "SETUP" -> "Session: 1\r\n" +
                                    "Transport: RTP/AVP/UDP;unicast;mode=record;" +
                                    "server_port=${audioRx.localPort};control_port=${controlRx.localPort};" +
                                    "timing_port=${timingRx.localPort}\r\n"
                                "RECORD" -> "Audio-Latency: 11025\r\n"
                                else -> ""
                            }
                            writeRtspResponse(out, 200, "OK", cseq, extraHeaders = extra)
                            if (req.method == "TEARDOWN") break
                        }
                    }
                }
            }
        }

        try {
            // 1. Proactive pairing triggered by AirPlay 2 `ft` / `et=3,5` (no 0 or 1).
            val macBookDevice = AirPlayDevice.parseTxt(
                mapOf(
                    "cn" to "0,1",
                    "et" to "3,5",
                    "ft" to "0x4A7FFFF7,0x10040",
                    "am" to "MacBookPro18,1",
                ),
            )
            assertFalse(macBookDevice.supportsClassicRaop)
            assertTrue(macBookDevice.requiresTransientPairing)

            val proactiveClient = AirPlay("MacBook Pro", "127.0.0.1", server.localPort, macBookDevice)
            try {
                runBlocking {
                    proactiveClient.connect()
                    proactiveClient.load(
                        CastMedia("s1", "", "audio/L16", "Track", "Artist", "Album", null, 120_000L),
                        positionMs = 0L,
                        play = true,
                    )
                    val pcm = FloatArray(1024 * 2) { 0.2f }
                    proactiveClient.audioPipeline.onPcm(pcm, 1024, 2, 44_100)
                    val audioPkt = DatagramPacket(ByteArray(2048), 2048)
                    audioRx.receive(audioPkt)
                    assertEquals(12 + RaopAudioEncoder.ALAC_UNCOMPRESSED_352_BYTES, audioPkt.length)
                }
            } finally {
                proactiveClient.close()
            }
            assertTrue("POST /pair-setup should run proactively", "POST /pair-setup" in observedMethods)
            assertTrue("ANNOUNCE must travel over HAP encryption", "ANNOUNCE" in encryptedMethods)
            assertTrue("SETUP must travel over HAP encryption", "SETUP" in encryptedMethods)
            assertTrue("RECORD must travel over HAP encryption", "RECORD" in encryptedMethods)

            observedMethods.clear()
            encryptedMethods.clear()

            // 2. Reactive pairing when a receiver advertises classic `et=0` but rejects with RTSP 470.
            val classicAdvertised = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_NONE),
            )
            assertFalse(classicAdvertised.requiresTransientPairing)
            val reactiveClient = AirPlay("Denon HEOS", "127.0.0.1", server.localPort, classicAdvertised)
            try {
                runBlocking { reactiveClient.connect() }
            } finally {
                reactiveClient.close()
            }
            assertTrue("Should probe OPTIONS first then recover via POST /pair-setup", "POST /pair-setup" in observedMethods)
            assertTrue("ANNOUNCE should succeed over HAP after 470 retry", "ANNOUNCE" in encryptedMethods)
            assertTrue("SETUP should succeed over HAP after 470 retry", "SETUP" in encryptedMethods)
        } finally {
            runCatching { server.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            runCatching { timingRx.close() }
            serverThread.interrupt()
        }
    }

    @Test
    fun airPlay2FullPairSetupAndPairVerifyFallback() {
        val audioRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val controlRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val server = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val serverLtsk = Ed25519.generatePrivateKey()
        val serverLtpk = Ed25519.publicKey(serverLtsk)
        val serverIdBytes = "DENON-AVR-01".toByteArray(Charsets.UTF_8)
        val seenPaths = Collections.synchronizedList(mutableListOf<String>())

        val serverThread = thread(isDaemon = true) {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    sock.use { client ->
                        var inp: InputStream = BufferedInputStream(client.getInputStream())
                        var out: OutputStream = client.getOutputStream()
                        var srp: Srp6a.ServerSession? = null
                        var srpKey: ByteArray? = null
                        var clientLtpk: ByteArray? = null
                        var verifyShared: ByteArray? = null
                        var verifyEncKey: ByteArray? = null
                        var serverEphPub: ByteArray? = null
                        var clientEphPub: ByteArray? = null
                        var encrypted = false

                        while (true) {
                            val req = readRtspRequest(inp) ?: break
                            seenPaths.add("${req.method} ${req.uri}")
                            val cseq = req.headers["cseq"] ?: "1"

                            if (req.method == "POST" && req.uri == "/pair-setup") {
                                val tlv = HapTlv.decode(req.body)
                                val state = tlv[HapTlv.TAG_STATE]?.firstOrNull()?.toInt() ?: 0
                                when (state) {
                                    1 -> {
                                        val flags = tlv[HapTlv.TAG_FLAGS]?.firstOrNull()?.toInt() ?: 0
                                        if ((flags and HapTlv.FLAG_TRANSIENT) != 0) {
                                            // Reject transient flag so client falls back to full pair-setup + pair-verify.
                                            writeRtspResponse(out, 403, "Forbidden", cseq)
                                            break
                                        }
                                        val session = Srp6a.ServerSession(AirPlayHap.SRP_USERNAME, AirPlayHap.TRANSIENT_PIN)
                                        srp = session
                                        val m2 = HapTlv.encode(
                                            HapTlv.TAG_STATE to byteArrayOf(0x02),
                                            HapTlv.TAG_PUBLIC_KEY to session.publicKeyB,
                                            HapTlv.TAG_SALT to session.salt,
                                        )
                                        writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m2)
                                    }
                                    3 -> {
                                        val (m2Proof, k) = srp!!.verifyClient(tlv[HapTlv.TAG_PUBLIC_KEY]!!, tlv[HapTlv.TAG_PROOF]!!)!!
                                        srpKey = k
                                        val m4 = HapTlv.encode(
                                            HapTlv.TAG_STATE to byteArrayOf(0x04),
                                            HapTlv.TAG_PROOF to m2Proof,
                                        )
                                        writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m4)
                                    }
                                    5 -> {
                                        val encKey = HkdfSha512.deriveKey(srpKey!!, "Pair-Setup-Encrypt-Salt", "Pair-Setup-Encrypt-Info", 32)
                                        val subM5 = HapTlv.decode(
                                            ChaCha20Poly1305.decrypt(encKey, AirPlayHap.hapLabelNonce("PS-Msg05"), tlv[HapTlv.TAG_ENCRYPTED_DATA]!!),
                                        )
                                        val cId = subM5[HapTlv.TAG_IDENTIFIER]!!
                                        val cPub = subM5[HapTlv.TAG_PUBLIC_KEY]!!
                                        val cSig = subM5[HapTlv.TAG_SIGNATURE]!!
                                        val cSignKey = HkdfSha512.deriveKey(srpKey!!, "Pair-Setup-Controller-Sign-Salt", "Pair-Setup-Controller-Sign-Info", 32)
                                        assertTrue(Ed25519.verify(cPub, concat(cSignKey, cId, cPub), cSig))
                                        clientLtpk = cPub

                                        val aSignKey = HkdfSha512.deriveKey(srpKey!!, "Pair-Setup-Accessory-Sign-Salt", "Pair-Setup-Accessory-Sign-Info", 32)
                                        val aSig = Ed25519.sign(serverLtsk, concat(aSignKey, serverIdBytes, serverLtpk))
                                        val subM6 = HapTlv.encode(
                                            HapTlv.TAG_IDENTIFIER to serverIdBytes,
                                            HapTlv.TAG_PUBLIC_KEY to serverLtpk,
                                            HapTlv.TAG_SIGNATURE to aSig,
                                        )
                                        val encM6 = ChaCha20Poly1305.encrypt(encKey, AirPlayHap.hapLabelNonce("PS-Msg06"), subM6)
                                        val m6 = HapTlv.encode(
                                            HapTlv.TAG_STATE to byteArrayOf(0x06),
                                            HapTlv.TAG_ENCRYPTED_DATA to encM6,
                                        )
                                        writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m6)
                                    }
                                }
                                continue
                            }

                            if (req.method == "POST" && req.uri == "/pair-verify") {
                                val tlv = HapTlv.decode(req.body)
                                val state = tlv[HapTlv.TAG_STATE]?.firstOrNull()?.toInt() ?: 0
                                when (state) {
                                    1 -> {
                                        val cEph = tlv[HapTlv.TAG_PUBLIC_KEY]!!
                                        val sEphPriv = Curve25519.generatePrivateKey()
                                        val sEphPub = Curve25519.publicKey(sEphPriv)
                                        val shared = Curve25519.sharedSecret(sEphPriv, cEph)
                                        val vEncKey = HkdfSha512.deriveKey(shared, "Pair-Verify-Encrypt-Salt", "Pair-Verify-Encrypt-Info", 32)
                                        val sSig = Ed25519.sign(serverLtsk, concat(sEphPub, serverIdBytes, cEph))
                                        val subM2 = HapTlv.encode(
                                            HapTlv.TAG_IDENTIFIER to serverIdBytes,
                                            HapTlv.TAG_SIGNATURE to sSig,
                                        )
                                        val encM2 = ChaCha20Poly1305.encrypt(vEncKey, AirPlayHap.hapLabelNonce("PV-Msg02"), subM2)
                                        val m2 = HapTlv.encode(
                                            HapTlv.TAG_STATE to byteArrayOf(0x02),
                                            HapTlv.TAG_PUBLIC_KEY to sEphPub,
                                            HapTlv.TAG_ENCRYPTED_DATA to encM2,
                                        )
                                        clientEphPub = cEph
                                        serverEphPub = sEphPub
                                        verifyShared = shared
                                        verifyEncKey = vEncKey
                                        writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m2)
                                    }
                                    3 -> {
                                        val subM3 = HapTlv.decode(
                                            ChaCha20Poly1305.decrypt(verifyEncKey!!, AirPlayHap.hapLabelNonce("PV-Msg03"), tlv[HapTlv.TAG_ENCRYPTED_DATA]!!),
                                        )
                                        val cId = subM3[HapTlv.TAG_IDENTIFIER]!!
                                        val cSig = subM3[HapTlv.TAG_SIGNATURE]!!
                                        assertTrue(Ed25519.verify(clientLtpk!!, concat(clientEphPub!!, cId, serverEphPub!!), cSig))
                                        val m4 = HapTlv.encode(HapTlv.TAG_STATE to byteArrayOf(0x04))
                                        writeRtspResponse(out, 200, "OK", cseq, "application/octet-stream", m4)
                                        val keys = AirPlayHap.deriveControlKeys(verifyShared!!)
                                        inp = HapInputStream(inp, keys.writeKey)
                                        out = HapOutputStream(out, keys.readKey)
                                        encrypted = true
                                    }
                                }
                                continue
                            }

                            assertTrue("RTSP after pair-verify must be HAP-encrypted", encrypted)
                            val extra = when (req.method) {
                                "SETUP" -> "Session: 2\r\nTransport: RTP/AVP/UDP;unicast;mode=record;server_port=${audioRx.localPort};control_port=${controlRx.localPort}\r\n"
                                "RECORD" -> "Audio-Latency: 11025\r\n"
                                else -> ""
                            }
                            writeRtspResponse(out, 200, "OK", cseq, extraHeaders = extra)
                            if (req.method == "TEARDOWN") break
                        }
                    }
                }
            }
        }

        try {
            val device = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_FAIRPLAY),
                features = AirPlayDevice.FEATURE_HK_PAIRING,
                protocolVersion = 2,
            )
            val client = AirPlay("Strict AP2 Receiver", "127.0.0.1", server.localPort, device)
            try {
                runBlocking { client.connect() }
            } finally {
                client.close()
            }
            assertTrue("POST /pair-setup should run", "POST /pair-setup" in seenPaths)
            assertTrue("POST /pair-verify should run after transient rejection", "POST /pair-verify" in seenPaths)
            assertTrue("ANNOUNCE should succeed after pair-verify", seenPaths.any { it.startsWith("ANNOUNCE ") })
            assertTrue("RECORD should succeed after pair-verify", seenPaths.any { it.startsWith("RECORD ") })
        } finally {
            runCatching { server.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            serverThread.interrupt()
        }
    }

    @Test
    fun fallsBackFromAirPlayPort7000ToRaopPortOnRefused() {
        val audioRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val controlRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val closedAirPlayPort = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { it.localPort }
        val raopServer = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val serverThread = thread(isDaemon = true) {
            while (!raopServer.isClosed) {
                val sock = runCatching { raopServer.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    sock.use { client ->
                        val inp = BufferedInputStream(client.getInputStream())
                        val out = client.getOutputStream()
                        while (true) {
                            val req = readRtspRequest(inp) ?: break
                            val cseq = req.headers["cseq"] ?: "1"
                            val extra = when (req.method) {
                                "SETUP" -> "Session: 5\r\nTransport: RTP/AVP/UDP;unicast;mode=record;server_port=${audioRx.localPort};control_port=${controlRx.localPort}\r\n"
                                else -> ""
                            }
                            writeRtspResponse(out, 200, "OK", cseq, extraHeaders = extra)
                            if (req.method == "TEARDOWN") break
                        }
                    }
                }
            }
        }

        try {
            val airplayOnlyDevice = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_NONE),
                hasRaopRecord = false,
                airplayPort = closedAirPlayPort,
            )
            val client = AirPlay(
                name = "MacBook Pro",
                host = "127.0.0.1",
                port = closedAirPlayPort,
                device = airplayOnlyDevice,
                fallbackRaopPort = raopServer.localPort,
            )
            try {
                assertEquals(listOf(closedAirPlayPort, raopServer.localPort), client.candidatePorts())
                runBlocking { client.connect() }
                assertEquals(RemoteState.PAUSED, client.status.value.state)
            } finally {
                client.close()
            }
        } finally {
            runCatching { raopServer.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            serverThread.interrupt()
        }
    }

    @Test
    fun wakesDenonAvrInStandbyBeforeConnecting() {
        val audioRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val controlRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val probe = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val rtspPort = probe.localPort
        probe.close()

        val telnetServer = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val httpServer = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val telnetCommand = AtomicReference<String?>(null)
        val wakePath = AtomicReference<String?>(null)
        val rtspServer = AtomicReference<ServerSocket?>(null)

        fun startRtspOnce() {
            synchronized(this) {
                if (rtspServer.get() != null) return
                val srv = ServerSocket().apply {
                    reuseAddress = true
                    bind(InetSocketAddress(InetAddress.getLoopbackAddress(), rtspPort))
                }
                rtspServer.set(srv)
                thread(isDaemon = true) {
                    while (!srv.isClosed) {
                        val rtspSock = runCatching { srv.accept() }.getOrNull() ?: break
                        thread(isDaemon = true) {
                            rtspSock.use { client ->
                                val inp = BufferedInputStream(client.getInputStream())
                                val out = client.getOutputStream()
                                while (true) {
                                    val req = readRtspRequest(inp) ?: break
                                    val cseq = req.headers["cseq"] ?: "1"
                                    val extra = when (req.method) {
                                        "SETUP" -> "Session: 9\r\nTransport: RTP/AVP/UDP;unicast;mode=record;server_port=${audioRx.localPort};control_port=${controlRx.localPort}\r\n"
                                        else -> ""
                                    }
                                    writeRtspResponse(out, 200, "OK", cseq, extraHeaders = extra)
                                    if (req.method == "TEARDOWN") break
                                }
                            }
                        }
                    }
                }
            }
        }

        val telnetThread = thread(isDaemon = true) {
            while (!telnetServer.isClosed) {
                val sock = runCatching { telnetServer.accept() }.getOrNull() ?: break
                sock.use { conn ->
                    val buf = ByteArray(16)
                    val n = conn.getInputStream().read(buf)
                    if (n > 0) {
                        val cmd = String(buf, 0, n, Charsets.US_ASCII)
                        telnetCommand.set(cmd)
                        if (cmd == "PWON\r") {
                            startRtspOnce()
                            conn.getOutputStream().write("PWON\r".toByteArray(Charsets.US_ASCII))
                            conn.getOutputStream().flush()
                        }
                    }
                }
            }
        }

        val httpThread = thread(isDaemon = true) {
            while (!httpServer.isClosed) {
                val sock = runCatching { httpServer.accept() }.getOrNull() ?: break
                sock.use { conn ->
                    val line = readLine(BufferedInputStream(conn.getInputStream())).orEmpty()
                    val path = line.split(' ').getOrNull(1)
                    wakePath.set(path)
                    if (path == "/goform/formiPhoneAppPower.xml?1+PowerOn") {
                        startRtspOnce()
                    }
                    conn.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                    conn.getOutputStream().flush()
                }
            }
        }

        try {
            val denonDevice = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_NONE),
                model = "AVR-X1800H",
                manufacturer = "Denon",
            )
            val client = AirPlay(
                name = "Denon AVR-X1800H",
                host = "127.0.0.1",
                port = rtspPort,
                device = denonDevice,
                wakeTelnetPort = telnetServer.localPort,
                wakeHttpPorts = listOf(httpServer.localPort),
                wakeRetryDelayMs = 60L,
            )
            try {
                runBlocking { client.connect() }
                assertEquals("PWON\r", telnetCommand.get())
                assertEquals("/goform/formiPhoneAppPower.xml?1+PowerOn", wakePath.get())
                assertEquals(RemoteState.PAUSED, client.status.value.state)
            } finally {
                client.close()
            }
        } finally {
            runCatching { telnetServer.close() }
            runCatching { httpServer.close() }
            runCatching { rtspServer.get()?.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            telnetThread.interrupt()
            httpThread.interrupt()
        }
    }

    @Test
    fun buildsAndParsesDirectMdnsAirPlayAndRaopResponses() {
        // 1. Active PTR query asks for both _airplay._tcp.local and _raop._tcp.local with QU bit.
        val queryQu = MdnsDiscovery.buildPtrQuery(
            listOf(MdnsDiscovery.SERVICE_AIRPLAY, MdnsDiscovery.SERVICE_RAOP),
            unicastResponse = true,
        )
        assertEquals(0, queryQu[0].toInt()) // ID=0
        assertEquals(2, ((queryQu[4].toInt() and 0xFF) shl 8) or (queryQu[5].toInt() and 0xFF)) // QDCOUNT=2
        val (firstName, nextOff) = MdnsDiscovery.readDomainLabels(queryQu, 12, queryQu.size)!!
        assertEquals(listOf("_airplay", "_tcp", "local"), firstName)
        val firstQType = ((queryQu[nextOff].toInt() and 0xFF) shl 8) or (queryQu[nextOff + 1].toInt() and 0xFF)
        val firstQClass = ((queryQu[nextOff + 2].toInt() and 0xFF) shl 8) or (queryQu[nextOff + 3].toInt() and 0xFF)
        assertEquals(MdnsDiscovery.TYPE_PTR, firstQType)
        assertEquals(0x8001, firstQClass) // QU bit + IN class

        // 2. Build a realistic compressed mDNS response packet containing PTR + SRV + TXT + A
        //    for a sleeping bedroom TV ("Bedroom TV 2.0._airplay._tcp.local") and a Denon RAOP service.
        val respBuf = ByteArrayOutputStream()
        fun writeU16(v: Int) { respBuf.write((v ushr 8) and 0xFF); respBuf.write(v and 0xFF) }
        fun writeU32(v: Long) {
            respBuf.write(((v ushr 24) and 0xFF).toInt())
            respBuf.write(((v ushr 16) and 0xFF).toInt())
            respBuf.write(((v ushr 8) and 0xFF).toInt())
            respBuf.write((v and 0xFF).toInt())
        }
        fun writeLabels(vararg labels: String) {
            for (l in labels) {
                val b = l.toByteArray(Charsets.UTF_8)
                respBuf.write(b.size)
                respBuf.write(b)
            }
            respBuf.write(0)
        }
        fun writePtrPointer(offset: Int) {
            writeU16(0xC000 or offset)
        }

        // Header: ID=0, Flags=0x8400 (response), QD=0, AN=1, NS=0, AR=3 (SRV, TXT, A)
        writeU16(0); writeU16(0x8400); writeU16(0); writeU16(1); writeU16(0); writeU16(3)

        // Answer 1: PTR _airplay._tcp.local -> Bedroom TV 2.0._airplay._tcp.local
        val serviceOffset = respBuf.size() // 12
        writeLabels("_airplay", "_tcp", "local")
        writeU16(MdnsDiscovery.TYPE_PTR); writeU16(0x0001); writeU32(4500)
        val instanceLabelBytes = "Bedroom TV 2.0".toByteArray(Charsets.UTF_8)
        writeU16(1 + instanceLabelBytes.size + 2)
        val instanceOffset = respBuf.size()
        respBuf.write(instanceLabelBytes.size)
        respBuf.write(instanceLabelBytes)
        writePtrPointer(serviceOffset) // compressed pointer to _airplay._tcp.local!

        // Additional 1: SRV Bedroom TV 2.0._airplay._tcp.local -> port 7000, bedroom-tv.local
        writePtrPointer(instanceOffset)
        writeU16(MdnsDiscovery.TYPE_SRV); writeU16(0x8001); writeU32(120)
        val hostBytes = ByteArrayOutputStream().apply {
            val h = "bedroom-tv".toByteArray(Charsets.UTF_8)
            val l = "local".toByteArray(Charsets.UTF_8)
            write(h.size); write(h); write(l.size); write(l); write(0)
        }.toByteArray()
        writeU16(6 + hostBytes.size)
        writeU16(0); writeU16(0); writeU16(7000)
        val hostOffset = respBuf.size()
        respBuf.write(hostBytes)

        // Additional 2: TXT Bedroom TV 2.0._airplay._tcp.local
        writePtrPointer(instanceOffset)
        writeU16(MdnsDiscovery.TYPE_TXT); writeU16(0x8001); writeU32(4500)
        val txtEntries = listOf("deviceid=AA:11:22:33:44:55", "features=0x4A7FFFF7,0x10040", "model=OLED55C3", "vv=2")
        val txtBytes = ByteArrayOutputStream().apply {
            for (e in txtEntries) {
                val b = e.toByteArray(Charsets.UTF_8)
                write(b.size); write(b)
            }
        }.toByteArray()
        writeU16(txtBytes.size)
        respBuf.write(txtBytes)

        // Additional 3: A bedroom-tv.local -> 192.168.0.42
        writePtrPointer(hostOffset)
        writeU16(MdnsDiscovery.TYPE_A); writeU16(0x8001); writeU32(120)
        writeU16(4)
        respBuf.write(byteArrayOf(192.toByte(), 168.toByte(), 0, 42))

        val parsed = MdnsDiscovery.parsePacket(respBuf.toByteArray())
        assertNotNull(parsed)
        val acc = MdnsDiscovery.Accumulator()
        val update = acc.ingest(parsed!!)
        assertEquals(1, update.targets.size)
        val tv = update.targets[0]
        assertEquals("raop:AA1122334455", tv.id)
        assertEquals("Bedroom TV 2.0", tv.name)
        assertEquals("192.168.0.42", tv.host)
        assertEquals(7000, tv.port)
        assertEquals("OLED55C3", tv.model)
        assertEquals("AA1122334455", tv.airplay?.macAddress)
        assertTrue(tv.airplay!!.requiresTransientPairing)
        assertTrue("Complete packet should not need follow-up queries", update.followUpQueries.isEmpty())

        // 3. Bare PTR without SRV/TXT should produce a follow-up SRV+TXT query.
        val barePtr = MdnsDiscovery.ParsedPacket(
            ptrs = listOf(
                MdnsDiscovery.PtrRecord(
                    listOf("_raop", "_tcp", "local"),
                    listOf("112233445566@Denon AVR-X1800H", "_raop", "_tcp", "local"),
                ),
            ),
            srvs = emptyList(),
            txts = emptyList(),
            addresses = emptyList(),
        )
        val bareUpdate = acc.ingest(barePtr)
        assertTrue(bareUpdate.targets.isEmpty())
        assertEquals(1, bareUpdate.followUpQueries.size)
    }

    @Test
    fun wakesStandbyTvViaWakeOnLanMagicPacketAndPersistsPerWifiCache() {
        // 1. Exact 102-byte Wake-on-LAN magic packet format (6x 0xFF + 16x MAC).
        val magic = WakeOnLan.buildMagicPacket("AA:BB:CC:DD:EE:FF")
        assertNotNull(magic)
        assertEquals(102, magic!!.size)
        for (i in 0 until 6) assertEquals(0xFF.toByte(), magic[i])
        val expectedMac = byteArrayOf(0xAA.toByte(), 0xBB.toByte(), 0xCC.toByte(), 0xDD.toByte(), 0xEE.toByte(), 0xFF.toByte())
        for (rep in 0 until 16) {
            assertArrayEquals(expectedMac, magic.copyOfRange(6 + rep * 6, 12 + rep * 6))
        }

        // 2. Sleeping TV refuses TCP until WoL magic packet arrives on UDP socket, then wakes and connects!
        val audioRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val controlRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val wolRx = DatagramSocket(0, InetAddress.getLoopbackAddress()).apply { soTimeout = 3_000 }
        val rtspPort = ServerSocket(0, 8, InetAddress.getLoopbackAddress()).use { it.localPort }
        val receivedWol = AtomicReference<ByteArray?>(null)
        val tvRtspServer = AtomicReference<ServerSocket?>(null)

        val wolThread = thread(isDaemon = true) {
            val buf = ByteArray(256)
            val pkt = DatagramPacket(buf, buf.size)
            runCatching { wolRx.receive(pkt) }.onSuccess {
                val data = buf.copyOf(pkt.length)
                receivedWol.set(data)
                if (data.contentEquals(magic)) {
                    val srv = ServerSocket().apply {
                        reuseAddress = true
                        bind(InetSocketAddress(InetAddress.getLoopbackAddress(), rtspPort))
                    }
                    tvRtspServer.set(srv)
                    thread(isDaemon = true) {
                        while (!srv.isClosed) {
                            val s = runCatching { srv.accept() }.getOrNull() ?: break
                            thread(isDaemon = true) {
                                s.use { client ->
                                    val inp = BufferedInputStream(client.getInputStream())
                                    val out = client.getOutputStream()
                                    while (true) {
                                        val req = readRtspRequest(inp) ?: break
                                        val cseq = req.headers["cseq"] ?: "1"
                                        val extra = when (req.method) {
                                            "SETUP" -> "Session: 7\r\nTransport: RTP/AVP/UDP;unicast;mode=record;server_port=${audioRx.localPort};control_port=${controlRx.localPort}\r\n"
                                            else -> ""
                                        }
                                        writeRtspResponse(out, 200, "OK", cseq, extraHeaders = extra)
                                        if (req.method == "TEARDOWN") break
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        try {
            val sleepingTv = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_NONE),
                model = "LG OLED Bedroom",
                raopPort = rtspPort,
                macAddress = "AABBCCDDEEFF",
            )
            val client = AirPlay(
                name = "Bedroom TV",
                host = "127.0.0.1",
                port = rtspPort,
                device = sleepingTv,
                wakeRetryDelayMs = 60L,
                wolPort = wolRx.localPort,
                wolAddress = InetAddress.getLoopbackAddress(),
            )
            try {
                runBlocking { client.connect() }
                assertNotNull("WoL magic packet must be sent for sleeping TV", receivedWol.get())
                assertArrayEquals(magic, receivedWol.get())
                assertEquals(RemoteState.PAUSED, client.status.value.state)
            } finally {
                client.close()
            }
        } finally {
            runCatching { wolRx.close() }
            runCatching { tvRtspServer.get()?.close() }
            runCatching { audioRx.close() }
            runCatching { controlRx.close() }
            wolThread.interrupt()
        }

        // 3. Per-Wi-Fi AirPlayDeviceCache saves and restores targets isolated by network key.
        val ctx = ApplicationProvider.getApplicationContext<android.content.Context>()
        val cachedTarget = CastTarget(
            id = "raop:AABBCCDDEEFF",
            name = "Bedroom TV",
            kind = CastTarget.Kind.AIRPLAY,
            host = "192.168.0.42",
            port = 5000,
            model = "OLED55C3",
            airplay = AirPlayDevice(
                codecs = setOf(AirPlayDevice.CODEC_ALAC, AirPlayDevice.CODEC_PCM),
                encryptionTypes = setOf(AirPlayDevice.ENCRYPTION_NONE),
                model = "OLED55C3",
                features = AirPlayDevice.FEATURE_TRANSIENT_PAIRING,
                protocolVersion = 2,
                hasRaopRecord = true,
                raopPort = 5000,
                airplayPort = 7000,
                macAddress = "AABBCCDDEEFF",
            ),
        )
        AirPlayDeviceCache.save(ctx, "gw=192.168.0.1|sub=192.168.0.0/24", cachedTarget)
        val homeDevices = AirPlayDeviceCache.load(ctx, "gw=192.168.0.1|sub=192.168.0.0/24")
        assertEquals(1, homeDevices.size)
        assertEquals("Bedroom TV", homeDevices[0].name)
        assertEquals(5000, homeDevices[0].port)
        assertEquals(5000, homeDevices[0].airplay?.raopPort)
        assertEquals("AABBCCDDEEFF", homeDevices[0].airplay?.macAddress)
        assertTrue(homeDevices[0].airplay!!.requiresTransientPairing)

        val officeDevices = AirPlayDeviceCache.load(ctx, "gw=10.0.0.1|sub=10.0.0.0/24")
        assertTrue("Different Wi-Fi network must not leak home AirPlay devices", officeDevices.isEmpty())
    }

    @Test
    fun surfacesClearErrorWithRtspStatusCodeAndSocketFailure() {
        // 1. RTSP status code & reason phrase are surfaced in AirPlayException.
        val server = ServerSocket(0, 8, InetAddress.getLoopbackAddress())
        val serverThread = thread(isDaemon = true) {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                sock.use { client ->
                    val inp = BufferedInputStream(client.getInputStream())
                    val out = client.getOutputStream()
                    while (true) {
                        val req = readRtspRequest(inp) ?: break
                        val cseq = req.headers["cseq"] ?: "1"
                        if (req.method == "OPTIONS") {
                            writeRtspResponse(out, 200, "OK", cseq)
                        } else {
                            writeRtspResponse(out, 500, "Internal Server Error", cseq)
                            break
                        }
                    }
                }
            }
        }

        try {
            val client = AirPlay("Living Room Mac", "127.0.0.1", server.localPort)
            try {
                runBlocking { client.connect() }
                fail("Expected AirPlayException for RTSP 500")
            } catch (e: AirPlayException) {
                assertEquals(500, e.statusCode)
                assertTrue("Error message should include 500: ${e.message}", "500" in e.message.orEmpty())
                assertTrue("Error message should include reason: ${e.message}", "Internal Server Error" in e.message.orEmpty())
            } finally {
                client.close()
            }
        } finally {
            runCatching { server.close() }
            serverThread.interrupt()
        }

        // 2. Socket refusal produces a readable AirPlayException (not silent failure).
        val closedPort = ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { it.localPort }
        val offlineClient = AirPlay("Offline Speaker", "127.0.0.1", closedPort)
        try {
            runBlocking { offlineClient.connect() }
            fail("Expected AirPlayException for refused connection")
        } catch (e: AirPlayException) {
            assertTrue("Error message should mention refused connection: ${e.message}", "refused" in e.message.orEmpty().lowercase(Locale.US))
        } finally {
            offlineClient.close()
        }
    }

    private fun writeRtspResponse(
        out: OutputStream,
        code: Int,
        reason: String,
        cseq: String,
        contentType: String? = null,
        body: ByteArray = ByteArray(0),
        extraHeaders: String = "",
    ) {
        val sb = StringBuilder()
        sb.append("RTSP/1.0 ").append(code).append(' ').append(reason).append("\r\n")
        sb.append("CSeq: ").append(cseq).append("\r\n")
        if (extraHeaders.isNotEmpty()) sb.append(extraHeaders)
        if (contentType != null) sb.append("Content-Type: ").append(contentType).append("\r\n")
        if (body.isNotEmpty()) sb.append("Content-Length: ").append(body.size).append("\r\n")
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(Charsets.UTF_8))
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private fun hexToBytes(hex: String): ByteArray {
        val clean = hex.replace(" ", "")
        return ByteArray(clean.length / 2) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    private data class MockRtspRequest(
        val method: String,
        val uri: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private fun readRtspRequest(inp: InputStream): MockRtspRequest? {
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

    private fun readLine(inp: InputStream): String? {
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
