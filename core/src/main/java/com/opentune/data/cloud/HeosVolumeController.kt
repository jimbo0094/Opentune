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

enum class HeosControlProtocol(val label: String) {
    NONE("Disconnected"),
    AVR_TELNET("AVR Master Volume (TCP 23)"),
    HEOS_CLI("HEOS CLI (TCP 1255)"),
}

data class HeosUiState(
    val config: HeosConfig = HeosConfig(),
    val connected: Boolean = false,
    val protocol: HeosControlProtocol = HeosControlProtocol.NONE,
    val volume: Int? = null,
    val muted: Boolean = false,
    val lastError: String? = null,
)

/**
 * Local LAN volume controller for Denon / Marantz AVRs and HEOS speakers.
 *
 * Discovery uses HEOS SSDP + TCP port 1255 (`heos://player/get_players`).
 * For volume control, it automatically prefers Denon/Marantz AVR Master Volume (TCP port 23,
 * `MV` / `MU` commands) which works across ALL inputs (HDMI, eARC, TV Audio, HEOS) on receivers
 * like the Denon AVR-X1800H, and falls back to HEOS CLI (TCP port 1255) for standalone HEOS
 * speakers that do not expose port 23.
 */
object HeosVolumeController {
    private const val TAG = "HeosVolume"
    private const val PREFS_NAME = "neptune_heos"
    private const val K_CONFIG = "config_json"
    private const val AVR_TELNET_PORT = 23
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
    @Volatile private var activeProtocol: HeosControlProtocol = HeosControlProtocol.NONE
    @Volatile private var lastLocalWriteAt: Long = 0L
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
                _state.value = _state.value.copy(
                    connected = false,
                    protocol = HeosControlProtocol.NONE,
                    volume = null,
                    muted = false,
                )
            }
        }
    }

    /** Sets receiver volume (0..100), clamped to [HeosConfig.maxVolumeCap]. */
    fun setVolume(percent: Int) {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        val clamped = clampVolume(percent, cfg.maxVolumeCap)
        lastLocalWriteAt = System.currentTimeMillis()
        _state.value = _state.value.copy(volume = clamped, muted = clamped == 0)

        when (activeProtocol) {
            HeosControlProtocol.AVR_TELNET -> sendRawCommandAsync(formatAvrVolumeCommand(clamped), AVR_TELNET_PORT, "\r")
            HeosControlProtocol.HEOS_CLI -> sendRawCommandAsync("heos://player/set_volume?pid=${cfg.pid}&level=$clamped", HEOS_PORT, "\r\n")
            HeosControlProtocol.NONE -> {
                // Best-effort one-shot while reconnecting: try AVR port 23 first, then HEOS port 1255
                scope.launch {
                    val sentAvr = sendOneShot(cfg.host, AVR_TELNET_PORT, formatAvrVolumeCommand(clamped), "\r")
                    if (!sentAvr) {
                        sendOneShot(cfg.host, HEOS_PORT, "heos://player/set_volume?pid=${cfg.pid}&level=$clamped", "\r\n")
                    }
                }
            }
        }
    }

    /** Adjusts receiver volume up (+1) or down (-1) by [HeosConfig.stepSize], respecting [HeosConfig.maxVolumeCap]. */
    fun adjustVolume(direction: Int) {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        val step = cfg.stepSize.coerceIn(1, 5)
        val cur = _state.value.volume
        if (cur != null) {
            setVolume(cur + if (direction >= 0) step else -step)
        } else if (activeProtocol == HeosControlProtocol.AVR_TELNET) {
            sendRawCommandAsync(if (direction >= 0) "MVUP" else "MVDOWN", AVR_TELNET_PORT, "\r")
        } else if (direction < 0) {
            sendRawCommandAsync("heos://player/volume_down?pid=${cfg.pid}&step=$step", HEOS_PORT, "\r\n")
        } else {
            sendRawCommandAsync("heos://player/get_volume?pid=${cfg.pid}", HEOS_PORT, "\r\n")
        }
    }

    fun toggleMute() {
        setMuted(!_state.value.muted)
    }

    fun setMuted(muted: Boolean) {
        val cfg = _state.value.config
        if (!cfg.enabled || !cfg.isConfigured) return
        lastLocalWriteAt = System.currentTimeMillis()
        _state.value = _state.value.copy(muted = muted)
        when (activeProtocol) {
            HeosControlProtocol.AVR_TELNET -> sendRawCommandAsync(if (muted) "MUON" else "MUOFF", AVR_TELNET_PORT, "\r")
            HeosControlProtocol.HEOS_CLI -> sendRawCommandAsync("heos://player/set_mute?pid=${cfg.pid}&state=${if (muted) "on" else "off"}", HEOS_PORT, "\r\n")
            HeosControlProtocol.NONE -> {
                scope.launch {
                    val sentAvr = sendOneShot(cfg.host, AVR_TELNET_PORT, if (muted) "MUON" else "MUOFF", "\r")
                    if (!sentAvr) {
                        sendOneShot(cfg.host, HEOS_PORT, "heos://player/set_mute?pid=${cfg.pid}&state=${if (muted) "on" else "off"}", "\r\n")
                    }
                }
            }
        }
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
            if (found.isNotEmpty()) break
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

                // Prefer Denon/Marantz AVR Master Volume (TCP 23) — works on HDMI/eARC/TV/HEOS inputs!
                val avrSupported = runAvrTelnetSession(cfg)
                if (!avrSupported && isActive && _state.value.config.enabled) {
                    // Fallback to HEOS CLI (TCP 1255) for standalone HEOS speakers without port 23
                    runHeosCliSession(cfg)
                }

                if (isActive && _state.value.config.enabled) {
                    delay(4_000L)
                }
            }
        }
    }

    /**
     * Connects to Denon/Marantz AVR Control Protocol on TCP port 23.
     * Returns true if port 23 accepted and spoke the AVR protocol; false if unsupported (fallback to HEOS CLI).
     */
    private suspend fun runAvrTelnetSession(cfg: HeosConfig): Boolean {
        var everConnected = false
        try {
            Socket().use { socket ->
                socket.connect(InetSocketAddress(cfg.host, AVR_TELNET_PORT), 2_000)
                socket.soTimeout = 45_000
                socket.keepAlive = true
                val writer = BufferedWriter(OutputStreamWriter(socket.getOutputStream(), Charsets.UTF_8))
                val input = socket.getInputStream()

                synchronized(writeLock) {
                    activeSocket = socket
                    activeWriter = writer
                    activeProtocol = HeosControlProtocol.AVR_TELNET
                }
                everConnected = true
                _state.value = _state.value.copy(
                    connected = true,
                    protocol = HeosControlProtocol.AVR_TELNET,
                    lastError = null,
                )

                synchronized(writeLock) {
                    writeRawLocked(writer, "MV?", "\r")
                    writeRawLocked(writer, "MU?", "\r")
                }

                // Denon AVR frames are CR-delimited (\r), not LF-delimited! Read byte-by-byte / buffered.
                val sb = StringBuilder(64)
                val buf = ByteArray(256)
                while (connectionJob?.isActive == true && !socket.isClosed) {
                    val n = try {
                        input.read(buf)
                    } catch (_: SocketTimeoutException) {
                        synchronized(writeLock) {
                            writeRawLocked(writer, "MV?", "\r")
                        }
                        continue
                    }
                    if (n < 0) break
                    for (i in 0 until n) {
                        val ch = buf[i].toInt().toChar()
                        if (ch == '\r' || ch == '\n') {
                            if (sb.isNotEmpty()) {
                                handleAvrLine(sb.toString())
                                sb.setLength(0)
                            }
                        } else if (sb.length < 128) {
                            sb.append(ch)
                        }
                    }
                }
            }
        } catch (e: Exception) {
            if (everConnected && _state.value.config.enabled) {
                Log.w(TAG, "Denon AVR TCP 23 interrupted: ${e.message}")
                _state.value = _state.value.copy(
                    connected = false,
                    protocol = HeosControlProtocol.NONE,
                    lastError = e.message,
                )
            }
        } finally {
            clearActiveConnection()
        }
        return everConnected
    }

    private suspend fun runHeosCliSession(cfg: HeosConfig) {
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
                    activeProtocol = HeosControlProtocol.HEOS_CLI
                }
                _state.value = _state.value.copy(
                    connected = true,
                    protocol = HeosControlProtocol.HEOS_CLI,
                    lastError = null,
                )

                synchronized(writeLock) {
                    writeRawLocked(writer, "heos://system/register_for_change_events?enable=on", "\r\n")
                    writeRawLocked(writer, "heos://player/get_volume?pid=${cfg.pid}", "\r\n")
                    writeRawLocked(writer, "heos://player/get_mute?pid=${cfg.pid}", "\r\n")
                }

                while (connectionJob?.isActive == true && !socket.isClosed) {
                    val line = try {
                        reader.readLine() ?: break
                    } catch (_: SocketTimeoutException) {
                        synchronized(writeLock) {
                            writeRawLocked(writer, "heos://system/heart_beat", "\r\n")
                        }
                        continue
                    }
                    handleHeosLine(line, cfg.pid)
                }
            }
        } catch (e: Exception) {
            if (_state.value.config.enabled) {
                Log.w(TAG, "HEOS CLI connection interrupted: ${e.message}")
                _state.value = _state.value.copy(
                    connected = false,
                    protocol = HeosControlProtocol.NONE,
                    lastError = e.message,
                )
            }
        } finally {
            clearActiveConnection()
        }
    }

    private fun clearActiveConnection() {
        synchronized(writeLock) {
            activeSocket = null
            activeWriter = null
            activeProtocol = HeosControlProtocol.NONE
        }
        _state.value = _state.value.copy(connected = false, protocol = HeosControlProtocol.NONE)
    }

    private fun stopConnectionLoop() {
        connectionJob?.cancel()
        connectionJob = null
        synchronized(writeLock) {
            runCatching { activeSocket?.close() }
            activeSocket = null
            activeWriter = null
            activeProtocol = HeosControlProtocol.NONE
        }
    }

    private fun sendRawCommandAsync(command: String, fallbackPort: Int, eol: String) {
        scope.launch {
            val sent = synchronized(writeLock) {
                val w = activeWriter ?: return@synchronized false
                runCatching {
                    writeRawLocked(w, command, eol)
                    true
                }.getOrDefault(false)
            }
            if (!sent) {
                val host = _state.value.config.host
                if (host.isNotBlank()) sendOneShot(host, fallbackPort, command, eol)
            }
        }
    }

    private fun sendOneShot(host: String, port: Int, command: String, eol: String): Boolean = runCatching {
        Socket().use { s ->
            s.connect(InetSocketAddress(host, port), 2_000)
            val w = BufferedWriter(OutputStreamWriter(s.getOutputStream(), Charsets.UTF_8))
            writeRawLocked(w, command, eol)
        }
        true
    }.getOrDefault(false)

    private fun writeRawLocked(writer: BufferedWriter, command: String, eol: String) {
        writer.write(command)
        writer.write(eol)
        writer.flush()
    }

    private fun handleAvrLine(raw: String) {
        val update = parseAvrResponse(raw) ?: return
        applyParsedUpdate(update)
    }

    private fun handleHeosLine(line: String, expectedPid: Long) {
        val update = parseVolumeUpdate(line, expectedPid) ?: return
        applyParsedUpdate(update)
    }

    private fun applyParsedUpdate(update: ParsedVolumeUpdate) {
        val prev = _state.value
        val inEchoWindow = System.currentTimeMillis() - lastLocalWriteAt < 450L
        val nextVol = if (inEchoWindow && prev.volume != null) prev.volume else (update.volume ?: prev.volume)
        val nextMuted = if (inEchoWindow) prev.muted else (update.muted ?: prev.muted)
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

    /** Formats a 0..98 volume level as Denon/Marantz AVR `MVxx` (e.g. `MV05`, `MV45`). */
    internal fun formatAvrVolumeCommand(percent: Int): String =
        "MV%02d".format(percent.coerceIn(0, 98))

    /** Parses Denon/Marantz AVR Telnet lines (`MV45`, `MV455`, `MUON`, `MUOFF`; ignores `MVMAX`). */
    internal fun parseAvrResponse(rawLine: String): ParsedVolumeUpdate? {
        val line = rawLine.trim().uppercase()
        if (line.isEmpty()) return null
        if (line == "MUON") return ParsedVolumeUpdate(muted = true)
        if (line == "MUOFF") return ParsedVolumeUpdate(muted = false)
        if (line.startsWith("MVMAX")) return null
        if (line.startsWith("MV")) {
            val digits = line.substring(2)
            if (digits.length == 2 && digits.all { it.isDigit() }) {
                return ParsedVolumeUpdate(volume = digits.toInt().coerceIn(0, 98))
            }
            if (digits.length == 3 && digits.all { it.isDigit() }) {
                // 3 digits represent half-dB step, e.g. MV455 = 45.5 -> 46 (or 45.0 -> 45)
                val tenths = digits.toInt() / 10.0
                return ParsedVolumeUpdate(volume = tenths.roundToInt().coerceIn(0, 98))
            }
        }
        return null
    }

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
