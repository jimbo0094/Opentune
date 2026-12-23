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

    @Test
    fun homeUsesAddonShelvesOrderAndInvalidatesOnPrefsChange() = runBlocking {
        com.opentune.data.addons.AddonStore.init(context)
        val firstBatch = listOf(
            com.opentune.data.addons.AddonHomeShelfContent(
                key = "spotify:made_for_you",
                addonId = "spotify",
                addonName = "Spotify",
                title = "Made For Jimmy",
                playlists = listOf(
                    com.opentune.data.addons.AddonPlaylist(id = "daily1", title = "Daily Mix 1", author = "Spotify", trackCount = 50),
                ),
            ),
            com.opentune.data.addons.AddonHomeShelfContent(
                key = "youtube:quick_picks",
                addonId = "youtube",
                addonName = "YouTube Music",
                title = "Quick picks",
                songs = listOf(
                    Song("addon:youtube:yt1", "Song A", "Artist A", null),
                    Song("addon:youtube:yt2", "Song B", "Artist B", null),
                ),
            ),
        )
        var calls = 0
        var active = firstBatch
        val addonCar = CarLibrary(
            context = context,
            fetchHomeShelves = {
                calls++
                active
            },
            fetchLibraryPlaylists = { emptyList() },
        )

        val items = addonCar.children(CarLibrary.HOME, null)
        assertEquals(1, calls)
        assertEquals(
            listOf("collection:addon:spotify:daily1", "home:1|addon:youtube:yt1", "home:1|addon:youtube:yt2"),
            items.map { it.mediaId },
        )
        assertEquals(
            listOf("Made For Jimmy", "Quick picks", "Quick picks"),
            items.map { it.mediaMetadata.extras?.getString(androidx.media3.session.MediaConstants.EXTRAS_KEY_CONTENT_STYLE_GROUP_TITLE) },
        )

        // Tapping an add-on song on Home queues the full shelf starting at that track.
        val queue = addonCar.resolve(listOf(items[2]), 0, 0L)
        assertEquals(listOf("addon:youtube:yt1", "addon:youtube:yt2"), queue.mediaItems.map { it.mediaId })
        assertEquals(1, queue.startIndex)

        // Second call within TTL uses cache.
        addonCar.children(CarLibrary.HOME, null)
        assertEquals(1, calls)

        // Reordering/toggling a shelf invalidates the cache immediately.
        active = firstBatch.reversed()
        com.opentune.data.addons.AddonHomeShelves.setEnabled("spotify:made_for_you", false)
        val updated = addonCar.children(CarLibrary.HOME, null)
        assertEquals(2, calls)
        assertEquals("Quick picks", updated.first().mediaMetadata.extras?.getString(androidx.media3.session.MediaConstants.EXTRAS_KEY_CONTENT_STYLE_GROUP_TITLE))
        // Clean up global prefs so other tests stay isolated.
        com.opentune.data.addons.AddonHomeShelves.setEnabled("spotify:made_for_you", true)
    }

    @Test
    fun libraryListsAddonPlaylistsInSyncedOrderGroupedByAddon() = runBlocking {
        val spotify = com.opentune.data.addons.AudioAddon(
            key = "spotify",
            base = "https://spotify.example.com",
            manifest = com.opentune.data.addons.AddonManifest(id = "spotify", name = "Spotify", version = "1.0.0", protocolVersion = 2),
        )
        val youtube = com.opentune.data.addons.AudioAddon(
            key = "youtube",
            base = "https://youtube.example.com",
            manifest = com.opentune.data.addons.AddonManifest(id = "youtube", name = "YouTube Music", version = "1.0.0", protocolVersion = 2),
        )
        val addonCar = CarLibrary(
            context = context,
            fetchHomeShelves = { emptyList() },
            fetchLibraryPlaylists = {
                listOf(
                    spotify to com.opentune.data.addons.AddonPlaylist(id = "sp1", title = "Roadtrip", author = "Jimmy", trackCount = 24),
                    youtube to com.opentune.data.addons.AddonPlaylist(id = "likes", title = "Liked Songs", author = "YouTube Music"),
                )
            },
        )

        val library = addonCar.children(CarLibrary.LIBRARY, null)
        val addonFolders = library.filter { it.mediaId.startsWith("collection:addon:") }
        assertEquals(listOf("collection:addon:spotify:sp1", "collection:addon:youtube:likes"), addonFolders.map { it.mediaId })
        assertEquals(
            listOf("Spotify", "YouTube Music"),
            addonFolders.map { it.mediaMetadata.extras?.getString(androidx.media3.session.MediaConstants.EXTRAS_KEY_CONTENT_STYLE_GROUP_TITLE) },
        )
    }

    @Test
    fun carArtworkRegistersAddonUrlsAndRejectsUnsafeTargets() {
        val dailyMix = "https://pickasso.spotifycdn.com/image/ab67c0de0000deef/daily1"
        val soundcloud = "https://i1.sndcdn.com/artworks-000123-large.jpg"
        val ytLikes = "https://www.gstatic.com/youtube/media/ytm/images/pbg/liked-music-@576.png"

        val dailyUri = CarArtwork.uriFor(context, null, dailyMix)
        val scUri = CarArtwork.uriFor(context, null, soundcloud)
        assertEquals(dailyMix, dailyUri?.getQueryParameter("u"))
        assertEquals(soundcloud, scUri?.getQueryParameter("u"))

        assertTrue(ArtworkProvider.canFetchUrl(dailyMix) { true })
        assertTrue(ArtworkProvider.canFetchUrl(soundcloud) { true })
        assertTrue(ArtworkProvider.canFetchUrl(ytLikes) { false }) // known static CDN host
        assertTrue(!ArtworkProvider.canFetchUrl("https://evil.example.com/unregistered.jpg") { true })
        assertTrue(!ArtworkProvider.canFetchUrl("http://pickasso.spotifycdn.com/image/daily1") { true })
        ArtworkProvider.registerUrl("https://127.0.0.1/secret.jpg")
        assertTrue(!ArtworkProvider.canFetchUrl("https://127.0.0.1/secret.jpg"))
    }

    @Test
    fun addonHomeShelvesPersistAndApplyPrefsInstantly() {
        val sample = listOf(
            com.opentune.data.addons.AddonHomeShelfContent(
                key = "spotify:made_for_you",
                addonId = "spotify",
                addonName = "Spotify",
                title = "Made For Jimmy",
                playlists = listOf(
                    com.opentune.data.addons.AddonPlaylist(
                        id = "daily1",
                        title = "Daily Mix 1",
                        author = "Spotify",
                        artwork = "https://pickasso.spotifycdn.com/image/daily1",
                        trackCount = 50,
                    ),
                ),
            ),
            com.opentune.data.addons.AddonHomeShelfContent(
                key = "youtube:quick_picks",
                addonId = "youtube",
                addonName = "YouTube Music",
                title = "Quick picks",
                songs = listOf(
                    Song("addon:youtube:yt1", "Song A", "Artist A", "https://lh3.googleusercontent.com/a=w544-h544", durationText = "3:12"),
                ),
            ),
        )
        val encoded = com.opentune.data.addons.AddonHomeShelves.encodeShelves(sample)
        val decoded = com.opentune.data.addons.AddonHomeShelves.decodeShelves(encoded)
        assertEquals(sample, decoded)

        val prefs = context.getSharedPreferences("addon_home_shelves", android.content.Context.MODE_PRIVATE)
        prefs.edit().clear().putString("cached_shelves", encoded).commit()
        com.opentune.data.addons.AddonHomeShelves.init(context)
        assertEquals(listOf("spotify:made_for_you", "youtube:quick_picks"), com.opentune.data.addons.AddonHomeShelves.cachedShelves.value.map { it.key })

        // Reordering updates cachedShelves instantly without waiting on network.
        com.opentune.data.addons.AddonHomeShelves.move(
            "youtube:quick_picks",
            -1,
            listOf("spotify:made_for_you", "youtube:quick_picks"),
        )
        assertEquals(listOf("youtube:quick_picks", "spotify:made_for_you"), com.opentune.data.addons.AddonHomeShelves.cachedShelves.value.map { it.key })

        // Disabling removes immediately and re-enabling restores from memory cache.
        com.opentune.data.addons.AddonHomeShelves.setEnabled("spotify:made_for_you", false)
        assertEquals(listOf("youtube:quick_picks"), com.opentune.data.addons.AddonHomeShelves.cachedShelves.value.map { it.key })
        com.opentune.data.addons.AddonHomeShelves.setEnabled("spotify:made_for_you", true)
        assertEquals(listOf("youtube:quick_picks", "spotify:made_for_you"), com.opentune.data.addons.AddonHomeShelves.cachedShelves.value.map { it.key })
        prefs.edit().clear().commit()
        com.opentune.data.addons.AddonHomeShelves.init(context)
    }
}
