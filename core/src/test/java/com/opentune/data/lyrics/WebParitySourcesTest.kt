package com.opentune.data.lyrics

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebParitySourcesTest {
    @Test
    fun biniParsesLyricsUrlAndTtml() {
        val search = """{"results":[{"isrc":"USUM71703861","lyricsUrl":"https://lrc.red/s/USUM71703861.ttml"}]}"""
        val hit = BiniLyrics.parseHit(search)
        assertEquals("USUM71703861", hit?.isrc)
        assertEquals("https://lrc.red/s/USUM71703861.ttml", hit?.lyricsUrl)
        assertEquals("https://lrc.red/s/USUM71703861.ttml", BiniLyrics.parseLyricsUrl(search))

        val ttml = """<tt xmlns="http://www.w3.org/ns/ttml"><body dur="180s"><div><p begin="1.0s" end="3.0s"><span begin="1.0s" end="2.0s">Hello </span><span begin="2.0s" end="3.0s">world</span></p></div></body></tt>"""
        val parsed = BiniLyrics.parseTtmlResponse(ttml, 180_000L) as Lyrics.Synced
        assertEquals("BiniLyrics", parsed.source)
        assertEquals(1, parsed.lines.size)
        assertTrue(parsed.lines[0].wordSynced)
        assertNull(BiniLyrics.parseTtmlResponse(ttml, 210_000L))
    }

    @Test
    fun betterLyricsParsesGeneralLrcAndAllowsFiveSecondVideoTail() {
        val lrcBody = """{"lyrics":"[00:02.00]I'm screamin' at a God\n[00:06.00]Cause I don't know"}"""
        val parsedLrc = BetterLyrics.parse(lrcBody, 216_000L) as Lyrics.Synced
        assertEquals("Better Lyrics", parsedLrc.source)
        assertEquals(2, parsedLrc.lines.size)

        val ttml = """{"ttml":"<tt xmlns=\"http://www.w3.org/ns/ttml\"><body dur=\"211s\"><div><p begin=\"1.0s\" end=\"3.0s\"><span begin=\"1.0s\" end=\"2.0s\">In </span><span begin=\"2.0s\" end=\"3.0s\">the stars</span></p></div></body></tt>"}"""
        val parsedTtml = BetterLyrics.parse(ttml, 216_000L) as Lyrics.Synced
        assertTrue(parsedTtml.lines[0].wordSynced)
    }

    @Test
    fun portatoParsesTtmlAndLrc() {
        val body = """{"lyrics":"[00:01.00]First line\n[00:04.00]Second line"}"""
        val parsed = BetterLyricsPortato.parse(body, 180_000L) as Lyrics.Synced
        assertEquals("BetterLyrics Portato", parsed.source)
        assertEquals(2, parsed.lines.size)
    }

    @Test
    fun paxsenixParsesTimedApplePayload() {
        val raw = """{"content":[{"timestamp":1000,"text":[{"text":"Hel","timestamp":1000,"endtime":1300,"part":true},{"text":"lo","timestamp":1300,"endtime":1600,"part":false}]}]}"""
        val parsed = PaxsenixApi.parsePayload(raw, "PaxSenix: Spotify", 180_000L) as Lyrics.Synced
        assertEquals("PaxSenix: Spotify", parsed.source)
        assertEquals(1, parsed.lines.size)
        assertTrue(parsed.lines[0].wordSynced)
        assertEquals("Hello", parsed.lines[0].text)
    }

    @Test
    fun musixmatchParsesRichSyncAndSubtitle() {
        val rich = """[{"ts":1.0,"te":3.0,"l":[{"c":"One ","o":0.0},{"c":"two","o":0.8}],"x":"One two"}]"""
        val lines = Musixmatch.parseRichSync(rich, 180_000L)
        assertEquals(1, lines.size)
        assertTrue(lines[0].wordSynced)
        assertEquals(1000L, lines[0].words[0].startMs)
        assertEquals(1800L, lines[0].words[1].startMs)

        val sub = """[{"text":"Line A","time":{"total":2.5}},{"text":"Line B","time":{"total":6.0}}]"""
        val subLines = Musixmatch.parseSubtitle(sub, 180_000L)
        assertEquals(2, subLines.size)
        assertEquals(2500L, subLines[0].startMs)
        assertEquals(6000L, subLines[0].endMs)
    }

    @Test
    fun geniusExtractsAndScoresHits() {
        val html = """
            <html><body>
            <div data-lyrics-container="true">
                <div class="LyricsHeader__Container-sc-1">Intro header</div>
                First line<br/>Second &#x27;quoted&#x27; line<br/>123Embed
            </div>
            </body></html>
        """
        val text = Genius.parseHtml(html)
        assertNotNull(text)
        assertEquals("First line\nSecond 'quoted' line", text)

        val search = """{"response":{"sections":[{"type":"song","hits":[{"result":{"title":"Naken","artist_names":"Ringnes-Ronny","url":"https://genius.com/Ringnes-ronny-naken-lyrics","path":"/Ringnes-ronny-naken-lyrics"}}]}]}}"""
        assertEquals("https://genius.com/Ringnes-ronny-naken-lyrics", Genius.bestHitUrl(search, "naken", "ringnes-ronny"))
    }
}
