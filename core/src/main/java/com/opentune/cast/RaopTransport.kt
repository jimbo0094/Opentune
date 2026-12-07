package com.opentune.cast

import android.os.Process
import com.opentune.data.DebugLog as Log
import java.math.BigInteger
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.SocketException
import java.security.KeyFactory
import java.security.SecureRandom
import java.security.spec.RSAPublicKeySpec
import java.util.Base64
import java.util.concurrent.locks.LockSupport
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

enum class RaopCodec { ALAC, PCM }

/**
 * Uncompressed ALAC escape-mode encoder and L16 PCM encoder for RAOP audio packets.
 *
 * Uncompressed ALAC (3-byte header + raw big-endian 16-bit stereo samples + 3-bit END tag)
 * is accepted by virtually every AirPlay/RAOP receiver with lossless fidelity and minimal CPU.
 */
object RaopAudioEncoder {
    const val FRAMES_PER_PACKET = 352
    /** 23 header bits + 352 * 32 sample bits + 3 end bits = 11,290 bits = 1,412 bytes. */
    const val ALAC_UNCOMPRESSED_352_BYTES = 1412
    const val L16_352_BYTES = FRAMES_PER_PACKET * 4

    /** Encodes interleaved stereo 16-bit PCM into an uncompressed ALAC frame inside [out]. */
    fun encodeAlacUncompressed(pcm: ShortArray, frameCount: Int, out: ByteArray): Int {
        val writer = BitWriter(out)
        val hasSize = frameCount != FRAMES_PER_PACKET
        writer.writeBits(1, 3) // ID_CPE (stereo channel pair)
        writer.writeBits(0, 4) // element instance tag
        writer.writeBits(0, 12) // unused header bits
        writer.writeBits(if (hasSize) 1 else 0, 1) // hasSize
        writer.writeBits(0, 2) // unused/wasted bytes (0 for 16-bit)
        writer.writeBits(1, 1) // escapeFlag / isNotCompressed
        if (hasSize) {
            writer.writeBits(frameCount, 32)
        }
        val shorts = frameCount * 2
        var i = 0
        while (i < shorts) {
            writer.writeBits(pcm[i].toInt() and 0xFFFF, 16)
            writer.writeBits(pcm[i + 1].toInt() and 0xFFFF, 16)
            i += 2
        }
        writer.writeBits(7, 3) // ID_END
        return writer.finish()
    }

    /** Encodes interleaved stereo 16-bit PCM as big-endian L16 bytes inside [out]. */
    fun encodeL16(pcm: ShortArray, frameCount: Int, out: ByteArray): Int {
        var dst = 0
        val shorts = frameCount * 2
        for (i in 0 until shorts) {
            val s = pcm[i].toInt()
            out[dst++] = (s ushr 8).toByte()
            out[dst++] = (s and 0xFF).toByte()
        }
        return dst
    }

    private class BitWriter(private val out: ByteArray) {
        private var bytePos = 0
        private var bitBuf = 0L
        private var bitCount = 0

        fun writeBits(value: Int, bits: Int) {
            val mask = if (bits == 32) 0xFFFF_FFFFL else (1L shl bits) - 1L
            bitBuf = (bitBuf shl bits) or (value.toLong() and mask)
            bitCount += bits
            while (bitCount >= 8) {
                bitCount -= 8
                out[bytePos++] = ((bitBuf ushr bitCount) and 0xFFL).toByte()
            }
        }

        fun finish(): Int {
            if (bitCount > 0) {
                out[bytePos++] = ((bitBuf shl (8 - bitCount)) and 0xFFL).toByte()
                bitCount = 0
            }
            return bytePos
        }
    }
}

/**
 * Optional RAOP v1 RSA-OAEP + AES-128-CBC encryption (`et=1`).
 * Each RTP audio payload encrypts complete 16-byte blocks with a fresh IV;
 * trailing bytes (< 16) stay unencrypted per the RAOP specification.
 */
class RaopCrypto {
    private val aesKey = ByteArray(16)
    private val aesIv = ByteArray(16)
    private val keySpec: SecretKeySpec
    private val ivSpec: IvParameterSpec
    private val cipher: Cipher

