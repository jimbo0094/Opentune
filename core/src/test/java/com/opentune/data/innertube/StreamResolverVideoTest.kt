package com.opentune.data.innertube

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamResolverVideoTest {

    @Test fun filtersSquareAtvVideoAndPrefers1080pAvc1WithinBudget() {
        val response = Json.parseToJsonElement(
            """
            {
              "videoDetails": {"lengthSeconds": "210"},
              "streamingData": {
                "adaptiveFormats": [
                  {
                    "itag": 140,
                    "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                    "bitrate": 129000,
                    "url": "https://example.com/audio.m4a"
                  },
                  {
                    "itag": 313,
                    "mimeType": "video/webm; codecs=\"vp9\"",
                    "width": 1080,
                    "height": 1080,
                    "bitrate": 2400000,
                    "approxDurationMs": "210000",
                    "url": "https://example.com/square-atv.webm"
                  },
                  {
                    "itag": 271,
                    "mimeType": "video/webm; codecs=\"vp9\"",
                    "width": 2560,
                    "height": 1440,
                    "bitrate": 6500000,
                    "approxDurationMs": "210000",
                    "url": "https://example.com/1440p-vp9.webm"
                  },
                  {
                    "itag": 248,
                    "mimeType": "video/webm; codecs=\"vp9\"",
                    "width": 1920,
                    "height": 1080,
                    "bitrate": 3200000,
                    "approxDurationMs": "210000",
                    "url": "https://example.com/1080p-vp9.webm"
                  },
                  {
                    "itag": 137,
                    "mimeType": "video/mp4; codecs=\"avc1.640028\"",
                    "width": 1920,
                    "height": 1080,
                    "bitrate": 2900000,
                    "approxDurationMs": "210000",
                    "url": "https://example.com/1080p-avc1.mp4"
                  },
                  {
                    "itag": 136,
                    "mimeType": "video/mp4; codecs=\"avc1.4d401f\"",
                    "width": 1280,
                    "height": 720,
                    "bitrate": 1500000,
                    "approxDurationMs": "210000",
                    "url": "https://example.com/720p-avc1.mp4"
                  }
                ],
                "formats": [
                  {
                    "itag": 18,
                    "mimeType": "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"",
                    "width": 640,
                    "height": 360,
                    "bitrate": 500000,
                    "url": "https://example.com/360p-muxed.mp4"
                  }
                ]
              }
            }
            """.trimIndent(),
        ).jsonObject

        val candidates = StreamResolver.videoCandidates(response, maxHeight = 1080)
        // Square 1080x1080 ATV video art track must be excluded.
        assertTrue(candidates.none { it.width == 1080 && it.height == 1080 })
        // 1080p avc1 comes first, followed by 1080p vp9, 720p avc1, 360p muxed, and 1440p over-budget last.
        assertEquals(
            listOf(
                "https://example.com/1080p-avc1.mp4",
                "https://example.com/1080p-vp9.webm",
                "https://example.com/720p-avc1.mp4",
                "https://example.com/360p-muxed.mp4",
                "https://example.com/1440p-vp9.webm",
            ),
            candidates.map { it.url },
        )
        assertEquals(210_000L, candidates.first { it.height == 360 }.durationMs)
    }

    @Test fun returnsEmptyWhenOnlySquareVideoExists() {
        val response = Json.parseToJsonElement(
            """
            {
              "streamingData": {
                "adaptiveFormats": [
                  {
                    "itag": 137,
                    "mimeType": "video/mp4; codecs=\"avc1.640028\"",
                    "width": 1080,
                    "height": 1080,
                    "bitrate": 2100000,
                    "url": "https://example.com/atv-art-track.mp4"
                  }
                ]
              }
            }
            """.trimIndent(),
        ).jsonObject

        assertTrue(StreamResolver.videoCandidates(response, maxHeight = 1080).isEmpty())
    }
}
