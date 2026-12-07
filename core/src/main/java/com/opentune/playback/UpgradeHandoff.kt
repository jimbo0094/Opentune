package com.opentune.playback

/** A loaded stream may be playable even when a seamless two-player handoff is not. */
internal enum class UpgradeBridgeResult { COMPLETED, READY_FOR_REPLACEMENT, UNAVAILABLE, ABORTED }

/** Only overlap audio when closely aligned; a modest residual offset still crossfades tightly. */
internal enum class UpgradeAlignment { BLEND, SHORT_FADE, SEEK }

internal const val NEXT_PREFETCH_WINDOW_MS = 20_000L
internal const val DUAL_PLAYER_BLEND_MS = 180L
internal const val DUAL_PLAYER_SHORT_FADE_MS = 150L

/** Bound the entire alignment attempt, not each seek; a buffered stream can still replace. */
internal suspend fun boundedUpgradeAlignment(
    timeoutMs: Long = 2_000L,
    align: suspend () -> UpgradeAlignment,
): UpgradeAlignment = kotlinx.coroutines.withTimeoutOrNull(timeoutMs) { align() } ?: UpgradeAlignment.SEEK

internal fun upgradeAlignment(driftMs: Long): UpgradeAlignment = when (driftMs) {
    in -20L..20L -> UpgradeAlignment.BLEND
    in -250L..250L -> UpgradeAlignment.SHORT_FADE
    else -> UpgradeAlignment.SEEK
}

/** Equal-power crossfade duration for a one-way dual-player takeover, or 0 when not aligned. */
internal fun dualPlayerFadeMs(alignment: UpgradeAlignment): Long = when (alignment) {
    UpgradeAlignment.BLEND -> DUAL_PLAYER_BLEND_MS
    UpgradeAlignment.SHORT_FADE -> DUAL_PLAYER_SHORT_FADE_MS
    UpgradeAlignment.SEEK -> 0L
}

/** True when the playing track is within [windowMs] of its end, so the next track can be pre-fetched. */
internal fun shouldPrefetchNext(
    durationMs: Long,
    positionMs: Long,
    windowMs: Long = NEXT_PREFETCH_WINDOW_MS,
): Boolean {
    if (durationMs <= 0L || positionMs < 0L || windowMs <= 0L) return false
    val remaining = durationMs - positionMs
    return remaining in 1L..windowMs
}

/**
 * Waterfall selection for mid-song upgrades: always wait for lossless first so there is
 * at most one swap (YouTube -> best available source); only fall back to lossy (JioSaavn)
 * when lossless returns nothing.
 */
internal suspend fun <T> selectWaterfallUpgrade(
    lossless: suspend () -> T?,
    lossyFallback: suspend () -> T?,
): T? = lossless() ?: lossyFallback()

internal suspend fun performUpgradeHandoff(
    bridge: suspend () -> UpgradeBridgeResult,
    stillCurrent: () -> Boolean,
    prebuffer: suspend () -> Boolean,
    replace: suspend () -> Boolean,
): Boolean {
    when (bridge()) {
        UpgradeBridgeResult.COMPLETED -> return true
        UpgradeBridgeResult.ABORTED -> return false
        UpgradeBridgeResult.READY_FOR_REPLACEMENT -> Unit
        UpgradeBridgeResult.UNAVAILABLE -> {
            if (!stillCurrent() || !prebuffer()) return false
        }
    }
    // A skip, a new rendition or a crossfade may have happened while loading.
    return stillCurrent() && replace()
}

/** A verified catalog candidate is not proof that the player's current format is lossless. */
internal fun upgradeFormatReady(lossless: Boolean, codec: String?): Boolean =
    codec != null && (!lossless || codec in setOf("audio/flac", "audio/alac", "audio/raw"))

internal enum class UpgradeBufferResult { READY, SUPERSEDED, FAILED }

/** A higher-quality answer can retire a silent intermediate load, never the audible stream. */
internal suspend fun awaitUpgradeBuffer(
    superseded: () -> Boolean,
    invalid: () -> Boolean,
    ready: () -> Boolean,
    poll: suspend () -> Unit = { kotlinx.coroutines.delay(100) },
): UpgradeBufferResult {
    while (true) {
        if (superseded()) return UpgradeBufferResult.SUPERSEDED
        if (invalid()) return UpgradeBufferResult.FAILED
        if (ready()) return UpgradeBufferResult.READY
        poll()
    }
}
