package com.opentune.data.cloud

import android.content.Context
import android.media.AudioManager
import androidx.media3.common.Player
import com.opentune.data.DebugLog as Log
import com.opentune.data.Http
import com.opentune.data.model.Song
import com.opentune.playback.PlayerConnection
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.math.roundToInt

enum class CloudConnectStatus {
    DISCONNECTED,
    CONNECTING,
    CONNECTED,
}

data class CloudConnectUiState(
    val status: CloudConnectStatus = CloudConnectStatus.DISCONNECTED,
    val myDeviceId: String? = null,
    val devices: List<CloudConnectDevice> = emptyList(),
    /** Explicit target device ID. Null = automatic (mirrors whichever other device is playing while local is idle). */
    val selectedDeviceId: String? = null,
    /** Offline TVs reachable directly over the phone's current Wi-Fi LAN (used when serverCanWake == false). */
    val lanReachableDeviceIds: Set<String> = emptySet(),
    /** Device ID currently being woken from standby. */
    val wakingDeviceId: String? = null,
    val error: String? = null,
) {
    /** Other online devices on this account (excluding this device). */
    val otherDevices: List<CloudConnectDevice>
        get() = devices.filter { it.deviceId != myDeviceId && it.online }

    /** Offline Android TVs visible for Wake-to-Play (always when server shares LAN, otherwise only on same Wi-Fi). */
    val standbyWakeableDevices: List<CloudConnectDevice>
        get() = devices.filter {
            it.deviceId != myDeviceId &&
                !it.online &&
                it.wakeable &&
                (it.serverCanWake || it.deviceId in lanReachableDeviceIds)
        }

    /** All registered Android TVs (online or standby) for Wake-to-Play pairing management. */
    val registeredTvDevices: List<CloudConnectDevice>
        get() = devices.filter { it.deviceId != myDeviceId && it.wakeable }

    /** Resolves which remote device (if any) the player UI should mirror and control. */
    fun activeRemoteDevice(localPlaying: Boolean): CloudConnectDevice? {
        if (status == CloudConnectStatus.DISCONNECTED) return null
        val others = otherDevices
        if (others.isEmpty()) return null
        if (selectedDeviceId != null && selectedDeviceId == myDeviceId) return null
        if (selectedDeviceId != null) {
            return others.firstOrNull { it.deviceId == selectedDeviceId }
        }
        if (!localPlaying) {
            return others.firstOrNull { it.state?.playing == true || it.state?.wants == true }
        }
        return null
    }
}

/**
 * Real-time Spotify-style NepTune Connect engine over `/v1/connect/ws`.
 *
 * Publishes local playback state, executes incoming remote commands and playback transfers,
 * silences local playback when another device takes over, and exposes global remote control
 * for the phone/TV UI.
 */
object CloudConnect {
    private const val TAG = "CloudConnect"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mainScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val wsClient by lazy {
        Http.client.newBuilder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .build()
    }

    private val _state = MutableStateFlow(CloudConnectUiState())
    val state: StateFlow<CloudConnectUiState> = _state.asStateFlow()

    private val receivedAtByDevice = ConcurrentHashMap<String, Long>()
    private val lastRemoteVolumeWriteAt = ConcurrentHashMap<String, Long>()
    private val offlineGraceJobs = ConcurrentHashMap<String, Job>()
    private val localPairingSessions = ConcurrentHashMap<String, AndroidTvWakeClient.LocalPairingSession>()

    @Volatile private var initialized = false
    @Volatile private var appContext: Context? = null
    @Volatile private var audioManager: AudioManager? = null
    @Volatile private var attachedPlayer: PlayerConnection? = null
    @Volatile private var activeWs: WebSocket? = null
    @Volatile private var intentionalClose = false
    @Volatile private var applyingCloudCommand = false
    @Volatile private var localTakeoverAt = 0L
    @Volatile private var lastAuthRefreshAttemptAt = 0L
    @Volatile private var pendingIncomingTransfer: Pair<JsonObject, Long>? = null
    @Volatile private var pendingIncomingCommand: Pair<JsonObject, Long>? = null
    @Volatile private var executingIncomingPlayback = false
    @Volatile private var lastServerActivityAt = 0L
    @Volatile private var connectStartedAt = 0L

    private var reconnectAttempt = 0
    private var connectJob: Job? = null
    private var reconnectJob: Job? = null
    private var keepaliveJob: Job? = null
    private var livenessProbeJob: Job? = null
    private var broadcastJob: Job? = null
    private var playerObserverJob: Job? = null
    private var lastPlaybackPushJob: Job? = null
    private var lanProbeJob: Job? = null
    private var wakeTimeoutJob: Job? = null

    /** True while an incoming Wake-to-Play transfer/command is queued or executing (prevents startup loadPausedQueue from clobbering it). */
    fun hasPendingIncomingPlayback(): Boolean {
        val now = System.currentTimeMillis()
        val hasTransfer = pendingIncomingTransfer?.let { now - it.second < 30_000L } == true
        val hasCmd = pendingIncomingCommand?.let { now - it.second < 30_000L } == true
        return executingIncomingPlayback || hasTransfer || hasCmd
    }

