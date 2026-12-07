package com.opentune.cast

import com.opentune.playback.dsp.Dither16
import com.opentune.playback.dsp.PcmTap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.floor

/**
 * Bridges ExoPlayer's audio thread ([PcmTap]) to the RAOP UDP sender thread.
 *
 * Normalises incoming float32 PCM (any channel count and sample rate — e.g.
 * YouTube 48 kHz or hi-res 96/192 kHz) to AirPlay's 44,100 Hz / 16-bit stereo
 * PCM using 4-point Catmull-Rom cubic interpolation and TPDF noise-shaped
 * dithering ([Dither16]), then writes into a bounded circular buffer without
 * ever blocking the audio thread.
 */
class AirPlayAudioPipeline(
    /** Ring capacity in stereo frames (~743 ms at 44.1 kHz). */
    private val capacityFrames: Int = DEFAULT_CAPACITY_FRAMES,
) : PcmTap {

    private val lock = Any()
    private val ring = ShortArray(capacityFrames * CHANNELS)
    private var readFrame = 0
    private var writeFrame = 0
    private var bufferedFrames = 0
    private val flushGeneration = AtomicInteger(0)

    // Producer-only state (only touched on the audio thread in onPcm).
    private var seenGeneration = 0
    private var lastRate = 0
    private var phase = 0.0
    private val histL = FloatArray(3)
    private val histR = FloatArray(3)
    private var srcL = FloatArray(0)
    private var srcR = FloatArray(0)
    private var outScratch = ShortArray(0)
    private var dither = Dither16(CHANNELS)

    override fun onPcm(samples: FloatArray, frameCount: Int, channels: Int, sampleRate: Int) {
        if (frameCount <= 0 || channels <= 0 || sampleRate <= 0) return
        val gen = flushGeneration.get()
        if (gen != seenGeneration || sampleRate != lastRate) {
            seenGeneration = gen
            lastRate = sampleRate
            phase = 0.0
            histL.fill(0f)
            histR.fill(0f)
            dither = Dither16(CHANNELS)
        }

        if (sampleRate == TARGET_RATE) {
            val neededShorts = frameCount * CHANNELS
            val out = ensureOutScratch(neededShorts)
            var dst = 0
            for (i in 0 until frameCount) {
                val l = leftAt(samples, i, channels)
                val r = rightAt(samples, i, channels)
                dither.nextFrame()
                out[dst++] = dither.encode(l.coerceIn(-1f, 1f), 0)
                out[dst++] = dither.encode(r.coerceIn(-1f, 1f), 1)
            }
            pushFrames(out, frameCount, gen)
            return
        }

        if (srcL.size < frameCount) {
            srcL = FloatArray(frameCount)
            srcR = FloatArray(frameCount)
        }
        for (i in 0 until frameCount) {
            srcL[i] = leftAt(samples, i, channels)
            srcR[i] = rightAt(samples, i, channels)
        }

        val step = sampleRate.toDouble() / TARGET_RATE.toDouble()
        val maxOutFrames = ((frameCount + 4) / step).toInt() + 4
        val out = ensureOutScratch(maxOutFrames * CHANNELS)
        var produced = 0
        val limit = frameCount - 2.0

        while (phase < limit) {
            val idx = floor(phase).toInt()
            val t = (phase - idx).toFloat()
            val l = catmullRom(sampleAt(histL, srcL, idx - 1), sampleAt(histL, srcL, idx), sampleAt(histL, srcL, idx + 1), sampleAt(histL, srcL, idx + 2), t)
            val r = catmullRom(sampleAt(histR, srcR, idx - 1), sampleAt(histR, srcR, idx), sampleAt(histR, srcR, idx + 1), sampleAt(histR, srcR, idx + 2), t)
            dither.nextFrame()
            val base = produced * CHANNELS
            out[base] = dither.encode(l.coerceIn(-1f, 1f), 0)
            out[base + 1] = dither.encode(r.coerceIn(-1f, 1f), 1)
            produced++
            phase += step
        }

        val h0L = sampleAt(histL, srcL, frameCount - 3)
        val h1L = sampleAt(histL, srcL, frameCount - 2)
        val h2L = sampleAt(histL, srcL, frameCount - 1)
        histL[0] = h0L; histL[1] = h1L; histL[2] = h2L

        val h0R = sampleAt(histR, srcR, frameCount - 3)
        val h1R = sampleAt(histR, srcR, frameCount - 2)
        val h2R = sampleAt(histR, srcR, frameCount - 1)
        histR[0] = h0R; histR[1] = h1R; histR[2] = h2R

        phase -= frameCount

        if (produced > 0) {
            pushFrames(out, produced, gen)
        }
    }

    /** Copies up to [frameCount] stereo frames into [dst], returning frames actually read. */
    fun readFrames(dst: ShortArray, frameCount: Int): Int = synchronized(lock) {
        val count = minOf(frameCount, bufferedFrames)
        if (count <= 0) return 0
        val first = minOf(count, capacityFrames - readFrame)
        System.arraycopy(ring, readFrame * CHANNELS, dst, 0, first * CHANNELS)
        val second = count - first
        if (second > 0) {
            System.arraycopy(ring, 0, dst, first * CHANNELS, second * CHANNELS)
        }
        readFrame = (readFrame + count) % capacityFrames
        bufferedFrames -= count
        count
    }

    /** Number of 44.1 kHz stereo frames currently queued for transmission. */
    fun availableFrames(): Int = synchronized(lock) { bufferedFrames }

    /** Discards queued audio immediately (on pause, seek, or track cut). */
    fun flush() {
        flushGeneration.incrementAndGet()
        synchronized(lock) {
            readFrame = 0
            writeFrame = 0
            bufferedFrames = 0
        }
    }

    private fun pushFrames(src: ShortArray, frameCount: Int, gen: Int) = synchronized(lock) {
        // Ignore stale audio if a flush happened while resampling this buffer.
        if (flushGeneration.get() != gen) return
        var startFrame = 0
        var remaining = frameCount
        if (remaining >= capacityFrames) {
            // Keep only the newest capacityFrames frames so latency stays bounded.
            startFrame = remaining - capacityFrames
            remaining = capacityFrames
            readFrame = 0
            writeFrame = 0
            bufferedFrames = 0
        } else {
            val overflow = bufferedFrames + remaining - capacityFrames
            if (overflow > 0) {
                readFrame = (readFrame + overflow) % capacityFrames
                bufferedFrames -= overflow
            }
        }
        val first = minOf(remaining, capacityFrames - writeFrame)
        System.arraycopy(src, startFrame * CHANNELS, ring, writeFrame * CHANNELS, first * CHANNELS)
        val second = remaining - first
        if (second > 0) {
            System.arraycopy(src, (startFrame + first) * CHANNELS, ring, 0, second * CHANNELS)
        }
        writeFrame = (writeFrame + remaining) % capacityFrames
        bufferedFrames += remaining
    }

    private fun ensureOutScratch(shorts: Int): ShortArray {
        if (outScratch.size < shorts) outScratch = ShortArray(shorts)
        return outScratch
    }

    private fun leftAt(samples: FloatArray, frameIndex: Int, channels: Int): Float {
        val base = frameIndex * channels
        return when (channels) {
            1, 2 -> samples[base]
            else -> samples[base] + samples[base + 2] * 0.7071f
        }
    }

    private fun rightAt(samples: FloatArray, frameIndex: Int, channels: Int): Float {
        val base = frameIndex * channels
        return when (channels) {
            1 -> samples[base]
            2 -> samples[base + 1]
            else -> samples[base + 1] + samples[base + 2] * 0.7071f
        }
    }

    private fun sampleAt(hist: FloatArray, cur: FloatArray, index: Int): Float =
        if (index < 0) hist[index + 3] else cur[index]

    private fun catmullRom(y0: Float, y1: Float, y2: Float, y3: Float, t: Float): Float {
        val a0 = -0.5f * y0 + 1.5f * y1 - 1.5f * y2 + 0.5f * y3
        val a1 = y0 - 2.5f * y1 + 2.0f * y2 - 0.5f * y3
        val a2 = -0.5f * y0 + 0.5f * y2
        return ((a0 * t + a1) * t + a2) * t + y1
    }

    companion object {
        const val TARGET_RATE = 44_100
        const val CHANNELS = 2
        const val DEFAULT_CAPACITY_FRAMES = 32_768
    }
}
