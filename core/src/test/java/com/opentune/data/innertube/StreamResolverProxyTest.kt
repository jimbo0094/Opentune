package com.opentune.data.innertube

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.schabi.newpipe.extractor.exceptions.GeographicRestrictionException
import org.schabi.newpipe.extractor.exceptions.ReCaptchaException
import org.schabi.newpipe.extractor.exceptions.SignInConfirmNotBotException
import java.io.IOException

class StreamResolverProxyTest {

    @Test
    fun botCheckExceptionsTriggerBotBlockAndNotPermanentFailure() {
        val botEx = SignInConfirmNotBotException("Sign in to confirm that you're not a bot")
        assertTrue(StreamResolver.isIpBotBlock(botEx))
        assertNull(StreamResolver.permanentReason(botEx))

        val wrappedBotEx = IOException("extraction aborted", botEx)
        assertTrue(StreamResolver.isIpBotBlock(wrappedBotEx))
        assertNull(StreamResolver.permanentReason(wrappedBotEx))

        val captcha = ReCaptchaException("reCaptcha challenge required", "https://www.youtube.com")
        assertTrue(StreamResolver.isIpBotBlock(captcha))
        assertNull(StreamResolver.permanentReason(captcha))

        val botPhrase = IOException("Upstream returned HTTP 429 Too Many Requests")
        assertTrue(StreamResolver.isIpBotBlock(botPhrase))
        assertNull(StreamResolver.permanentReason(botPhrase))
    }

    @Test
    fun ageGateAndPermanentGeoBlockAreNotMisclassified() {
        val ageGate = Innertube.UnplayableException("Sign in to confirm your age")
        assertFalse(StreamResolver.isIpBotBlock(ageGate))

        val geo = GeographicRestrictionException("Video not available in your country")
        assertFalse(StreamResolver.isIpBotBlock(geo))
        assertEquals("This track isn't available in your country", StreamResolver.permanentReason(geo))
    }

    @Test
    fun appendPoTokenAttachesOnceAndSkipsSabrUrls() {
        val base = "https://rr1---sn.googlevideo.com/videoplayback?itag=251&c=WEB_REMIX"
        val withPot = StreamResolver.appendPoToken(base, "abc+123")
        assertTrue(withPot.contains("pot=abc%2B123"))

        // Existing pot query parameter must not be overwritten or duplicated.
        assertEquals(withPot, StreamResolver.appendPoToken(withPot, "other-token"))

        // SABR URLs must remain untouched.
        val sabrUrl = "https://rr1---sn.googlevideo.com/videoplayback?sabr=1&c=WEB"
        assertEquals(sabrUrl, StreamResolver.appendPoToken(sabrUrl, "abc+123"))
    }

    @Test
    fun webClientsConfigureSignatureTimestampAndHeaders() {
        assertTrue(PlayerClient.WEB.needsSignatureTimestamp)
        assertTrue(PlayerClient.WEB_REMIX.needsSignatureTimestamp)
        assertEquals("https://www.youtube.com", PlayerClient.WEB.origin)
        assertEquals("https://music.youtube.com", PlayerClient.WEB_REMIX.origin)
        assertEquals(
            PlayerClient.WEB,
            PlayerClient.forStreamUrl("https://rr1---sn.googlevideo.com/videoplayback?c=WEB&cver=2.20260708.00.00"),
        )
        assertEquals(
            PlayerClient.WEB_REMIX,
            PlayerClient.forStreamUrl("https://rr1---sn.googlevideo.com/videoplayback?c=WEB_REMIX&cver=1.20260707.12.00"),
        )
    }
}