    fun init(context: Context) {
        if (initialized) return
        initialized = true
        appContext = context.applicationContext
        audioManager = context.getSystemService(AudioManager::class.java)

        // React immediately to Wi-Fi <-> mobile data switches or regained connectivity
        runCatching {
            val cm = context.getSystemService(android.net.ConnectivityManager::class.java)
            cm?.registerDefaultNetworkCallback(object : android.net.ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: android.net.Network) {
                    if (!CloudStore.isAuthenticated || intentionalClose) return
                    // Probe or reconnect immediately: after TV/phone standby, the old TCP socket
                    // is often half-open even while status still reads CONNECTED.
                    ensureConnected()
                    probeOfflineTvsOnLan(_state.value.devices)
                }

                override fun onLost(network: android.net.Network) {
                    // Let socket failure / next onAvailable drive fast reconnect without lingering backoff
                    reconnectAttempt = 0
                    if (_state.value.lanReachableDeviceIds.isNotEmpty()) {
                        _state.value = _state.value.copy(lanReachableDeviceIds = emptySet())
                    }
                }
            })
        }.onFailure { Log.w(TAG, "Could not register network callback", it) }

        scope.launch {
            var lastKey: Pair<Boolean, String?>? = null
            CloudStore.state.collect { cloud ->
                val key = cloud.authenticated to cloud.serverUrl
                if (key == lastKey) return@collect
                lastKey = key
                if (cloud.authenticated && !cloud.serverUrl.isNullOrBlank()) {
                    reconnectAttempt = 0
                    connect()
                } else {
                    disconnect()
                }
            }
        }
    }

    /**
     * Ensures WebSocket is genuinely alive and pulls latest delta sync.
     *
     * If [forceReconnect] is true (e.g. TV woke via `opentune://open`), tears down any stale
     * socket immediately so the server sees the device online and delivers buffered wake frames.
     * Otherwise, when status reads CONNECTED, sends a fast ping/pong probe (2s timeout) so
     * half-open zombie sockets left behind by Android standby/Doze are replaced immediately.
     */
    fun ensureConnected(forceReconnect: Boolean = false) {
        if (!CloudStore.isAuthenticated) return
        intentionalClose = false
        scope.launch { CloudSync.pullDelta() }

        val now = System.currentTimeMillis()
        val st = _state.value.status

        if (forceReconnect) {
            // Avoid interrupting a brand-new cold-start handshake that just began < 1.5s ago
            if (st == CloudConnectStatus.CONNECTING && now - connectStartedAt < 1_500L) return
            reconnectAttempt = 0
            connect(cancelExisting = true)
            return
        }

        when (st) {
            CloudConnectStatus.DISCONNECTED -> {
                reconnectAttempt = 0
                connect()
            }
            CloudConnectStatus.CONNECTING -> {
                if (now - connectStartedAt > 6_000L) {
                    Log.w(TAG, "Connect WS stuck in CONNECTING; restarting")
                    reconnectAttempt = 0
                    connect(cancelExisting = true)
                }
            }
            CloudConnectStatus.CONNECTED -> {
                val ws = activeWs
                if (ws == null) {
                    reconnectAttempt = 0
                    connect(cancelExisting = true)
                    return
                }
                // Already heard from server within the last 2 seconds — definitely alive
                if (now - lastServerActivityAt < 2_000L) return
                if (livenessProbeJob?.isActive == true) return
                livenessProbeJob = scope.launch {
                    val probeAt = System.currentTimeMillis()
                    val sent = sendFrame(ws, buildJsonObject {
                        put("type", "ping")
                        put("c", probeAt)
                    })
                    if (!sent) {
                        if (activeWs === ws) {
                            Log.w(TAG, "Liveness ping send failed; reconnecting")
                            reconnectAttempt = 0
                            connect(cancelExisting = true)
                        }
                        return@launch
                    }
                    delay(2_000L)
                    if (activeWs === ws && lastServerActivityAt < probeAt && !intentionalClose && CloudStore.isAuthenticated) {
                        Log.w(TAG, "Connect WS failed liveness probe (zombie socket); reconnecting")
                        reconnectAttempt = 0
                        connect(cancelExisting = true)
                    }
                }
            }
        }
    }

    /** Attaches the active [PlayerConnection] so Connect publishes local state and executes remote commands. */
    fun attachPlayer(player: PlayerConnection) {
        if (attachedPlayer === player) return
        attachedPlayer = player
        // Replay any Wake-to-Play transfer/command that arrived while the app was cold-starting
        val now = System.currentTimeMillis()
        pendingIncomingTransfer?.let { (msg, ts) ->
            pendingIncomingTransfer = null
            if (now - ts < 30_000L) handleIncomingTransfer(msg)
        }
        pendingIncomingCommand?.let { (msg, ts) ->
            pendingIncomingCommand = null
            if (now - ts < 30_000L) handleIncomingCommand(msg)
        }
        playerObserverJob?.cancel()
        playerObserverJob = scope.launch {
            // Publish local state whenever track, play state, queue, shuffle, or repeat changes
            launch {
                var prevPlaying = false
                player.isPlaying.collect { playing ->
                    if (playing && !prevPlaying && !applyingCloudCommand) {
                        localTakeoverAt = System.currentTimeMillis()
                        val myId = _state.value.myDeviceId
                        if (myId != null && _state.value.selectedDeviceId != myId) {
                            _state.value = _state.value.copy(selectedDeviceId = myId)
                        }
                    }
                    val justPaused = prevPlaying && !playing
                    prevPlaying = playing
                    publishLocalPlaybackState()
                    // Only push last_playback on pause if this device was genuinely playing locally
                    if (justPaused && !applyingCloudCommand && player.queue.value.isNotEmpty()) {
                        scheduleLastPlaybackPush(player, delayMs = 600L)
                    }
                }
            }
            launch {
                player.currentSong.collect { song ->
                    publishLocalPlaybackState()
                    // Never push a stale paused queue restored at startup; only push active local playback!
                    if (song != null && !applyingCloudCommand && (player.isPlaying.value || player.playWhenReady.value)) {
                        scheduleLastPlaybackPush(player, delayMs = 1_500L)
                    }
                }
            }
            launch {
                player.queue.collect {
                    publishLocalPlaybackState()
                }
            }
            launch {
                player.shuffleEnabled.collect {
                    publishLocalPlaybackState()
                }
            }
            launch {
                player.repeatMode.collect {
                    publishLocalPlaybackState()
                }
            }
            // Periodic 20s last_playback checkpoint while locally playing
            launch {
                while (isActive) {
                    delay(20_000L)
                    if (CloudStore.isAuthenticated && player.isPlaying.value && !applyingCloudCommand) {
                        val songs = player.queue.value
                        val idx = player.currentIndex.value
                        val posMs = runCatching {
                            var p = 0L
                            kotlinx.coroutines.withContext(Dispatchers.Main.immediate) { p = player.currentPositionMs() }
                            p
                        }.getOrDefault(0L)
                        if (songs.isNotEmpty()) {
                            CloudSync.pushLastPlayback(songs, idx, posMs)
                        }
                    }
                }
            }
        }
        publishLocalPlaybackState()
    }

    private fun scheduleLastPlaybackPush(player: PlayerConnection, delayMs: Long) {
        lastPlaybackPushJob?.cancel()
        lastPlaybackPushJob = scope.launch {
            delay(delayMs)
            if (!CloudStore.isAuthenticated || applyingCloudCommand) return@launch
            val songs = player.queue.value
            if (songs.isEmpty()) return@launch
            val idx = player.currentIndex.value
            val posMs = runCatching {
                var p = 0L
                kotlinx.coroutines.withContext(Dispatchers.Main.immediate) { p = player.currentPositionMs() }
                p
            }.getOrDefault(0L)
            CloudSync.pushLastPlayback(songs, idx, posMs)
        }
    }

    fun isApplyingCommand(): Boolean = applyingCloudCommand

    fun connect(forceTokenRefresh: Boolean = false, cancelExisting: Boolean = false) {
        val serverUrl = CloudStore.currentServerUrl()
        if (serverUrl.isNullOrBlank() || !CloudStore.isAuthenticated) {
            disconnect()
            return
        }

        disconnectSocket(markIntentional = true, updateStatus = false, cancel = cancelExisting)
        intentionalClose = false
        connectStartedAt = System.currentTimeMillis()
        _state.value = _state.value.copy(status = CloudConnectStatus.CONNECTING, error = null)

        connectJob?.cancel()
        connectJob = scope.launch {
            val needRefresh = forceTokenRefresh || CloudStore.isAccessTokenExpired()
            val token = if (needRefresh) {
                CloudClient.ensureFreshAccessToken(forceRefresh = true) ?: CloudStore.currentAccessToken()
            } else {
                CloudStore.currentAccessToken()
            }

            if (intentionalClose || !CloudStore.isAuthenticated) return@launch
            if (token.isNullOrBlank()) {
                handleSocketClosed(0, "Missing access token")
                return@launch
            }

            val sock = openSocket(serverUrl, token)
            // Watchdog: if welcome never arrives within 15s (e.g. TV woke before Wi-Fi settled), abort & retry
            delay(15_000L)
            if (activeWs === sock && _state.value.status == CloudConnectStatus.CONNECTING && !intentionalClose) {
                Log.w(TAG, "Connect WS handshake timed out; retrying")
                runCatching { sock.cancel() }
                handleSocketClosed(0, "Connection timed out")
            }
        }
    }

    private fun openSocket(serverUrl: String, token: String): WebSocket {
        val wsUrl = wsUrlFor(serverUrl)
        val req = Request.Builder().url(wsUrl).build()
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (activeWs !== webSocket) return
                reconnectAttempt = 0
                val freshToken = CloudStore.currentAccessToken() ?: token
                sendFrame(
                    webSocket,
                    buildJsonObject {
                        put("type", "auth")
                        put("token", freshToken)
                        put("capabilities", buildJsonArray {
                            add(kotlinx.serialization.json.JsonPrimitive("playback"))
                            add(kotlinx.serialization.json.JsonPrimitive("queue"))
                            add(kotlinx.serialization.json.JsonPrimitive("volume"))
                        })
                    },
                )
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (activeWs !== webSocket) return
                handleMessage(webSocket, text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (activeWs !== webSocket) return
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (activeWs !== webSocket) return
                handleSocketClosed(code)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (activeWs !== webSocket) return
                Log.w(TAG, "Connect WS failure: ${t.message}")
                handleSocketClosed(0, t.message)
            }
        }
        val createdSocket = wsClient.newWebSocket(req, listener)
        activeWs = createdSocket
        return createdSocket
    }

    fun disconnect() {
        clearOfflineGrace()
        disconnectSocket(markIntentional = true, updateStatus = true)
        _state.value = CloudConnectUiState()
    }

    private fun disconnectSocket(markIntentional: Boolean, updateStatus: Boolean, cancel: Boolean = false) {
        intentionalClose = markIntentional
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        keepaliveJob?.cancel()
        keepaliveJob = null
        livenessProbeJob?.cancel()
        livenessProbeJob = null
        broadcastJob?.cancel()
        broadcastJob = null
        val old = activeWs
        activeWs = null
        if (old != null) {
            runCatching {
                if (cancel) old.cancel() else old.close(1000, "client disconnect")
            }
        }
        if (updateStatus) {
            _state.value = _state.value.copy(status = CloudConnectStatus.DISCONNECTED)
        }
    }

    private fun handleSocketClosed(code: Int, errorMsg: String? = null) {
        activeWs = null
        keepaliveJob?.cancel()
        keepaliveJob = null
        livenessProbeJob?.cancel()
        livenessProbeJob = null
        broadcastJob?.cancel()
        broadcastJob = null
        _state.value = _state.value.copy(
            status = CloudConnectStatus.DISCONNECTED,
            error = errorMsg,
        )
        if (intentionalClose || !CloudStore.isAuthenticated) return
        if (code == 4003) return

        // On 4001 (expired JWT), refresh the token and reconnect — and NEVER stop retrying if server is temporarily restarting!
        if (code == 4001) {
            val now = System.currentTimeMillis()
            val canRefreshImmediately = now - lastAuthRefreshAttemptAt >= 10_000L
            if (canRefreshImmediately) {
                lastAuthRefreshAttemptAt = now
                reconnectJob?.cancel()
                reconnectJob = scope.launch {
                    val fresh = CloudClient.ensureFreshAccessToken(forceRefresh = true)
                    if (!fresh.isNullOrBlank() && !intentionalClose && CloudStore.isAuthenticated) {
                        reconnectAttempt = 0
                        connect(forceTokenRefresh = false)
                    } else if (!intentionalClose && CloudStore.isAuthenticated) {
                        val waitMs = min(30_000L, 2_000L * (1L shl min(reconnectAttempt, 4)))
                        reconnectAttempt++
                        delay(waitMs)
                        if (!intentionalClose && CloudStore.isAuthenticated) {
                            connect(forceTokenRefresh = true)
                        }
                    }
                }
                return
            }
        }

        val waitMs = min(30_000L, 1_500L * (1L shl min(reconnectAttempt, 5)))
        reconnectAttempt++
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(waitMs)
            if (!intentionalClose && CloudStore.isAuthenticated) {
                connect(forceTokenRefresh = code == 4001)
            }
        }
    }

    private fun wsUrlFor(httpBase: String): String {
        val clean = httpBase.trimEnd('/')
        val wsBase = when {
            clean.startsWith("https://", ignoreCase = true) -> "wss://" + clean.substring(8)
            clean.startsWith("http://", ignoreCase = true) -> "ws://" + clean.substring(7)
            else -> "wss://$clean"
        }
        return "$wsBase/v1/connect/ws"
    }

    private fun sendFrame(socket: WebSocket?, payload: JsonObject): Boolean {
        val ws = socket ?: activeWs ?: return false
        return runCatching { ws.send(payload.toString()) }.getOrDefault(false)
    }

    private fun clearOfflineGrace(deviceId: String? = null) {
        if (deviceId != null) {
            offlineGraceJobs.remove(deviceId)?.cancel()
        } else {
            offlineGraceJobs.values.forEach { it.cancel() }
            offlineGraceJobs.clear()
        }
    }

    private fun handleMessage(ws: WebSocket, text: String) {
        lastServerActivityAt = System.currentTimeMillis()
        val msg = runCatching { CloudClient.json.parseToJsonElement(text).jsonObject }.getOrNull() ?: return
        when (msg["type"]?.jsonPrimitive?.content) {
            "pong" -> Unit

            "welcome" -> {
                val deviceId = msg["deviceId"]?.jsonPrimitive?.content ?: CloudStore.state.value.deviceId
                _state.value = _state.value.copy(
                    status = CloudConnectStatus.CONNECTED,
                    myDeviceId = deviceId,
                    error = null,
                )
                scope.launch { CloudSync.pullDelta() }
                if (CloudStore.state.value.platform == "android-tv") {
                    scope.launch {
                        val lanIp = AndroidTvWakeClient.detectLocalLanIpv4()
                        if (!lanIp.isNullOrBlank()) {
                            runCatching {
                                CloudClient.registerTv(
                                    lanIp = lanIp,
                                    deviceId = deviceId,
                                    deviceName = CloudStore.state.value.deviceName,
                                    appLink = "opentune://open",
                                )
                            }.onFailure { Log.w(TAG, "TV LAN registration failed: ${it.message}") }
                        }
                    }
                }
                keepaliveJob?.cancel()
                keepaliveJob = scope.launch {
                    while (isActive && activeWs === ws) {
                        delay(20_000L)
                        if (activeWs !== ws) break
                        val pingAt = System.currentTimeMillis()
                        val sent = sendFrame(ws, buildJsonObject {
                            put("type", "ping")
                            put("c", pingAt)
                        })
                        if (!sent) {
                            if (activeWs === ws) {
                                Log.w(TAG, "Keepalive ping send failed; reconnecting")
                                runCatching { ws.cancel() }
                                handleSocketClosed(0, "Connection lost")
                            }
                            break
                        }
                        // Verify server replies with pong within 6s; catches half-open TCP zombie sockets
                        delay(6_000L)
                        if (activeWs === ws && lastServerActivityAt < pingAt) {
                            Log.w(TAG, "Keepalive pong timeout (zombie socket); reconnecting")
                            runCatching { ws.cancel() }
                            handleSocketClosed(0, "Connection timed out")
                            break
                        }
                    }
                }
                publishLocalPlaybackState()
                broadcastJob?.cancel()
                broadcastJob = scope.launch {
                    while (isActive && activeWs === ws) {
                        delay(5_000L)
                        if (attachedPlayer?.isPlaying?.value == true) {
                            publishLocalPlaybackState()
                        }
                    }
                }
            }

            "presence.list" -> {
                val arr = msg["devices"] as? JsonArray ?: return
                val incoming = arr.mapNotNull {
                    runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectDevice>(it) }.getOrNull()
                }
                val current = _state.value
                val prevMap = current.devices.associateBy { it.deviceId }
                val merged = incoming.map { d ->
                    clearOfflineGrace(d.deviceId)
                    d.copy(state = if (d.online) (d.state ?: prevMap[d.deviceId]?.state) else null)
                }.toMutableList()

                // Clear waking spinner once the TV comes back online
                val nextWaking = current.wakingDeviceId?.takeIf { wid ->
                    merged.none { it.deviceId == wid && it.online }
                }
                if (nextWaking == null) {
                    wakeTimeoutJob?.cancel()
                    wakeTimeoutJob = null
                }

                // 6-second offline grace for currently selected remote device (only if completely absent)
                val selected = current.selectedDeviceId
                if (selected != null && selected != current.myDeviceId && merged.none { it.deviceId == selected }) {
                    val prevSelected = prevMap[selected]
                    if (prevSelected != null) {
                        merged.add(prevSelected)
                        if (!offlineGraceJobs.containsKey(selected)) {
                            offlineGraceJobs[selected] = scope.launch {
                                delay(6_000L)
                                offlineGraceJobs.remove(selected)
                                val s = _state.value
                                _state.value = s.copy(
                                    devices = s.devices.filterNot { it.deviceId == selected },
                                    selectedDeviceId = if (s.selectedDeviceId == selected) null else s.selectedDeviceId,
                                )
                            }
                        }
                    }
                }

                val keepSelected = current.selectedDeviceId != null && (
                    current.selectedDeviceId == current.myDeviceId ||
                        current.selectedDeviceId == nextWaking ||
                        merged.any { it.deviceId == current.selectedDeviceId && it.online }
                    )
                _state.value = current.copy(
                    devices = merged,
                    selectedDeviceId = if (keepSelected) current.selectedDeviceId else null,
                    wakingDeviceId = nextWaking,
                )
                probeOfflineTvsOnLan(merged)
            }

            "playback.state" -> {
                val from = msg["from"]?.jsonPrimitive?.content ?: return
                clearOfflineGrace(from)
                val now = System.currentTimeMillis()
                receivedAtByDevice[from] = now

                val track = msg["track"]?.takeIf { it !is JsonNull }?.let {
                    runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectTrack>(it) }.getOrNull()
                }
                val queue = (msg["queue"] as? JsonArray)?.mapNotNull {
                    runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectTrack>(it) }.getOrNull()
                }.orEmpty()
                val playing = msg["playing"]?.jsonPrimitive?.booleanOrNull == true
                val wants = msg["wants"]?.jsonPrimitive?.booleanOrNull ?: playing
                val nextState = CloudPlaybackState(
                    track = track,
                    private = msg["private"]?.jsonPrimitive?.booleanOrNull == true,
                    playing = playing,
                    wants = wants,
                    pos = msg["pos"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
                    queue = queue,
                    volume = msg["volume"]?.jsonPrimitive?.intOrNull,
                    muted = msg["muted"]?.jsonPrimitive?.booleanOrNull == true,
                    shuffle = msg["shuffle"]?.jsonPrimitive?.booleanOrNull == true,
                    repeat = msg["repeat"]?.jsonPrimitive?.content ?: "off",
                    quality = msg["quality"]?.jsonPrimitive?.content,
                    serverTime = msg["serverTime"]?.jsonPrimitive?.longOrNull ?: now,
                )

                val cur = _state.value
                val otherStartedPlaying = from != cur.myDeviceId && (nextState.playing || nextState.wants)
                val outsideGrace = now - localTakeoverAt > 2_500L

                if (otherStartedPlaying && outsideGrace) {
                    val p = attachedPlayer
                    if (p != null && (p.isPlaying.value || p.playWhenReady.value)) {
                        mainScope.launch {
                            runAsCloudCommand { p.pause() }
                        }
                    }
                }

                val inVolEchoWindow = now - (lastRemoteVolumeWriteAt[from] ?: 0L) < 1_000L
                val updatedDevices = if (cur.devices.any { it.deviceId == from }) {
                    cur.devices.map { d ->
                        if (d.deviceId == from) {
                            val effectiveState = if (inVolEchoWindow && d.state?.volume != null) {
                                nextState.copy(volume = d.state.volume, muted = d.state.muted)
                            } else nextState
                            d.copy(online = true, active = effectiveState.playing, state = effectiveState)
                        } else d
                    }
                } else cur.devices

                val nextSelected = if (otherStartedPlaying && outsideGrace && (cur.selectedDeviceId == null || cur.selectedDeviceId == cur.myDeviceId)) {
                    from
                } else {
                    cur.selectedDeviceId
                }

                val nextWaking = if (cur.wakingDeviceId == from) {
                    wakeTimeoutJob?.cancel()
                    wakeTimeoutJob = null
                    null
                } else {
                    cur.wakingDeviceId
                }

                _state.value = cur.copy(
                    devices = updatedDevices,
                    selectedDeviceId = nextSelected,
                    wakingDeviceId = nextWaking,
                )
            }

            "playback.command" -> handleIncomingCommand(msg)
            "playback.transfer" -> handleIncomingTransfer(msg)

            "sync.invalidate" -> {
                scope.launch { CloudSync.pullDelta() }
            }

            "vault.updated" -> {
                scope.launch {
                    if (CloudStore.state.value.vaultUnlocked) {
                        CloudStore.refreshVault()
                    }
                }
            }
        }
    }

    private inline fun <T> runAsCloudCommand(block: () -> T): T {
        applyingCloudCommand = true
        return try {
            block()
        } finally {
            applyingCloudCommand = false
        }
    }

    private fun handleIncomingCommand(msg: JsonObject) {
        val from = msg["from"]?.jsonPrimitive?.content.orEmpty()
        val id = msg["id"]?.jsonPrimitive?.content.orEmpty()
        val action = msg["action"]?.jsonPrimitive?.content ?: return
        val player = attachedPlayer
        if (player == null) {
            if (action == "play" || action == "playTrack" || action == "toggle") {
                pendingIncomingCommand = msg to System.currentTimeMillis()
            }
            return
        }

        mainScope.launch {
            executingIncomingPlayback = action == "play" || action == "playTrack" || action == "toggle"
            try {
                if (!player.connected.value) {
                    withTimeoutOrNull(12_000L) { player.connected.first { it } }
                }
                var ok = true
                runAsCloudCommand {
                    try {
                        when (action) {
                            "play" -> {
                                localTakeoverAt = System.currentTimeMillis()
                                _state.value = _state.value.copy(selectedDeviceId = _state.value.myDeviceId)
                                player.play()
                            }
                            "pause" -> {
                                localTakeoverAt = 0L
                                player.pause()
                            }
                            "toggle" -> {
                                if (!player.playWhenReady.value) {
                                    localTakeoverAt = System.currentTimeMillis()
                                    _state.value = _state.value.copy(selectedDeviceId = _state.value.myDeviceId)
                                }
                                player.togglePlayPause()
                            }
                            "next" -> player.skipNext()
                            "previous" -> player.skipPrevious()
                            "seek" -> {
                                val posSec = msg["pos"]?.jsonPrimitive?.doubleOrNull
                                if (posSec != null) player.seekTo((posSec * 1000.0).toLong().coerceAtLeast(0L))
                            }
                            "volume" -> {
                                val raw = msg["value"]?.jsonPrimitive?.doubleOrNull
                                if (raw != null) {
                                    val pct = if (raw > 0.0 && raw < 1.0) (raw * 100.0).roundToInt() else raw.roundToInt()
                                    setDeviceVolumePercent(pct)
                                }
                            }
                            "mute" -> {
                                if (HeosVolumeController.isActive()) {
                                    val explicit = msg["value"]?.jsonPrimitive?.booleanOrNull
                                    if (explicit != null) HeosVolumeController.setMuted(explicit)
                                    else HeosVolumeController.toggleMute()
                                } else {
                                    audioManager?.adjustStreamVolume(
                                        AudioManager.STREAM_MUSIC,
                                        AudioManager.ADJUST_TOGGLE_MUTE,
                                        0,
                                    )
                                }
                            }
                            "shuffle" -> {
                                val want = msg["value"]?.jsonPrimitive?.booleanOrNull
                                if (want == null || want != player.shuffleEnabled.value) {
                                    player.toggleShuffle()
                                }
                            }
                            "repeat" -> {
                                val mode = msg["mode"]?.jsonPrimitive?.content
                                val target = when (mode) {
                                    "all" -> Player.REPEAT_MODE_ALL
                                    "one" -> Player.REPEAT_MODE_ONE
                                    else -> Player.REPEAT_MODE_OFF
                                }
                                var guard = 0
                                while (player.repeatMode.value != target && guard < 3) {
                                    player.cycleRepeatMode()
                                    guard++
                                }
                            }
                            "playTrack" -> {
                                val track = msg["track"]?.let {
                                    runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectTrack>(it) }.getOrNull()
                                }
                                if (track != null) {
                                    localTakeoverAt = System.currentTimeMillis()
                                    _state.value = _state.value.copy(selectedDeviceId = _state.value.myDeviceId)
                                    player.play(track.toSong())
                                } else ok = false
                            }
                            "addToQueue" -> {
                                val track = msg["track"]?.let {
                                    runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectTrack>(it) }.getOrNull()
                                }
                                val tracks = (msg["tracks"] as? JsonArray)?.mapNotNull {
                                    runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectTrack>(it) }.getOrNull()
                                }.orEmpty()
                                if (track != null) player.addToQueue(track.toSong())
                                else tracks.forEach { player.addToQueue(it.toSong()) }
                            }
                            "jump" -> {
                                val idx = msg["index"]?.jsonPrimitive?.intOrNull
                                val currentIdx = player.currentIndex.value
                                if (idx != null) {
                                    val absIdx = currentIdx + 1 + idx
                                    if (absIdx in player.queue.value.indices) {
                                        player.playQueueItem(absIdx)
                                    } else if (idx in player.queue.value.indices) {
                                        player.playQueueItem(idx)
                                    } else ok = false
                                } else ok = false
                            }
                            "remove" -> {
                                val idx = msg["index"]?.jsonPrimitive?.intOrNull
                                val currentIdx = player.currentIndex.value
                                if (idx != null) {
                                    val absIdx = currentIdx + 1 + idx
                                    if (absIdx in player.queue.value.indices) player.removeQueueItem(absIdx)
                                    else ok = false
                                } else ok = false
                            }
                            "move" -> {
                                val fromIdx = msg["fromIndex"]?.jsonPrimitive?.intOrNull
                                val toIdx = msg["toIndex"]?.jsonPrimitive?.intOrNull
                                val base = player.currentIndex.value + 1
                                if (fromIdx != null && toIdx != null) {
                                    player.moveQueueItem(base + fromIdx, base + toIdx)
                                } else ok = false
                            }
                            "clearQueue" -> player.replaceUpcoming(emptyList())
                            else -> ok = false
                        }
                    } catch (e: Exception) {
                        Log.w(TAG, "Failed executing remote command $action", e)
                        ok = false
                    }
                }
                if (from.isNotEmpty() && id.isNotEmpty()) {
                    sendFrame(activeWs, buildJsonObject {
                        put("type", "playback.ack")
                        put("to", from)
                        put("id", id)
                        put("ok", ok)
                    })
                }
                delay(200L)
                publishLocalPlaybackState()
            } finally {
                executingIncomingPlayback = false
            }
        }
    }

    private fun handleIncomingTransfer(msg: JsonObject) {
        val from = msg["from"]?.jsonPrimitive?.content.orEmpty()
        val id = msg["id"]?.jsonPrimitive?.content.orEmpty()
        val player = attachedPlayer
        if (player == null) {
            pendingIncomingTransfer = msg to System.currentTimeMillis()
            return
        }
        val tracks = (msg["queue"] as? JsonArray)?.mapNotNull {
            runCatching { CloudClient.json.decodeFromJsonElement<CloudConnectTrack>(it) }.getOrNull()
        }.orEmpty()
        if (tracks.isEmpty()) return
        val index = (msg["index"]?.jsonPrimitive?.intOrNull ?: 0).coerceIn(0, tracks.lastIndex)
        val posMs = ((msg["pos"]?.jsonPrimitive?.doubleOrNull ?: 0.0) * 1000.0).toLong().coerceAtLeast(0L)
        val playing = msg["playing"]?.jsonPrimitive?.booleanOrNull != false

        mainScope.launch {
            executingIncomingPlayback = true
            try {
                if (playing && CloudStore.state.value.platform == "android-tv") {
                    @Suppress("DEPRECATION")
                    runCatching {
                        val pm = appContext?.getSystemService(android.os.PowerManager::class.java)
                        if (pm != null && !pm.isInteractive) {
                            val lock = pm.newWakeLock(
                                android.os.PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                                    android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP or
                                    android.os.PowerManager.ON_AFTER_RELEASE,
                                "OpenTune:ConnectWake",
                            )
                            lock.acquire(4_000L)
                        }
                    }
                }
                if (!player.connected.value) {
                    withTimeoutOrNull(12_000L) { player.connected.first { it } }
                }
                localTakeoverAt = System.currentTimeMillis()
                _state.value = _state.value.copy(selectedDeviceId = _state.value.myDeviceId)
                runAsCloudCommand {
                    player.playAll(
                        songs = tracks.map { it.toSong() },
                        startIndex = index,
                        startPositionMs = posMs,
                        fromList = false,
                    )
                    if (!playing) player.pause()
                }
                if (from.isNotEmpty() && id.isNotEmpty()) {
                    sendFrame(activeWs, buildJsonObject {
                        put("type", "playback.ack")
                        put("to", from)
                        put("id", id)
                        put("ok", true)
                    })
                }
                delay(250L)
                publishLocalPlaybackState()
            } finally {
                executingIncomingPlayback = false
            }
        }
    }

    fun publishLocalPlaybackState() {
        val ws = activeWs ?: return
        if (_state.value.status != CloudConnectStatus.CONNECTED) return
        val player = attachedPlayer ?: return

        mainScope.launch {
            val current = player.currentSong.value
            val allQueue = player.queue.value
            val currentIdx = player.currentIndex.value
            val upcoming = if (currentIdx in allQueue.indices) {
                allQueue.drop(currentIdx + 1).take(100)
            } else {
                emptyList()
            }
            val posSec = player.currentPositionMs().coerceAtLeast(0L) / 1000.0
            val repeatStr = when (player.repeatMode.value) {
                Player.REPEAT_MODE_ALL -> "all"
                Player.REPEAT_MODE_ONE -> "one"
                else -> "off"
            }
            val volumePct = currentDeviceVolumePercent()
            val frame = buildJsonObject {
                put("type", "playback.state")
                if (current != null) {
                    put("track", CloudClient.json.encodeToJsonElement(CloudConnectTrack.fromSong(current)))
                } else {
                    put("track", JsonNull)
                }
                put("private", false)
                put("playing", player.isPlaying.value)
                put("wants", player.playWhenReady.value)
                put("pos", posSec)
                put("queue", buildJsonArray {
                    for (s in upcoming) {
                        add(CloudClient.json.encodeToJsonElement(CloudConnectTrack.fromSong(s)))
                    }
                })
                if (volumePct != null) put("volume", volumePct)
                put("muted", if (HeosVolumeController.isActive()) HeosVolumeController.isMuted() else volumePct == 0)
                put("shuffle", player.shuffleEnabled.value)
                put("repeat", repeatStr)
            }
            sendFrame(ws, frame)
        }
    }

    private fun currentDeviceVolumePercent(): Int? {
        if (HeosVolumeController.isActive()) {
            return HeosVolumeController.currentVolume()
        }
        val am = audioManager ?: return null
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).takeIf { it > 0 } ?: return null
        val cur = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        return ((cur * 100.0) / max).roundToInt().coerceIn(0, 100)
    }

    private fun setDeviceVolumePercent(pct: Int) {
        if (HeosVolumeController.isActive()) {
            HeosVolumeController.setVolume(pct)
            return
        }
        val am = audioManager ?: return
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).takeIf { it > 0 } ?: return
        val clamped = pct.coerceIn(0, 100)
        val level = ((clamped / 100.0) * max).roundToInt().coerceIn(0, max)
        runCatching { am.setStreamVolume(AudioManager.STREAM_MUSIC, level, 0) }
    }

    // ---- Outgoing Remote Control & Transfer ----

    fun selectDevice(deviceId: String?) {
        _state.value = _state.value.copy(selectedDeviceId = deviceId)
    }

    /**
     * Transfers current playback to [toDeviceId] if this device has a song loaded (pausing local),
     * or simply switches the player UI to control [toDeviceId]. If [toDeviceId] is a standby TV,
     * buffers the transfer on the server and wakes + launches OpenTune on the TV.
     */
    fun selectAndTransferToDevice(toDeviceId: String) {
        val myId = _state.value.myDeviceId
        if (toDeviceId == myId) {
            takeOverHere()
            return
        }
        val targetDevice = _state.value.devices.firstOrNull { it.deviceId == toDeviceId }
        val isStandbyWake = targetDevice != null && !targetDevice.online && targetDevice.wakeable

        val player = attachedPlayer
        val current = player?.currentSong?.value
        val activeRemote = _state.value.activeRemoteDevice(player?.isPlaying?.value == true)

        _state.value = _state.value.copy(
            selectedDeviceId = toDeviceId,
            wakingDeviceId = if (isStandbyWake) toDeviceId else _state.value.wakingDeviceId,
        )

        if (isStandbyWake) {
            startWakeTimeout(toDeviceId)
            scope.launch { wakeTvDevice(toDeviceId) }
        }

        if (activeRemote != null && activeRemote.deviceId != toDeviceId && activeRemote.state?.track != null) {
            // Transfer from one remote device to another
            val st = activeRemote.state
            val track = st.track
            val queue = listOf(track) + st.queue
            val posSec = extrapolatedRemotePositionMs(activeRemote) / 1000.0
            sendTransfer(toDeviceId, queue, 0, posSec, st.playing || st.wants || isStandbyWake)
            sendCommand(activeRemote.deviceId, "pause")
            return
        }

        if (player != null && current != null) {
            mainScope.launch {
                val all = player.queue.value.ifEmpty { listOf(current) }
                val idx = player.currentIndex.value.coerceIn(0, all.lastIndex)
                val slice = all.subList(idx, minOf(all.size, idx + 100))
                val posSec = player.currentPositionMs().coerceAtLeast(0L) / 1000.0
                val wasPlaying = player.isPlaying.value || player.playWhenReady.value
                sendTransfer(toDeviceId, slice.map(CloudConnectTrack::fromSong), 0, posSec, wasPlaying || isStandbyWake)
                if (wasPlaying) {
                    runAsCloudCommand { player.pause() }
                }
            }
        } else if (isStandbyWake) {
            // No track loaded locally — buffer a play command so the woken TV resumes automatically
            sendCommand(toDeviceId, "play")
        }
    }

    /** Pulls the active remote device's playback onto this device and pauses the remote device. */
    fun takeOverHere() {
        val player = attachedPlayer ?: return
        val cur = _state.value
        val remote = cur.activeRemoteDevice(player.isPlaying.value)
        localTakeoverAt = System.currentTimeMillis()
        _state.value = cur.copy(selectedDeviceId = cur.myDeviceId)

        val st = remote?.state
        val track = st?.track
        if (remote != null && track != null) {
            val posMs = extrapolatedRemotePositionMs(remote)
            val songs = (listOf(track) + st.queue).map { it.toSong() }
            val shouldPlay = st.playing || st.wants
            sendCommand(remote.deviceId, "pause")
            mainScope.launch {
                runAsCloudCommand {
                    player.playAll(songs, startIndex = 0, startPositionMs = posMs, fromList = false)
                    if (!shouldPlay) player.pause()
                }
                delay(200L)
                publishLocalPlaybackState()
            }
        }
    }

    fun sendTransfer(
        toDeviceId: String,
        queue: List<CloudConnectTrack>,
        index: Int = 0,
        posSec: Double = 0.0,
        playing: Boolean = true,
    ) {
        if (queue.isEmpty()) return
        sendFrame(activeWs, buildJsonObject {
            put("type", "playback.transfer")
            put("to", toDeviceId)
            put("id", UUID.randomUUID().toString().take(12))
            put("queue", buildJsonArray {
                for (t in queue.take(100)) add(CloudClient.json.encodeToJsonElement(t))
            })
            put("index", index.coerceIn(0, queue.lastIndex))
            put("pos", posSec.coerceAtLeast(0.0))
            put("playing", playing)
        })
    }

    fun sendCommand(
        toDeviceId: String,
        action: String,
        posSec: Double? = null,
        valueInt: Int? = null,
        valueBool: Boolean? = null,
        mode: String? = null,
        track: CloudConnectTrack? = null,
        tracks: List<CloudConnectTrack>? = null,
        index: Int? = null,
        fromIndex: Int? = null,
        toIndex: Int? = null,
    ) {
        sendFrame(activeWs, buildJsonObject {
            put("type", "playback.command")
            put("to", toDeviceId)
            put("id", UUID.randomUUID().toString().take(12))
            put("action", action)
            if (posSec != null) put("pos", posSec)
            if (valueInt != null) put("value", valueInt)
            if (valueBool != null) put("value", valueBool)
            if (mode != null) put("mode", mode)
            if (track != null) put("track", CloudClient.json.encodeToJsonElement(track))
            if (tracks != null) {
                put("tracks", buildJsonArray {
                    for (t in tracks.take(100)) add(CloudClient.json.encodeToJsonElement(t))
                })
            }
            if (index != null) put("index", index)
            if (fromIndex != null) put("fromIndex", fromIndex)
            if (toIndex != null) put("toIndex", toIndex)
        })
    }

    fun playSongOnRemote(deviceId: String, song: Song) {
        sendCommand(deviceId, "playTrack", track = CloudConnectTrack.fromSong(song))
    }

    fun playAllOnRemote(deviceId: String, songs: List<Song>, startIndex: Int = 0) {
        if (songs.isEmpty()) return
        val safeIdx = startIndex.coerceIn(0, songs.lastIndex)
        val slice = songs.subList(safeIdx, minOf(songs.size, safeIdx + 100))
        sendTransfer(deviceId, slice.map(CloudConnectTrack::fromSong), index = 0, posSec = 0.0, playing = true)
    }

    fun addToQueueOnRemote(deviceId: String, song: Song) {
        sendCommand(deviceId, "addToQueue", track = CloudConnectTrack.fromSong(song))
    }

    /** Sets a remote device's volume (0..100) with optimistic local state so rapid key presses never lag. */
    fun setRemoteVolume(deviceId: String, percent: Int): Int {
        val clamped = percent.coerceIn(0, 100)
        lastRemoteVolumeWriteAt[deviceId] = System.currentTimeMillis()
        val cur = _state.value
        _state.value = cur.copy(
            devices = cur.devices.map { d ->
                if (d.deviceId == deviceId) {
                    val nextSt = (d.state ?: CloudPlaybackState()).copy(volume = clamped, muted = clamped == 0)
                    d.copy(state = nextSt)
                } else d
            },
        )
        sendCommand(deviceId, "volume", valueInt = clamped)
        return clamped
    }

    /** True when this device is currently controlling a remote NepTune Connect device (not playing locally). */
    fun hasActiveRemoteTarget(): Boolean {
        val localPlaying = attachedPlayer?.isPlaying?.value == true
        return _state.value.activeRemoteDevice(localPlaying) != null
    }

    /** Steps the active remote device's volume up (+1) or down (-1) by [stepPercent]. Returns new percent or null. */
    fun adjustRemoteVolume(direction: Int, stepPercent: Int = 2): Int? {
        val localPlaying = attachedPlayer?.isPlaying?.value == true
        val target = _state.value.activeRemoteDevice(localPlaying) ?: return null
        val curVol = target.state?.volume ?: 50
        val next = (curVol + if (direction >= 0) stepPercent else -stepPercent).coerceIn(0, 100)
        return setRemoteVolume(target.deviceId, next)
    }

    /** Estimates the live playback position of a remote device in milliseconds. */
    fun extrapolatedRemotePositionMs(device: CloudConnectDevice): Long {
        val st = device.state ?: return 0L
        val baseMs = (st.pos * 1000.0).toLong().coerceAtLeast(0L)
        if (!st.playing) return baseMs
        val receivedAt = receivedAtByDevice[device.deviceId] ?: st.serverTime
        if (receivedAt <= 0L) return baseMs
        val elapsed = (System.currentTimeMillis() - receivedAt).coerceIn(0L, 120_000L)
        val durMs = (st.track?.length?.toLong() ?: 0L) * 1000L
        return if (durMs > 0L) min(durMs, baseMs + elapsed) else baseMs + elapsed
    }

    // ---- Standby Android TV LAN Probing, Wake-to-Play & Smart Pairing ----

    private fun probeOfflineTvsOnLan(devices: List<CloudConnectDevice>) {
        // Only phones/tablets need local LAN probing when serverCanWake == false
        if (CloudStore.state.value.platform == "android-tv") return
        val candidates = devices.filter {
            !it.online && it.wakeable && !it.serverCanWake && !it.lanIp.isNullOrBlank()
        }
        lanProbeJob?.cancel()
        if (candidates.isEmpty()) {
            if (_state.value.lanReachableDeviceIds.isNotEmpty()) {
                _state.value = _state.value.copy(lanReachableDeviceIds = emptySet())
            }
            return
        }
        lanProbeJob = scope.launch {
            val reachable = mutableSetOf<String>()
            for (tv in candidates) {
                val ip = tv.lanIp ?: continue
                if (AndroidTvWakeClient.probePort(ip)) {
                    reachable.add(tv.deviceId)
                }
            }
            _state.value = _state.value.copy(lanReachableDeviceIds = reachable)
        }
    }

    private fun startWakeTimeout(deviceId: String) {
        wakeTimeoutJob?.cancel()
        wakeTimeoutJob = scope.launch {
            delay(25_000L)
            val s = _state.value
            if (s.wakingDeviceId == deviceId) {
                _state.value = s.copy(
                    wakingDeviceId = null,
                    selectedDeviceId = if (s.selectedDeviceId == deviceId && s.devices.none { it.deviceId == deviceId && it.online }) {
                        null
                    } else {
                        s.selectedDeviceId
                    },
                )
            }
        }
    }

    /** Wakes a paired Android TV via cloud-server (if on same LAN) or directly from this phone over Wi-Fi. */
    suspend fun wakeTvDevice(deviceId: String): Result<Boolean> {
        val device = _state.value.devices.firstOrNull { it.deviceId == deviceId }
        return runCatching {
            if (device?.serverCanWake == true) {
                CloudClient.wakeTv(deviceId).ok
            } else {
                val cfg = CloudClient.getTvWakeConfig(deviceId)
                val cert = cfg.certPem
                val key = cfg.keyPem
                if (cert.isNullOrBlank() || key.isNullOrBlank()) {
                    error("TV is not paired for Wake-to-Play yet")
                }
                val ok = AndroidTvWakeClient.wakeAndLaunch(cfg.lanIp, cert, key, cfg.appLink)
                if (!ok) error("Could not reach ${cfg.deviceName} on local Wi-Fi")
                true
            }
        }.onFailure { err ->
            Log.w(TAG, "Wake TV failed for $deviceId: ${err.message}")
            if (_state.value.wakingDeviceId == deviceId) {
                _state.value = _state.value.copy(wakingDeviceId = null, error = err.message)
            }
        }
    }

    /**
     * Starts one-time Android TV Remote v2 pairing (6-character hex code shown on TV).
     * Uses cloud-server when on the same LAN, or pairs directly over the phone's Wi-Fi otherwise.
     */
    suspend fun startSmartTvPairing(device: CloudConnectDevice): Result<String> = runCatching {
        cancelSmartTvPairing(device.deviceId)
        if (device.serverCanWake) {
            val res = CloudClient.startTvWakePairing(device.deviceId)
            "Server paired to ${res.lanIp}"
        } else {
            val ip = device.lanIp?.takeIf { it.isNotBlank() }
                ?: error("TV has not registered its local IP yet. Open OpenTune on the TV first.")
            val session = AndroidTvWakeClient.LocalPairingSession(ip)
            session.start()
            localPairingSessions[device.deviceId] = session
            "Local Wi-Fi paired to $ip"
        }
    }

    /** Completes Android TV Remote v2 pairing using the 6-character hex code displayed on the TV. */
    suspend fun confirmSmartTvPairing(deviceId: String, code: String): Result<CloudRegisteredTv> = runCatching {
        val local = localPairingSessions.remove(deviceId)
        if (local != null) {
            val (certPem, keyPem) = local.confirm(code)
            CloudClient.saveTvWakeCredentials(deviceId, certPem, keyPem)
        } else {
            CloudClient.confirmTvWakePairing(deviceId, code)
        }
    }

    fun cancelSmartTvPairing(deviceId: String) {
        localPairingSessions.remove(deviceId)?.close()
    }
}
