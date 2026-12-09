package com.opentune.data.cloud

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import com.opentune.data.DebugLog as Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import kotlin.math.roundToInt

@Serializable
data class HeosPlayerInfo(
    val pid: Long,
    val name: String,
    val model: String = "",
    val ip: String = "",
)

@Serializable
data class HeosConfig(
    val enabled: Boolean = false,
    val host: String = "",
    val pid: Long = 0L,
    val name: String = "",
    val model: String = "",
    /** Safety ceiling (10..100) so an accidental slide never blasts full AVR gain (+18 dB). */
    val maxVolumeCap: Int = 75,
    /** Volume step per hardware button press (1..5). */
    val stepSize: Int = 2,
) {
    val isConfigured: Boolean get() = host.isNotBlank() && pid != 0L
}

data class HeosUiState(
    val config: HeosConfig = HeosConfig(),
    val connected: Boolean = false,
    val volume: Int? = null,
    val muted: Boolean = false,
    val lastError: String? = null,
)

/**
 * Local LAN volume controller for Denon / Marantz HEOS receivers (SSDP + TCP CLI port 1255).
 *
 * When enabled on an Android TV device, NepTune Connect routes remote volume & mute commands
 * (including hardware volume buttons from the phone) directly to the configured HEOS AVR
 * instead of the TV's internal `STREAM_MUSIC` mixer, while enforcing [HeosConfig.maxVolumeCap].
 */
object HeosVolumeController {
    private const val TAG = "HeosVolume"
    private const val PREFS_NAME = "neptune_heos"
    private const val K_CONFIG = "config_json"
    private const val HEOS_PORT = 1255
    private const val SSDP_ADDR = "239.255.255.250"
    private const val SSDP_PORT = 1900

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var prefs: SharedPreferences? = null

    private val _state = MutableStateFlow(HeosUiState())
    val state: StateFlow<HeosUiState> = _state.asStateFlow()

    /** Called whenever the AVR reports a new volume or mute state (knob, IR remote, or command). */
    @Volatile var onVolumeChanged: (() -> Unit)? = null

    private var connectionJob: Job? = null
    @Volatile private var activeSocket: Socket? = null
    @Volatile private var activeWriter: BufferedWriter? = null
    private val writeLock = Any()

    fun init(context: Context) {
        val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs = p
        val saved = p.getString(K_CONFIG, null)?.let {
            runCatching { CloudClient.json.decodeFromString<HeosConfig>(it) }.getOrNull()
        } ?: HeosConfig()
        _state.value = _state.value.copy(config = saved)
        if (saved.enabled && saved.isConfigured) {
            startConnectionLoop()
        }
    }

    fun isActive(): Boolean {
        val c = _state.value.config
        return c.enabled && c.isConfigured
    }

    fun currentVolume(): Int? = _state.value.volume
    fun isMuted(): Boolean = _state.value.muted

    fun configure(player: HeosPlayerInfo, enable: Boolean = true) {
        val cur = _state.value.config
        val next = cur.copy(
            enabled = enable,
            host = player.ip.trim(),
            pid = player.pid,
            name = player.name.trim(),
            model = player.model.trim(),
        )
        saveConfig(next)
    }

    fun setEnabled(enabled: Boolean) {
        saveConfig(_state.value.config.copy(enabled = enabled))
    }

    fun setMaxVolumeCap(cap: Int) {
        val clamped = cap.coerceIn(10, 100)
        saveConfig(_state.value.config.copy(maxVolumeCap = clamped))
    }

    fun setStepSize(step: Int) {
        val clamped = step.coerceIn(1, 5)
        saveConfig(_state.value.config.copy(stepSize = clamped))
    }

    fun clearReceiver() {
        saveConfig(HeosConfig())
    }

    private fun saveConfig(next: HeosConfig) {
        prefs?.edit { putString(K_CONFIG, CloudClient.json.encodeToString(next)) }
        val reconnectNeeded = next.enabled != _state.value.config.enabled ||
            next.host != _state.value.config.host ||
            next.pid != _state.value.config.pid
        _state.value = _state.value.copy(config = next, lastError = null)
        if (reconnectNeeded) {
            stopConnectionLoop()
            if (next.enabled && next.isConfigured) {
                startConnectionLoop()
            } else {
                _state.value = _state.value.copy(connected = false, volume = null, muted = false)
            }
        }
    }

    /** Sets receiver volume (0..100), clamped to [HeosConfig.maxVolumeCap]. */
    fun setVolume(percent: Int) {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        val clamped = clampVolume(percent, cfg.maxVolumeCap)
        _state.value = _state.value.copy(volume = clamped, muted = clamped == 0)
        sendCommandAsync("heos://player/set_volume?pid=${cfg.pid}&level=$clamped")
    }

    /** Adjusts receiver volume up (+1) or down (-1) by [HeosConfig.stepSize], respecting [HeosConfig.maxVolumeCap]. */
    fun adjustVolume(direction: Int) {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        val step = cfg.stepSize.coerceIn(1, 5)
        val cur = _state.value.volume
        if (cur != null) {
            setVolume(cur + if (direction >= 0) step else -step)
        } else if (direction < 0) {
            sendCommandAsync("heos://player/volume_down?pid=${cfg.pid}&step=$step")
        } else {
            // Query current volume first so we never bypass maxVolumeCap blindly
            sendCommandAsync("heos://player/get_volume?pid=${cfg.pid}")
        }
    }

