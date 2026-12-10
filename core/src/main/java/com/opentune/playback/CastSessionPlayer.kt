package com.opentune.playback

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.DeviceInfo
import androidx.media3.common.FlagSet
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import com.opentune.cast.Receiver
import java.util.concurrent.CopyOnWriteArraySet
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/**
 * Thin [ForwardingPlayer] exposed to [androidx.media3.session.MediaLibrarySession].
 *
 * While a cast [Receiver] (AirPlay, Chromecast, DLNA) is active, it switches the
 * session's [DeviceInfo] to [DeviceInfo.PLAYBACK_TYPE_REMOTE] so Android routes
 * hardware volume button presses (in-app, background, and lock screen) straight
 * to [Receiver.setVolume] without touching the phone's local `STREAM_MUSIC` level.
 */
@OptIn(UnstableApi::class)
internal class CastSessionPlayer(
    sessionPlayer: androidx.media3.common.Player,
    private val scope: CoroutineScope,
    val exoPlayer: ExoPlayer = sessionPlayer as ExoPlayer,
) : ForwardingPlayer(sessionPlayer) {

    private val listeners = CopyOnWriteArraySet<Player.Listener>()
    private val volumeMutex = Mutex()
    private var receiver: Receiver? = null
    private var cloudDeviceId: String? = null
    private var statusJob: Job? = null
    private var remoteVolume = DEFAULT_STEPS
    private var remoteMuted = false
    private var unmutedVolume = DEFAULT_STEPS
    private var pendingCommands = 0

    private val isRemoteActive: Boolean get() = receiver != null || cloudDeviceId != null
    private val activeMaxVolume: Int get() = if (receiver != null) MAX_VOLUME else CLOUD_MAX_VOLUME

    fun setReceiver(r: Receiver?) {
        if (receiver === r) return
        statusJob?.cancel()
        statusJob = null
        receiver = r
        pendingCommands = 0
        if (r != null) {
            val initial = r.status.value.volume
            remoteVolume = if (initial != null) toSteps(initial) else DEFAULT_STEPS
            remoteMuted = remoteVolume == 0
            if (remoteVolume > 0) unmutedVolume = remoteVolume
            statusJob = scope.launch {
                r.status.collect { st ->
                    val vol = st.volume ?: return@collect
                    if (pendingCommands > 0) return@collect
                    val steps = toSteps(vol)
                    val muted = steps == 0
                    if (steps != remoteVolume || muted != remoteMuted) {
                        remoteVolume = steps
                        remoteMuted = muted
                        if (steps > 0) unmutedVolume = steps
                        notifyDeviceVolumeChanged()
                    }
                }
            }
        }
        notifyDeviceStateChanged()
    }

    /** Routes hardware volume buttons to an active NepTune Connect remote device when not casting via AirPlay/Cast. */
    fun setCloudRemote(deviceId: String?, volumePercent: Int?, muted: Boolean) {
        val changedTarget = cloudDeviceId != deviceId
        cloudDeviceId = deviceId
        if (receiver != null) return // Cast/AirPlay takes precedence while active
        if (deviceId != null) {
            val pct = (volumePercent ?: 50).coerceIn(0, 100)
            val steps = ((pct / 100f) * CLOUD_MAX_VOLUME).roundToInt().coerceIn(0, CLOUD_MAX_VOLUME)
            val changedVol = steps != remoteVolume || muted != remoteMuted
            remoteVolume = steps
            remoteMuted = muted
            if (steps > 0) unmutedVolume = steps
            if (changedTarget) notifyDeviceStateChanged()
            else if (changedVol) notifyDeviceVolumeChanged()
        } else if (changedTarget) {
            notifyDeviceStateChanged()
        }
    }

    /** Creates a new wrapper for [newSessionPlayer] after a dual-player handoff, carrying over the active receiver. */
    fun rebind(newSessionPlayer: androidx.media3.common.Player, newExoPlayer: ExoPlayer = newSessionPlayer as ExoPlayer): CastSessionPlayer {
        val current = receiver
        val currentCloud = cloudDeviceId
        val curVol = if (current == null && currentCloud != null) ((remoteVolume * 100f) / CLOUD_MAX_VOLUME).roundToInt() else null
        val curMuted = remoteMuted
        close()
        return CastSessionPlayer(newSessionPlayer, scope, newExoPlayer).also {
            it.setReceiver(current)
            if (currentCloud != null) it.setCloudRemote(currentCloud, curVol, curMuted)
        }
    }

    fun close() {
        statusJob?.cancel()
        statusJob = null
        receiver = null
        cloudDeviceId = null
        listeners.clear()
    }

    override fun addListener(listener: Player.Listener) {
        listeners.add(listener)
        super.addListener(listener)
    }

    override fun removeListener(listener: Player.Listener) {
        listeners.remove(listener)
        super.removeListener(listener)
    }

    override fun getAvailableCommands(): Player.Commands {
        val base = super.getAvailableCommands()
        if (!isRemoteActive) return base
        @Suppress("DEPRECATION")
        return base.buildUpon()
            .addAll(
                Player.COMMAND_GET_DEVICE_VOLUME,
                Player.COMMAND_SET_DEVICE_VOLUME,
                Player.COMMAND_SET_DEVICE_VOLUME_WITH_FLAGS,
                Player.COMMAND_ADJUST_DEVICE_VOLUME,
                Player.COMMAND_ADJUST_DEVICE_VOLUME_WITH_FLAGS,
            )
            .build()
    }

    override fun isCommandAvailable(command: Int): Boolean =
        if (isRemoteActive && command in REMOTE_VOLUME_COMMANDS) true else super.isCommandAvailable(command)

    override fun getDeviceInfo(): DeviceInfo = when {
        receiver != null -> REMOTE_DEVICE_INFO
        cloudDeviceId != null -> CLOUD_REMOTE_DEVICE_INFO
        else -> super.getDeviceInfo()
    }

    override fun getDeviceVolume(): Int =
        if (isRemoteActive) remoteVolume else super.getDeviceVolume()

    override fun isDeviceMuted(): Boolean =
        if (isRemoteActive) remoteMuted else super.isDeviceMuted()

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun setDeviceVolume(volume: Int) {
        if (isRemoteActive) applyRemoteVolume(volume) else super.setDeviceVolume(volume)
    }

    override fun setDeviceVolume(volume: Int, flags: @C.VolumeFlags Int) {
        if (isRemoteActive) applyRemoteVolume(volume) else super.setDeviceVolume(volume, flags)
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun increaseDeviceVolume() {
        if (isRemoteActive) applyRemoteVolume(remoteVolume + 1) else super.increaseDeviceVolume()
    }

    override fun increaseDeviceVolume(flags: @C.VolumeFlags Int) {
        if (isRemoteActive) applyRemoteVolume(remoteVolume + 1) else super.increaseDeviceVolume(flags)
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun decreaseDeviceVolume() {
        if (isRemoteActive) applyRemoteVolume(remoteVolume - 1) else super.decreaseDeviceVolume()
    }

    override fun decreaseDeviceVolume(flags: @C.VolumeFlags Int) {
        if (isRemoteActive) applyRemoteVolume(remoteVolume - 1) else super.decreaseDeviceVolume(flags)
    }

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun setDeviceMuted(muted: Boolean) {
        if (isRemoteActive) applyRemoteMuted(muted) else super.setDeviceMuted(muted)
    }

    override fun setDeviceMuted(muted: Boolean, flags: @C.VolumeFlags Int) {
        if (isRemoteActive) applyRemoteMuted(muted) else super.setDeviceMuted(muted, flags)
    }

    private fun applyRemoteVolume(steps: Int) {
        val max = activeMaxVolume
        val clamped = steps.coerceIn(0, max)
        remoteVolume = clamped
        remoteMuted = clamped == 0
        if (clamped > 0) unmutedVolume = clamped
        notifyDeviceVolumeChanged()

        val r = receiver
        if (r != null) {
            pushRemoteLevel(r, clamped.toFloat() / MAX_VOLUME)
            return
        }
        val cid = cloudDeviceId ?: return
        val pct = ((clamped * 100f) / CLOUD_MAX_VOLUME).roundToInt().coerceIn(0, 100)
        com.opentune.data.cloud.CloudConnect.setRemoteVolume(cid, pct)
    }

    private fun applyRemoteMuted(muted: Boolean) {
        val max = activeMaxVolume
        val r = receiver
        if (r != null) {
            if (muted) {
                if (remoteVolume > 0) unmutedVolume = remoteVolume
                remoteMuted = true
                remoteVolume = 0
                notifyDeviceVolumeChanged()
                pushRemoteLevel(r, 0f)
            } else {
                val restored = unmutedVolume.coerceIn(1, max)
                remoteMuted = false
                remoteVolume = restored
                notifyDeviceVolumeChanged()
                pushRemoteLevel(r, restored.toFloat() / MAX_VOLUME)
            }
            return
        }
        val cid = cloudDeviceId ?: return
        remoteMuted = muted
        notifyDeviceVolumeChanged()
        com.opentune.data.cloud.CloudConnect.sendCommand(cid, "mute", valueBool = muted)
    }

    private fun pushRemoteLevel(r: Receiver, level: Float) {
        pendingCommands++
        scope.launch {
            try {
                volumeMutex.withLock {
                    if (receiver === r) runCatching { r.setVolume(level) }
                }
            } finally {
                pendingCommands = (pendingCommands - 1).coerceAtLeast(0)
            }
        }
    }

    private fun notifyDeviceStateChanged() {
        val commands = availableCommands
        val info = deviceInfo
        val vol = deviceVolume
        val muted = isDeviceMuted
        val events = Player.Events(
            FlagSet.Builder()
                .addAll(
                    Player.EVENT_AVAILABLE_COMMANDS_CHANGED,
                    Player.EVENT_DEVICE_INFO_CHANGED,
                    Player.EVENT_DEVICE_VOLUME_CHANGED,
                )
                .build(),
        )
        for (l in listeners) {
            l.onAvailableCommandsChanged(commands)
            l.onDeviceInfoChanged(info)
            l.onDeviceVolumeChanged(vol, muted)
            l.onEvents(this, events)
        }
    }

    private fun notifyDeviceVolumeChanged() {
        val vol = deviceVolume
        val muted = isDeviceMuted
        val events = Player.Events(
            FlagSet.Builder()
                .add(Player.EVENT_DEVICE_VOLUME_CHANGED)
                .build(),
        )
        for (l in listeners) {
            l.onDeviceVolumeChanged(vol, muted)
            l.onEvents(this, events)
        }
    }

    private fun toSteps(level: Float): Int =
        (level.coerceIn(0f, 1f) * MAX_VOLUME).roundToInt()

    companion object {
        /** 20 steps = 5 % per hardware volume button press, matching the player's VolumeBar. */
        const val MAX_VOLUME = 20
        /** 50 steps = 2 % per hardware volume button press for NepTune Connect (ideal for TV & HEOS AVRs). */
        const val CLOUD_MAX_VOLUME = 50
        private const val DEFAULT_STEPS = 15 // 75 %

        private val REMOTE_DEVICE_INFO = DeviceInfo.Builder(DeviceInfo.PLAYBACK_TYPE_REMOTE)
            .setMinVolume(0)
            .setMaxVolume(MAX_VOLUME)
            .build()

        private val CLOUD_REMOTE_DEVICE_INFO = DeviceInfo.Builder(DeviceInfo.PLAYBACK_TYPE_REMOTE)
            .setMinVolume(0)
            .setMaxVolume(CLOUD_MAX_VOLUME)
            .build()

        @Suppress("DEPRECATION")
        private val REMOTE_VOLUME_COMMANDS = setOf(
            Player.COMMAND_GET_DEVICE_VOLUME,
            Player.COMMAND_SET_DEVICE_VOLUME,
            Player.COMMAND_SET_DEVICE_VOLUME_WITH_FLAGS,
            Player.COMMAND_ADJUST_DEVICE_VOLUME,
            Player.COMMAND_ADJUST_DEVICE_VOLUME_WITH_FLAGS,
        )
    }
}
