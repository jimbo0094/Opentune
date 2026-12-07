package com.opentune.playback

import android.app.Application
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.test.core.app.ApplicationProvider
import com.opentune.data.library.LibraryStore
import com.opentune.data.model.Song
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@UnstableApi
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class CarLibraryTest {
    private val context: Application = ApplicationProvider.getApplicationContext()
    private val car = CarLibrary(context)
    private val songs = listOf(
        Song("aaaaaaaaaa1", "First", "One", "https://lh3.googleusercontent.com/a=w60-h60"),
        Song("bbbbbbbbbb2", "Second", "Two", null),
        Song("cccccccccc3", "Third", "Three", null),
    )

    @Before
    fun likeSongs() {
        LibraryStore.init(context)
        // setLiked puts each newest first, so like in reverse to keep the order.
        songs.reversed().forEach { LibraryStore.setLiked(it, true) }
    }

    @Test
    fun rootHasHomeRecentAndLibrary() = runBlocking {
        val tabs = car.children(CarLibrary.ROOT, null)
        assertEquals(listOf(CarLibrary.HOME, CarLibrary.RECENT, CarLibrary.LIBRARY), tabs.map { it.mediaId })
        assertTrue(tabs.all { it.mediaMetadata.isBrowsable == true && it.mediaMetadata.isPlayable == false })
    }

    @Test
    fun libraryOpensLiked() = runBlocking {
        val library = car.children(CarLibrary.LIBRARY, null)
        assertEquals(CarLibrary.LIKED, library.first().mediaId)
        val liked = car.children(CarLibrary.LIKED, null)
        assertEquals(songs.map { "${CarLibrary.LIKED}|${it.videoId}" }, liked.map { it.mediaId })
        assertTrue(liked.all { it.mediaMetadata.isPlayable == true })
        // Artwork goes through the app's content provider at max resolution, which Android Auto can read.
        val artUri = liked.first().mediaMetadata.artworkUri
        assertEquals("content", artUri?.scheme)
        assertEquals("https://lh3.googleusercontent.com/a=w1440-h1440-l95-rj", artUri?.getQueryParameter("u"))
    }

    @Test
    fun tappingASongQueuesItsListFromThere() = runBlocking {
        val tapped = car.children(CarLibrary.LIKED, null)[1]
        val queue = car.resolve(listOf(tapped), 0, 0L)
        assertEquals(songs.map { it.videoId }, queue.mediaItems.map { it.mediaId })
        assertEquals(1, queue.startIndex)
        // Plain queue items, as the app's own player builds them, with upgraded artworkUri.
        assertEquals("opentune", queue.mediaItems[1].localConfiguration?.uri?.scheme)
        assertEquals("https://lh3.googleusercontent.com/a=w1440-h1440-l95-rj", queue.mediaItems[0].mediaMetadata.artworkUri?.toString())
        assertEquals("https://lh3.googleusercontent.com/a=w60-h60", queue.mediaItems[0].toSong().thumbnailUrl)
    }

    @Test
    fun mediaItemAndCarArtworkUpgradeLowResThumbnails() {
        val ytmSong = Song("ytm12345678", "Track", "Artist", "https://lh3.googleusercontent.com/cover=w120-h120-l90-rj")
        val ytmItem = ytmSong.toMediaItem()
        assertEquals(
            "https://lh3.googleusercontent.com/cover=w1440-h1440-l95-rj",
            ytmItem.mediaMetadata.artworkUri?.toString(),
        )
        assertEquals(ytmSong.thumbnailUrl, ytmItem.toSong().thumbnailUrl)

        val ytimgSong = Song("vid12345678", "Video", "Channel", "https://i.ytimg.com/vi/vid12345678/hqdefault.jpg")
        val ytimgItem = ytimgSong.toMediaItem()
        assertEquals(
            "https://i.ytimg.com/vi/vid12345678/maxresdefault.jpg",
            ytimgItem.mediaMetadata.artworkUri?.toString(),
        )
        assertEquals(
            "https://i.ytimg.com/vi/vid12345678/maxresdefault.jpg",
            CarArtwork.uriFor(context, ytimgSong.videoId, ytimgSong.thumbnailUrl)?.getQueryParameter("u"),
        )
    }

    @Test
    fun appItemsPassThroughWithTheirUri() = runBlocking {
        val fromApp = MediaItem.Builder().setMediaId(songs[0].videoId)
            .setMediaMetadata(MediaMetadata.Builder().setTitle("First").build()).build()
        val queue = car.resolve(listOf(fromApp, fromApp), 1, 5_000L)
        assertEquals(listOf(songs[0].videoId, songs[0].videoId), queue.mediaItems.map { it.mediaId })
        assertEquals(1, queue.startIndex)
        assertEquals(5_000L, queue.startPositionMs)
        assertEquals("opentune", queue.mediaItems[0].localConfiguration?.uri?.scheme)
    }

    @Test
    fun blankVoiceRequestPlaysLikedWithoutHistory() = runBlocking {
        val spoken = MediaItem.Builder()
            .setRequestMetadata(MediaItem.RequestMetadata.Builder().setSearchQuery("").build())
            .build()
        val queue = car.resolve(listOf(spoken), 0, 0L)
        assertEquals(songs.map { it.videoId }.toSet(), queue.mediaItems.map { it.mediaId }.toSet())
    }
}