    fun toggleMute() {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        val nextMute = !_state.value.muted
        _state.value = _state.value.copy(muted = nextMute)
        sendCommandAsync("heos://player/set_mute?pid=${cfg.pid}&state=${if (nextMute) "on" else "off"}")
    }

    fun setMuted(muted: Boolean) {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        _state.value = _state.value.copy(muted = muted)
        sendCommandAsync("heos://player/set_mute?pid=${cfg.pid}&state=${if (muted) "on" else "off"}")
    }

    /** Discovers Denon/Marantz HEOS receivers on the local network via SSDP + TCP port 1255. */
    suspend fun discoverReceivers(timeoutMs: Long = 2_400L): List<HeosPlayerInfo> = withContext(Dispatchers.IO) {
        val candidateIps = LinkedHashSet<String>()
        runCatching {
            DatagramSocket().use { socket ->
                socket.soTimeout = 450
                val group = InetAddress.getByName(SSDP_ADDR)
                val probe = (
                    "M-SEARCH * HTTP/1.1\r\n" +
                        "HOST: $SSDP_ADDR:$SSDP_PORT\r\n" +
                        "MAN: \"ssdp:discover\"\r\n" +
                        "MX: 2\r\n" +
                        "ST: urn:schemas-denon-com:device:ACT-Denon:1\r\n\r\n"
                    ).toByteArray(Charsets.UTF_8)
                val pkt = DatagramPacket(probe, probe.size, group, SSDP_PORT)
                socket.send(pkt)
                delay(180)
                socket.send(pkt)

                val buf = ByteArray(2048)
                val deadline = System.currentTimeMillis() + timeoutMs
                while (System.currentTimeMillis() < deadline) {
                    val reply = DatagramPacket(buf, buf.size)
                    try {
                        socket.receive(reply)
                        reply.address?.hostAddress?.takeIf { it.isNotBlank() }?.let { candidateIps.add(it) }
                    } catch (_: SocketTimeoutException) {
                        // continue until deadline
                    }
                }
            }
        }.onFailure { Log.w(TAG, "HEOS SSDP discovery error", it) }

        val found = LinkedHashMap<Long, HeosPlayerInfo>()
        for (ip in candidateIps) {
            val players = probeHost(ip).getOrDefault(emptyList())
            for (pl in players) {
                val withIp = if (pl.ip.isBlank()) pl.copy(ip = ip) else pl
                found[withIp.pid] = withIp
            }
            if (found.isNotEmpty()) break // One HEOS controller returns all HEOS players on the LAN
        }
        found.values.toList()
    }

    /** Connects briefly to [host]:1255 and lists all HEOS players known to that receiver. */
    suspend fun probeHost(host: String): Result<List<HeosPlayerInfo>> = withContext(Dispatchers.IO) {
        val cleanHost = host.trim()
        if (cleanHost.isEmpty()) return@withContext Result.failure(IllegalArgumentException("Enter an IP address"))
        runCatching {
            Socket().use { socket ->
                socket.connect(InetSocketAddress(cleanHost, HEOS_PORT), 3_000)
                socket.soTimeout = 3_000
                val writer = BufferedWriter(OutputStreamWriter(socket.getOutputStream(), Charsets.UTF_8))
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                writer.write("heos://player/get_players\r\n")
                writer.flush()
                repeat(4) {
                    val line = reader.readLine() ?: return@repeat
                    if (line.contains("command under process", ignoreCase = true)) return@repeat
                    val players = parsePlayersResponse(line, fallbackIp = cleanHost)
                    if (players != null) return@runCatching players
                }
                emptyList()
            }
        }
    }

    private fun startConnectionLoop() {
        connectionJob?.cancel()
        connectionJob = scope.launch {
            while (isActive) {
                val cfg = _state.value.config
                if (!cfg.enabled || !cfg.isConfigured) break
                try {
                    Socket().use { socket ->
                        socket.connect(InetSocketAddress(cfg.host, HEOS_PORT), 4_000)
                        socket.soTimeout = 60_000
                        socket.keepAlive = true
                        val writer = BufferedWriter(OutputStreamWriter(socket.getOutputStream(), Charsets.UTF_8))
                        val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                        synchronized(writeLock) {
                            activeSocket = socket
                            activeWriter = writer
                        }
                        _state.value = _state.value.copy(connected = true, lastError = null)

                        writeLineLocked(writer, "heos://system/register_for_change_events?enable=on")
                        writeLineLocked(writer, "heos://player/get_volume?pid=${cfg.pid}")
                        writeLineLocked(writer, "heos://player/get_mute?pid=${cfg.pid}")

                        while (isActive && !socket.isClosed) {
                            val line = try {
                                reader.readLine() ?: break
                            } catch (_: SocketTimeoutException) {
                                // Send lightweight heartbeat to keep the HEOS TCP session alive
                                synchronized(writeLock) {
                                    writeLineLocked(writer, "heos://system/heart_beat")
                                }
                                continue
                            }
                            handleIncomingLine(line, cfg.pid)
                        }
                    }
                } catch (e: Exception) {
                    if (isActive && _state.value.config.enabled) {
                        Log.w(TAG, "HEOS connection interrupted: ${e.message}")
                        _state.value = _state.value.copy(connected = false, lastError = e.message)
                    }
                } finally {
                    synchronized(writeLock) {
                        activeSocket = null
                        activeWriter = null
                    }
                    _state.value = _state.value.copy(connected = false)
                }
                if (isActive && _state.value.config.enabled) {
                    delay(5_000L)
                }
            }
        }
    }

