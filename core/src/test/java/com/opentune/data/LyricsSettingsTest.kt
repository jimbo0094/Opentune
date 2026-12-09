package com.opentune.data

import com.opentune.data.settings.LyricsSettings
import com.opentune.data.settings.LyricsSource
import com.opentune.data.settings.LyricsSourceEntry
import org.junit.Assert.assertEquals
import org.junit.Test

class LyricsSettingsTest {
    @Test
    fun simpMusicJoinsExistingInstallsWithoutChangingTheirChoices() {
        val previous = LyricsSource.entries.filter { it != LyricsSource.SIMPMUSIC }
            .reversed().map { LyricsSourceEntry(it, enabled = it != LyricsSource.LYRICSPLUS) }
        val settings = LyricsSettings(sources = previous)
        assertEquals(previous, settings.ordered.dropLast(1))
        assertEquals(LyricsSourceEntry(LyricsSource.SIMPMUSIC), settings.ordered.last())
    }

    @Test
    fun savedOrderIsKept() {
        val s = LyricsSettings(sources = listOf(LyricsSourceEntry(LyricsSource.YOUTUBE_MUSIC), LyricsSourceEntry(LyricsSource.LRCLIB, enabled = false)))
        // lrc.red and Paxsenix go in first; the rest join at the end of a saved order in enum declaration order.
        assertEquals(
            listOf(
                LyricsSource.LRC_RED, LyricsSource.PAXSENIX, LyricsSource.YOUTUBE_MUSIC, LyricsSource.LRCLIB,
                LyricsSource.BINI, LyricsSource.BETTERLYRICS, LyricsSource.BETTERLYRICS_PORTATO,
                LyricsSource.PAXSENIX_SPOTIFY, LyricsSource.PAXSENIX_MUSIXMATCH,
                LyricsSource.LYRICSPLUS, LyricsSource.SIMPMUSIC, LyricsSource.UNISON,
                LyricsSource.YOUTUBE_CAPTIONS, LyricsSource.KUGOU, LyricsSource.NETEASE,
                LyricsSource.MUSIXMATCH, LyricsSource.GENIUS,
            ),
            s.ordered.map { it.source },
        )
        assertEquals(false, s.ordered[3].enabled)
        // Keyed PaxSenix routes default to disabled when added to an existing install.
        assertEquals(false, s.ordered.first { it.source == LyricsSource.PAXSENIX_SPOTIFY }.enabled)
        assertEquals(false, s.ordered.first { it.source == LyricsSource.PAXSENIX_MUSIXMATCH }.enabled)
    }

    @Test
    fun missingSourcesAreAppendedAndDuplicatesDropped() {
        val s = LyricsSettings(sources = listOf(LyricsSourceEntry(LyricsSource.YOUTUBE_MUSIC), LyricsSourceEntry(LyricsSource.YOUTUBE_MUSIC, enabled = false)))
        assertEquals(
            listOf(
                LyricsSource.LRC_RED, LyricsSource.PAXSENIX, LyricsSource.YOUTUBE_MUSIC,
                LyricsSource.BINI, LyricsSource.BETTERLYRICS, LyricsSource.BETTERLYRICS_PORTATO,
                LyricsSource.PAXSENIX_SPOTIFY, LyricsSource.PAXSENIX_MUSIXMATCH,
                LyricsSource.LYRICSPLUS, LyricsSource.SIMPMUSIC, LyricsSource.UNISON,
                LyricsSource.YOUTUBE_CAPTIONS, LyricsSource.KUGOU, LyricsSource.NETEASE,
                LyricsSource.LRCLIB, LyricsSource.MUSIXMATCH, LyricsSource.GENIUS,
            ),
            s.ordered.map { it.source },
        )
        assertEquals(true, s.ordered[2].enabled)
    }
}