    init {
        val random = SecureRandom()
        random.nextBytes(aesKey)
        random.nextBytes(aesIv)
        keySpec = SecretKeySpec(aesKey, "AES")
        ivSpec = IvParameterSpec(aesIv)
        cipher = Cipher.getInstance("AES/CBC/NoPadding")
    }

    /** Base64 (no padding) RSA-OAEP encrypted AES key for SDP `a=rsaaeskey`. */
    fun rsaAesKeyBase64(): String {
        val modBytes = Base64.getDecoder().decode(AIRPORT_RSA_MODULUS_B64)
        val pubSpec = RSAPublicKeySpec(BigInteger(1, modBytes), BigInteger.valueOf(65537L))
        val pubKey = KeyFactory.getInstance("RSA").generatePublic(pubSpec)
        val rsa = Cipher.getInstance("RSA/ECB/OAEPWithSHA-1AndMGF1Padding")
        rsa.init(Cipher.ENCRYPT_MODE, pubKey)
        return Base64.getEncoder().withoutPadding().encodeToString(rsa.doFinal(aesKey))
    }

    /** Base64 (no padding) AES IV for SDP `a=aesiv`. */
    fun aesIvBase64(): String =
        Base64.getEncoder().withoutPadding().encodeToString(aesIv)

    /** Encrypts the full 16-byte blocks of [buf] in `[offset, offset + length)` in place. */
    fun encryptAudioInPlace(buf: ByteArray, offset: Int, length: Int) {
        val blockBytes = length and 0x7FFF_FFF0
        if (blockBytes <= 0) return
        cipher.init(Cipher.ENCRYPT_MODE, keySpec, ivSpec)
        cipher.doFinal(buf, offset, blockBytes, buf, offset)
    }

    companion object {
        // Standard public AirPort Express / RAOP v1 2048-bit RSA modulus.
        private const val AIRPORT_RSA_MODULUS_B64 =
            "59dE8qLieItsH1WgjrcFRKj6eUWqi+bGLOX1HL3U3GhC/j0Qg90u3sG/1CUtwC" +
                "5vOYvfDmFI6oSFXi5ELabWJmT2dKHzBJKa3k9ok+8t9ucRqMd6DZHJ2YCCLlDR" +
                "KSKv6kDqnw4UwPdpOMXziC/AMj3Z/lUVX1G7WSHCAWKf1zNS1eLvqr+boEjXuB" +
                "OitnZ/bDzPHrTOZz0Dew0uowxf/+sG+NCK3eQJVxqcaJ/vEHKIVd2M+5qL71yJ" +
                "Q+87X6oV3eaYvt3zWZYD6z5vYTcrtij2VZ9Zmni/UAaHqn9JdsBWLUEpVviYnh" +
                "imNVvYFZeCXg/IdTQ+x4IRdiXNv5hEew=="
    }
}

/**
 * UDP media plane for a RAOP session:
 * - Audio RTP sender (44.1 kHz, 352 frames/packet, paced monotonically)
 * - Control socket (periodic RTCP Sync + answering Retransmit requests from a 512-packet ring)
 * - Timing socket (answering receiver NTP Timing requests)
 */
