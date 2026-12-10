package com.opentune.playback

import androidx.media3.common.Player
import com.opentune.playback.mix.blendCanAdvance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CrossfadeRecoveryTest {
    @Test fun outgoingErrorOrIdleCountsAsStoppedSoBlendDoesNotDeadlock() {
        assertFalse(isOutgoingStopped(indexChanged = false, playbackState = Player.STATE_READY, hasError = false))
        assertFalse(isOutgoingStopped(indexChanged = false, playbackState = Player.STATE_BUFFERING, hasError = false))
        assertTrue(isOutgoingStopped(indexChanged = true, playbackState = Player.STATE_READY, hasError = false))
        assertTrue(isOutgoingStopped(indexChanged = false, playbackState = Player.STATE_ENDED, hasError = false))
        assertTrue(isOutgoingStopped(indexChanged = false, playbackState = Player.STATE_IDLE, hasError = false))
        assertTrue(isOutgoingStopped(indexChanged = false, playbackState = Player.STATE_READY, hasError = true))

        // While main is errored/idle and tp is still playing, the blend is allowed to finish and hand over.
        val stopped = isOutgoingStopped(indexChanged = false, playbackState = Player.STATE_IDLE, hasError = true)
        assertTrue(blendCanAdvance(outPlaying = false, inPlaying = true, outgoingEnded = stopped))
    }

    @Test fun loadingRecoveryStartsReadyTailOnlyWhenPlayWanted() {
        assertEquals(
            LoadingRecovery.CONTINUE,
            loadingRecoveryAction(mainStopped = false, playWhenReady = true, tailReady = true),
        )
        assertEquals(
            LoadingRecovery.START_URGENT,
            loadingRecoveryAction(mainStopped = true, playWhenReady = true, tailReady = true),
        )
        assertEquals(
            LoadingRecovery.ABORT,
            loadingRecoveryAction(mainStopped = true, playWhenReady = true, tailReady = false),
        )
        assertEquals(
            LoadingRecovery.ABORT,
            loadingRecoveryAction(mainStopped = true, playWhenReady = false, tailReady = true),
        )
    }

    @Test fun handoverPrepareRetriesAreBoundedByLimitAndInterval() {
        assertFalse(shouldRetryHandoverPrepare(needsPrepare = false, retries = 0, maxRetries = 2, nowMs = 5_000L, retryAtMs = 3_000L))
        assertFalse(shouldRetryHandoverPrepare(needsPrepare = true, retries = 1, maxRetries = 2, nowMs = 2_999L, retryAtMs = 3_000L))
        assertTrue(shouldRetryHandoverPrepare(needsPrepare = true, retries = 1, maxRetries = 2, nowMs = 3_000L, retryAtMs = 3_000L))
        assertFalse(shouldRetryHandoverPrepare(needsPrepare = true, retries = 2, maxRetries = 2, nowMs = 10_000L, retryAtMs = 3_000L))
    }
}
