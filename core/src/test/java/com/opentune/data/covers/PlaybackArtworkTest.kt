package com.opentune.data.covers

import com.opentune.data.model.Song
import com.opentune.data.model.artworkAt
import com.opentune.data.model.highResArtwork
import com.opentune.data.model.highResArtworkCandidates
import com.opentune.data.model.highResArtworkFallback
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PlaybackArtworkTest {
    @Test fun laterMetadataCannotReplaceThePlayingCover() {
        var preferred: String? = null
        val art = PlaybackArtwork { preferred }
        val song = Song("one", "Song", "Artist", "https://images.test/cover=w120-h120")
        assertEquals("https://images.test/cover=w1200-h1200", art.choose(song))
        preferred = "https://images.test/other"
        assertEquals("https://images.test/cover=w1200-h1200", art.choose(song.copy(thumbnailUrl = "https://images.test/new")))
        art.choose(song.copy(videoId = "two"))
        assertEquals(preferred, art.choose(song))
    }

    @Test fun aSharperCoverForTheSameTrackReplacesTheFirstOnce() {
        val art = PlaybackArtwork { null }
        val song = Song("one", "Song", "Artist", "https://images.test/cover=w120-h120")
        assertEquals("https://images.test/cover=w1200-h1200", art.choose(song))
        val apple = "https://is1-ssl.mzstatic.com/image/thumb/Music/x.jpg/100x100bb.jpg"
        assertEquals("https://is1-ssl.mzstatic.com/image/thumb/Music/x.jpg/1200x1200bb.jpg", art.choose(song, apple))
        // Later metadata still can't move it.
        assertEquals("https://is1-ssl.mzstatic.com/image/thumb/Music/x.jpg/1200x1200bb.jpg", art.choose(song.copy(thumbnailUrl = "https://images.test/new")))
        // A downloaded song keeps the cover saved with it.
        val saved = PlaybackArtwork { "file:/saved-cover.jpg" }
        assertEquals("file:/saved-cover.jpg", saved.choose(song, apple))
    }

    @Test fun missingCoverAcceptsLaterMetadataForTheSameTrack() {
        val art = PlaybackArtwork { null }
        val song = Song("late", "Song", "Artist", null)
        assertEquals(null, art.choose(song))
        assertEquals("https://images.test/cover", art.choose(song.copy(thumbnailUrl = "https://images.test/cover")))
        assertEquals("https://images.test/cover", art.choose(song.copy(thumbnailUrl = "https://images.test/different")))
    }

    @Test fun eachImageHostIsResizedItsOwnWay() {
        assertEquals("https://is1-ssl.mzstatic.com/a.jpg/3000x3000bb.jpg", "https://is1-ssl.mzstatic.com/a.jpg/100x100bb.jpg".artworkAt(4000))
        assertEquals("https://cdn-images.dzcdn.net/images/cover/a/160x160-000000-80-0-0.jpg", "https://cdn-images.dzcdn.net/images/cover/a/1000x1000-000000-80-0-0.jpg".artworkAt(160))
        assertEquals("https://cdn-images.dzcdn.net/images/cover/a/1200x1200-000000-80-0-0.jpg", "https://cdn-images.dzcdn.net/images/cover/a/1000x1000-000000-80-0-0.jpg".artworkAt(2000))
        assertEquals("https://coverartarchive.org/release-group/g/front-250", "https://coverartarchive.org/release-group/g/front-1200".artworkAt(160))
        // A cover the archive has only at 500px isn't asked for at 1200.
        assertEquals("https://coverartarchive.org/release-group/g/front-500", "https://coverartarchive.org/release-group/g/front-500".artworkAt(1200))
        assertEquals("https://lh3.googleusercontent.com/abc=w1200-h1200", "https://lh3.googleusercontent.com/abc=s120".artworkAt(1200))
    }

    @Test fun highResArtworkUpgradesGoogleAndYtimgThumbnails() {
        assertEquals(
            "https://lh3.googleusercontent.com/abc=w1440-h1440-l95-rj",
            "https://lh3.googleusercontent.com/abc=w120-h120".highResArtwork(),
        )
        assertEquals(
            "https://lh3.googleusercontent.com/abc=w1440-h1440-l95-rj",
            "https://lh3.googleusercontent.com/abc=w226-h226-l90-rj".highResArtwork(),
        )
        assertEquals(
            "https://lh3.googleusercontent.com/abc=w1440-h1440-l95-rj",
            "https://lh3.googleusercontent.com/abc=s120".highResArtwork(),
        )
        assertEquals(
            "https://yt3.googleusercontent.com/abc=w1440-h1440-l95-rj",
            "https://yt3.googleusercontent.com/abc=s120-c-k-c0x00ffffff-no-rj".highResArtwork(),
        )
        assertEquals(
            "https://lh3.ggpht.com/abc=w1440-h1440-l95-rj",
            "https://lh3.ggpht.com/abc=w60-h60-p-l90-rj".highResArtwork(),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/default.jpg".highResArtwork(),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg".highResArtwork(),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg?sqp=-oaymwEc&rs=AOn4".highResArtwork(),
        )
        assertEquals(
            "https://ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
            "https://ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg".highResArtwork(),
        )
        assertEquals(
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg".highResArtworkFallback(),
        )
        assertNull("https://lh3.googleusercontent.com/abc=w1440-h1440-l95-rj".highResArtworkFallback())
        assertEquals(
            listOf(
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            ),
            "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg".highResArtworkCandidates(),
        )
        assertEquals(
            listOf("https://lh3.googleusercontent.com/abc=w1440-h1440-l95-rj"),
            "https://lh3.googleusercontent.com/abc=w120-h120-l90-rj".highResArtworkCandidates(),
        )
        // Query parameters on non-Google hosts must never be rewritten.
        assertEquals(
            "https://my.server/rest/getCoverArt?id=s120&size=600",
            "https://my.server/rest/getCoverArt?id=s120&size=600".highResArtwork(),
        )
    }

    @Test fun resolveHighResFallsBackToHqdefaultWhenMaxresMissing() = runBlocking {
        ArtworkUrls.clearCache()
        var probes = 0
        // Google URLs need no network probe.
        assertEquals(
            "https://lh3.googleusercontent.com/abc=w1440-h1440-l95-rj",
            ArtworkUrls.resolveHighRes("https://lh3.googleusercontent.com/abc=w120-h120") { probes++; true },
        )
        assertEquals(0, probes)

        // Reachable ytimg maxresdefault is returned and cached.
        val okUrl = "https://i.ytimg.com/vi/ok123456789/hqdefault.jpg"
        assertEquals(
            "https://i.ytimg.com/vi/ok123456789/maxresdefault.jpg",
            ArtworkUrls.resolveHighRes(okUrl) { probes++; true },
        )
        assertEquals(
            "https://i.ytimg.com/vi/ok123456789/maxresdefault.jpg",
            ArtworkUrls.resolveHighRes(okUrl) { probes++; false },
        )
        assertEquals(1, probes)

        // Missing ytimg maxresdefault (404) falls back to hqdefault and is cached.
        val oldUrl = "https://i.ytimg.com/vi/old12345678/mqdefault.jpg"
        assertEquals(
            "https://i.ytimg.com/vi/old12345678/hqdefault.jpg",
            ArtworkUrls.resolveHighRes(oldUrl) { probes++; false },
        )
        assertEquals(
            "https://i.ytimg.com/vi/old12345678/hqdefault.jpg",
            ArtworkUrls.resolveHighRes(oldUrl) { probes++; true },
        )
        assertEquals(2, probes)

        // Transient network error (null) falls back without poisoning the cache.
        val flakyUrl = "https://i.ytimg.com/vi/flaky123456/default.jpg"
        assertEquals(
            "https://i.ytimg.com/vi/flaky123456/hqdefault.jpg",
            ArtworkUrls.resolveHighRes(flakyUrl) { probes++; null },
        )
        assertEquals(
            "https://i.ytimg.com/vi/flaky123456/maxresdefault.jpg",
            ArtworkUrls.resolveHighRes(flakyUrl) { probes++; true },
        )
        assertEquals(4, probes)
    }

    @Test fun switchingTracksWithoutAResolvedCoverNeverShowsTheLastSongsCover() {
        val art = PlaybackArtwork { if (it.videoId == "one") "file:/saved-cover.jpg" else null }
        assertEquals("file:/saved-cover.jpg", art.choose(Song("one", "One", "Artist", null)))
        assertEquals("https://images.test/two", art.choose(Song("two", "Two", "Artist", "https://images.test/two")))
    }
}
