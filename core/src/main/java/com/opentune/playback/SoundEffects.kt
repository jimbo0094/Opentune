package com.opentune.playback

import android.media.audiofx.PresetReverb
import androidx.annotation.OptIn
import androidx.media3.common.AuxEffectInfo
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.opentune.data.DebugLog as Log
import com.opentune.data.settings.ReverbLevel
import com.opentune.data.settings.SoundSettings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Applies the Remix settings that aren't done in [dsp.DspAudioProcessor]:
 * speed and pitch through ExoPlayer's time-stretching, and reverb through
 * Android's PresetReverb. Reverb is device-dependent; when it can't be created
 * [reverbAvailable] goes false so the UI can say so. Bass boost is a filter in
 * the app's own DSP, so it works on every phone.
 */
/**
 * Whether a song is stretched in time: speed or pitch off normal, silence
 * skipped, or a listening room nudging its speed to keep in sync. Media3 does
 * all of that only on 16-bit output, so float output is set aside while it is.
 */
fun isStretched(sound: SoundSettings, skipSilence: Boolean, inRoom: Boolean): Boolean =
    kotlin.math.abs(sound.speed - 1f) > 0.001f || kotlin.math.abs(sound.pitch - 1f) > 0.001f || skipSilence || inRoom

@OptIn(UnstableApi::class)
class SoundEffects(private var player: ExoPlayer) {

    private var reverb: PresetReverb? = null
    private var lastSettings: SoundSettings? = null

    fun apply(settings: SoundSettings) {
        lastSettings = settings
        player.playbackParameters = PlaybackParameters(settings.speed, settings.pitch)
        applyReverb(player, settings.reverb)
    }

    /** Configures a silent secondary [target] player before it starts playing, avoiding AudioTrack reconfiguration mid-handoff. */
    fun prepare(target: ExoPlayer) {
        val settings = lastSettings ?: return
        target.playbackParameters = PlaybackParameters(settings.speed, settings.pitch)
        if (settings.reverb != ReverbLevel.OFF) {
            applyReverb(target, settings.reverb)
        }
    }

    /** Moves ownership onto [newPlayer] after a dual-player handoff; skips redundant AudioTrack calls when already prepared. */
    fun rebind(newPlayer: ExoPlayer, applyNow: Boolean = true) {
        if (player === newPlayer) return
        player = newPlayer
        if (applyNow) lastSettings?.let(::apply)
    }

    fun release() {
        reverb?.release()
        reverb = null
    }

    private fun applyReverb(target: ExoPlayer, level: ReverbLevel) {
        if (level == ReverbLevel.OFF) {
            reverb?.enabled = false
            target.setAuxEffectInfo(AuxEffectInfo(AuxEffectInfo.NO_AUX_EFFECT_ID, 0f))
            return
        }
        try {
            // An auxiliary effect lives on the output mix (session 0); the
            // player sends to it at full level.
            val effect = reverb ?: PresetReverb(0, 0).also { reverb = it }
            effect.preset = level.preset
            effect.enabled = true
            target.setAuxEffectInfo(AuxEffectInfo(effect.id, 1f))
            _reverbAvailable.value = true
        } catch (e: Exception) {
            Log.w(TAG, "Reverb unavailable", e)
            reverb?.release()
            reverb = null
            _reverbAvailable.value = false
        }
    }

    companion object {
        private const val TAG = "SoundEffects"

        private val _reverbAvailable = MutableStateFlow(true)
        val reverbAvailable = _reverbAvailable.asStateFlow()
    }
}