class RaopTransport(
    private val pipeline: AirPlayAudioPipeline,
    private val codec: RaopCodec,
    private val crypto: RaopCrypto?,
    initialSeq: Int,
    initialRtpTime: Long,
    private val ssrc: Int,
) {
    val audioSocket = DatagramSocket()
    val controlSocket = DatagramSocket()
    val timingSocket = DatagramSocket()

    val localControlPort: Int get() = controlSocket.localPort
    val localTimingPort: Int get() = timingSocket.localPort

    private val stateLock = Any()
    private val retransmitRing = Array<ByteArray?>(RETRANSMIT_SLOTS) { null }
    private val retransmitSeqs = IntArray(RETRANSMIT_SLOTS) { -1 }

    // Monotonic NTP anchor so clock never jumps backward during a session.
    private val anchorEpochMs = System.currentTimeMillis()
    private val anchorMonoNs = System.nanoTime()

    @Volatile private var running = false
    @Volatile private var paused = true
    @Volatile private var seq = initialSeq and 0xFFFF
    @Volatile private var rtpTime = initialRtpTime and 0xFFFF_FFFFL
    @Volatile private var firstAudioPacket = true
    @Volatile private var firstSync = true
    @Volatile private var nextPacketDeadlineNs = 0L

    private var remoteAddress: InetAddress? = null
    private var serverPort = 0
    private var remoteControlPort = 0
    private var remoteTimingPort = 0
    private var audioLatencyFrames = DEFAULT_AUDIO_LATENCY_FRAMES

    private var audioThread: Thread? = null
    private var controlThread: Thread? = null
    private var timingThread: Thread? = null

    /** Starts the NTP timing responder early so receiver clock probes during SETUP/RECORD are answered immediately. */
    fun startTiming() {
        if (timingThread != null) return
        running = true
        timingThread = Thread(::timingLoop, "raop-timing").apply { isDaemon = true; start() }
    }

    fun start(
        address: InetAddress,
        serverPort: Int,
        remoteControlPort: Int,
        audioLatencyFrames: Int,
        startPlaying: Boolean,
        remoteTimingPort: Int = 0,
    ) {
        this.remoteAddress = address
        this.serverPort = serverPort
        this.remoteControlPort = remoteControlPort
        this.remoteTimingPort = remoteTimingPort
        this.audioLatencyFrames = audioLatencyFrames.coerceAtLeast(0)
        this.paused = !startPlaying
        this.running = true

        if (timingThread == null) {
            timingThread = Thread(::timingLoop, "raop-timing").apply { isDaemon = true; start() }
        }
        if (controlThread == null) {
            controlThread = Thread(::controlLoop, "raop-control").apply { isDaemon = true; start() }
        }
        if (audioThread == null) {
            audioThread = Thread(::audioLoop, "raop-audio").apply { isDaemon = true; start() }
        }
    }

    fun setPlaying(playing: Boolean) {
        paused = !playing
        if (playing) {
            nextPacketDeadlineNs = 0L
        }
    }

    /** Flushes queued audio and returns `(nextSeq, nextRtpTime)` for RTSP `FLUSH`. */
    fun flush(): Pair<Int, Long> = synchronized(stateLock) {
        pipeline.flush()
        retransmitRing.fill(null)
        retransmitSeqs.fill(-1)
        firstAudioPacket = true
        firstSync = true
        nextPacketDeadlineNs = 0L
        seq to rtpTime
    }

    fun currentSeq(): Int = seq

    fun currentRtpTime(): Long = rtpTime

    fun close() {
        running = false
        paused = true
        runCatching { audioSocket.close() }
        runCatching { controlSocket.close() }
        runCatching { timingSocket.close() }
        audioThread?.interrupt()
        controlThread?.interrupt()
        timingThread?.interrupt()
        audioThread = null
        controlThread = null
        timingThread = null
    }

    private fun audioLoop() {
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
        val pcmBuf = ShortArray(RaopAudioEncoder.FRAMES_PER_PACKET * 2)
        val packetBuf = ByteArray(RTP_HEADER_BYTES + RaopAudioEncoder.ALAC_UNCOMPRESSED_352_BYTES + 16)
        val payloadBuf = ByteArray(RaopAudioEncoder.ALAC_UNCOMPRESSED_352_BYTES + 16)
        var packetsSinceSync = SYNC_INTERVAL_PACKETS

        while (running) {
            if (paused) {
                nextPacketDeadlineNs = 0L
                try {
                    Thread.sleep(10)
                } catch (_: InterruptedException) {
                    if (!running) break
                }
                continue
            }

            if (pipeline.availableFrames() < RaopAudioEncoder.FRAMES_PER_PACKET) {
                try {
                    Thread.sleep(2)
                } catch (_: InterruptedException) {
                    if (!running) break
                }
                continue
            }

            val frames = pipeline.readFrames(pcmBuf, RaopAudioEncoder.FRAMES_PER_PACKET)
            if (frames <= 0) continue

            val payloadLen = when (codec) {
                RaopCodec.ALAC -> RaopAudioEncoder.encodeAlacUncompressed(pcmBuf, frames, payloadBuf)
                RaopCodec.PCM -> RaopAudioEncoder.encodeL16(pcmBuf, frames, payloadBuf)
            }
            crypto?.encryptAudioInPlace(payloadBuf, 0, payloadLen)

            val packetSeq: Int
            val packetRtp: Long
            val isFirst: Boolean
            val sendSyncNow: Boolean
            val syncIsFirst: Boolean

            synchronized(stateLock) {
                packetSeq = seq
                packetRtp = rtpTime
                isFirst = firstAudioPacket
                firstAudioPacket = false
                seq = (seq + 1) and 0xFFFF
                rtpTime = (rtpTime + frames) and 0xFFFF_FFFFL

                syncIsFirst = firstSync
                sendSyncNow = syncIsFirst || packetsSinceSync >= SYNC_INTERVAL_PACKETS
                if (sendSyncNow) {
                    firstSync = false
                    packetsSinceSync = 0
                } else {
                    packetsSinceSync++
                }
            }

            if (sendSyncNow) {
                sendSync(packetRtp, syncIsFirst)
            }

            val totalLen = RTP_HEADER_BYTES + payloadLen
            packetBuf[0] = 0x80.toByte()
            packetBuf[1] = (if (isFirst) 0xE0 else 0x60).toByte()
            writeShortBE(packetBuf, 2, packetSeq)
            writeIntBE(packetBuf, 4, packetRtp.toInt())
            writeIntBE(packetBuf, 8, ssrc)
            System.arraycopy(payloadBuf, 0, packetBuf, RTP_HEADER_BYTES, payloadLen)

            val copy = packetBuf.copyOf(totalLen)
            synchronized(stateLock) {
                val slot = packetSeq and (RETRANSMIT_SLOTS - 1)
                retransmitRing[slot] = copy
                retransmitSeqs[slot] = packetSeq
            }

            val addr = remoteAddress ?: break
            runCatching {
                audioSocket.send(DatagramPacket(copy, totalLen, addr, serverPort))
            }.onFailure { if (running) Log.w(TAG, "RTP audio send failed", it) }

            val now = System.nanoTime()
            if (nextPacketDeadlineNs == 0L) {
                nextPacketDeadlineNs = now + PACKET_INTERVAL_NS
            } else {
                nextPacketDeadlineNs += PACKET_INTERVAL_NS
                val waitNs = nextPacketDeadlineNs - now
                when {
                    // Gently speed up if the ring buffer is filling up behind real time.
                    pipeline.availableFrames() > RaopAudioEncoder.FRAMES_PER_PACKET * 12 -> {
                        nextPacketDeadlineNs = now
                    }
                    waitNs > 600_000L -> LockSupport.parkNanos(waitNs - 300_000L)
                    waitNs < -50_000_000L -> nextPacketDeadlineNs = now
                }
            }
        }
    }

    private fun sendSync(nextRtpTime: Long, isFirst: Boolean) {
        val addr = remoteAddress ?: return
        if (remoteControlPort <= 0) return
        val buf = ByteArray(20)
        buf[0] = (if (isFirst) 0x90 else 0x80).toByte()
        buf[1] = 0xD4.toByte()
        buf[2] = 0x00
        buf[3] = 0x07
        val currentRtp = (nextRtpTime - audioLatencyFrames) and 0xFFFF_FFFFL
        writeIntBE(buf, 4, currentRtp.toInt())
        writeNtpNow(buf, 8)
        writeIntBE(buf, 16, nextRtpTime.toInt())
        runCatching {
            controlSocket.send(DatagramPacket(buf, buf.size, addr, remoteControlPort))
        }.onFailure { if (running) Log.w(TAG, "RTCP sync send failed", it) }
    }

    private fun controlLoop() {
        val buf = ByteArray(128)
        while (running) {
            val packet = DatagramPacket(buf, buf.size)
            try {
                controlSocket.receive(packet)
            } catch (_: SocketException) {
                break
            } catch (e: Exception) {
                if (running) Log.w(TAG, "Control socket receive error", e)
                continue
            }
            if (packet.length < 8) continue
            val pt = buf[1].toInt() and 0x7F
            if (pt != PT_RETRANSMIT_REQUEST) continue

            val missedSeq = ((buf[4].toInt() and 0xFF) shl 8) or (buf[5].toInt() and 0xFF)
            val count = (((buf[6].toInt() and 0xFF) shl 8) or (buf[7].toInt() and 0xFF)).coerceAtMost(64)
            for (i in 0 until count) {
                val targetSeq = (missedSeq + i) and 0xFFFF
                val cached = synchronized(stateLock) {
                    val slot = targetSeq and (RETRANSMIT_SLOTS - 1)
                    if (retransmitSeqs[slot] == targetSeq) retransmitRing[slot] else null
                } ?: continue
                val response = ByteArray(4 + cached.size)
                response[0] = 0x80.toByte()
                response[1] = 0xD6.toByte() // M=1, PT=0x56 retransmit response
                response[2] = 0x00
                response[3] = 0x01
                System.arraycopy(cached, 0, response, 4, cached.size)
                runCatching {
                    controlSocket.send(DatagramPacket(response, response.size, packet.address, packet.port))
                }
            }
        }
    }

    private fun timingLoop() {
        val buf = ByteArray(64)
        val resp = ByteArray(32)
        while (running) {
            val packet = DatagramPacket(buf, buf.size)
            try {
                timingSocket.receive(packet)
            } catch (_: SocketException) {
                break
            } catch (e: Exception) {
                if (running) Log.w(TAG, "Timing socket receive error", e)
                continue
            }
            if (packet.length < 32) continue
            val pt = buf[1].toInt() and 0x7F
            if (pt != PT_TIMING_REQUEST) continue

            resp.fill(0)
            resp[0] = 0x80.toByte()
            resp[1] = 0xD3.toByte() // M=1, PT=0x53 timing response
            resp[2] = 0x00
            resp[3] = 0x07
            // Copy originate timestamp (T1) from request bytes 24..31 into response bytes 8..15.
            System.arraycopy(buf, 24, resp, 8, 8)
            // Receive timestamp (T2) and transmit timestamp (T3).
            writeNtpNow(resp, 16)
            writeNtpNow(resp, 24)
            runCatching {
                timingSocket.send(DatagramPacket(resp, resp.size, packet.address, packet.port))
            }
        }
    }

    private fun writeNtpNow(buf: ByteArray, offset: Int) {
        val elapsedNs = (System.nanoTime() - anchorMonoNs).coerceAtLeast(0L)
        val elapsedMs = elapsedNs / 1_000_000L
        val subMsNs = elapsedNs % 1_000_000L
        val nowMs = anchorEpochMs + elapsedMs
        val seconds = (nowMs / 1_000L) + NTP_EPOCH_OFFSET
        val remNs = (nowMs % 1_000L) * 1_000_000L + subMsNs
        val fraction = (remNs shl 32) / 1_000_000_000L
        writeIntBE(buf, offset, seconds.toInt())
        writeIntBE(buf, offset + 4, fraction.toInt())
    }

    companion object {
        private const val TAG = "RaopTransport"
        private const val RTP_HEADER_BYTES = 12
        private const val RETRANSMIT_SLOTS = 512
        private const val SYNC_INTERVAL_PACKETS = 125
        private const val DEFAULT_AUDIO_LATENCY_FRAMES = 88_200
        private const val PACKET_INTERVAL_NS = 7_981_859L // 352 / 44100 s
        private const val NTP_EPOCH_OFFSET = 2_208_988_800L
        private const val PT_TIMING_REQUEST = 0x52
        private const val PT_RETRANSMIT_REQUEST = 0x55

        internal fun writeShortBE(buf: ByteArray, offset: Int, value: Int) {
            buf[offset] = ((value ushr 8) and 0xFF).toByte()
            buf[offset + 1] = (value and 0xFF).toByte()
        }

        internal fun writeIntBE(buf: ByteArray, offset: Int, value: Int) {
            buf[offset] = ((value ushr 24) and 0xFF).toByte()
            buf[offset + 1] = ((value ushr 16) and 0xFF).toByte()
            buf[offset + 2] = ((value ushr 8) and 0xFF).toByte()
            buf[offset + 3] = (value and 0xFF).toByte()
        }
    }
}