    private fun stopConnectionLoop() {
        connectionJob?.cancel()
        connectionJob = null
        synchronized(writeLock) {
            runCatching { activeSocket?.close() }
            activeSocket = null
            activeWriter = null
        }
    }

    private fun sendCommandAsync(command: String) {
        scope.launch {
            val sent = synchronized(writeLock) {
                val w = activeWriter ?: return@synchronized false
                runCatching {
                    writeLineLocked(w, command)
                    true
                }.getOrDefault(false)
            }
            if (!sent) {
                // Fallback one-shot TCP command if persistent session is reconnecting
                val host = _state.value.config.host
                if (host.isNotBlank()) {
                    runCatching {
                        Socket().use { s ->
                            s.connect(InetSocketAddress(host, HEOS_PORT), 2_000)
                            val w = BufferedWriter(OutputStreamWriter(s.getOutputStream(), Charsets.UTF_8))
                            writeLineLocked(w, command)
                        }
                    }
                }
            }
        }
    }

    private fun writeLineLocked(writer: BufferedWriter, command: String) {
        writer.write(command)
        writer.write("\r\n")
        writer.flush()
    }

    private fun handleIncomingLine(line: String, expectedPid: Long) {
        val update = parseVolumeUpdate(line, expectedPid) ?: return
        val prev = _state.value
        val nextVol = update.volume ?: prev.volume
        val nextMuted = update.muted ?: prev.muted
        if (nextVol != prev.volume || nextMuted != prev.muted) {
            _state.value = prev.copy(volume = nextVol, muted = nextMuted, lastError = null)
            onVolumeChanged?.invoke()
        }
    }

    internal data class ParsedVolumeUpdate(
        val volume: Int? = null,
        val muted: Boolean? = null,
    )

    internal fun clampVolume(percent: Int, maxCap: Int): Int =
        percent.coerceIn(0, maxCap.coerceIn(10, 100))

    internal fun parsePlayersResponse(line: String, fallbackIp: String = ""): List<HeosPlayerInfo>? {
        val root = runCatching { CloudClient.json.parseToJsonElement(line).jsonObject }.getOrNull() ?: return null
        val heos = root["heos"]?.jsonObject ?: return null
        if (heos["command"]?.jsonPrimitive?.content != "player/get_players") return null
        val payload = root["payload"] as? JsonArray ?: return emptyList()
        return payload.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val pid = obj["pid"]?.jsonPrimitive?.longOrNull ?: return@mapNotNull null
            val name = obj["name"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() } ?: "HEOS Receiver"
            val model = obj["model"]?.jsonPrimitive?.content.orEmpty()
            val ip = obj["ip"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() } ?: fallbackIp
            HeosPlayerInfo(pid = pid, name = name, model = model, ip = ip)
        }
    }

    internal fun parseVolumeUpdate(line: String, expectedPid: Long): ParsedVolumeUpdate? {
        val root = runCatching { CloudClient.json.parseToJsonElement(line).jsonObject }.getOrNull() ?: return null
        val heos = root["heos"]?.jsonObject ?: return null
        val cmd = heos["command"]?.jsonPrimitive?.content ?: return null
        val msg = heos["message"]?.jsonPrimitive?.content ?: return null
        if (msg.contains("command under process", ignoreCase = true)) return null

        val params = msg.split('&').mapNotNull { part ->
            val eq = part.indexOf('=')
            if (eq <= 0) null else part.substring(0, eq) to part.substring(eq + 1)
        }.toMap()

        val pid = params["pid"]?.toLongOrNull()
        if (pid != null && pid != expectedPid) return null

        return when (cmd) {
            "player/get_volume", "player/set_volume", "event/player_volume_changed" -> {
                val vol = params["level"]?.toDoubleOrNull()?.roundToInt()?.coerceIn(0, 100)
                val muteStr = params["mute"] ?: params["state"]
                val muted = when (muteStr?.lowercase()) {
                    "on" -> true
                    "off" -> false
                    else -> null
                }
                if (vol == null && muted == null) null else ParsedVolumeUpdate(volume = vol, muted = muted)
            }
            "player/get_mute", "player/set_mute" -> {
                val muted = when (params["state"]?.lowercase()) {
                    "on" -> true
                    "off" -> false
                    else -> return null
                }
                ParsedVolumeUpdate(muted = muted)
            }
            else -> null
        }
    }
}
