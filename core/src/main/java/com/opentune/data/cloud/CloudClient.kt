package com.opentune.data.cloud

import com.opentune.data.Http
import com.opentune.data.TrackLog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException

/**
 * HTTP REST client for NepTune Cloud Server (`cloud-server`).
 * Uses the app's shared OkHttp client with automatic 401 token refresh.
 */
object CloudClient {
    internal val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    private val refreshLock = Mutex()

    interface TokenProvider {
        fun serverUrl(): String?
        fun accessToken(): String?
        fun refreshToken(): String?
        fun isAccessTokenExpired(): Boolean = false
        fun onTokensRefreshed(response: CloudAuthResponse)
        fun onAuthLost()
    }

    @Volatile
    var tokenProvider: TokenProvider? = null

    fun normalizeServerUrl(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            trimmed
        } else {
            "https://$trimmed"
        }
        return withScheme.trimEnd('/')
    }

    private fun requireBaseUrl(overrideUrl: String? = null): String {
        val url = normalizeServerUrl(overrideUrl ?: tokenProvider?.serverUrl())
        return url ?: throw CloudApiException(0, "NO_SERVER", "No NepTune Cloud server configured")
    }

    /** Returns a usable access token, refreshing via refreshToken when [forceRefresh] is true or current token is missing/expired. */
    suspend fun ensureFreshAccessToken(forceRefresh: Boolean = false): String? {
        val provider = tokenProvider ?: return null
        if (!forceRefresh && !provider.isAccessTokenExpired()) {
            val current = provider.accessToken()
            if (!current.isNullOrBlank()) return current
        }
        return tryRefreshToken()
    }

    private suspend fun tryRefreshToken(): String? = refreshLock.withLock {
        val provider = tokenProvider ?: return null
        val rt = provider.refreshToken() ?: return null
        val base = normalizeServerUrl(provider.serverUrl()) ?: return null
        return runCatching {
            val body = buildJsonObject { put("refreshToken", rt) }.toString()
            val req = Request.Builder()
                .url("$base/v1/auth/refresh")
                .post(body.toRequestBody(JSON_MEDIA))
                .build()
            val (code, text) = executeRaw(req)
            if (code == 401) {
                TrackLog.w("CloudClient", "NepTune Cloud refresh token rejected (HTTP 401); clearing session")
                provider.onAuthLost()
                return@runCatching null
            }
            if (code !in 200..299) {
                TrackLog.w("CloudClient", "NepTune Cloud token refresh returned HTTP $code")
                return@runCatching null
            }
            val parsed = json.decodeFromString<CloudAuthResponse>(text)
            provider.onTokensRefreshed(parsed)
            parsed.accessToken
        }.onFailure { err ->
            TrackLog.w("CloudClient", "NepTune Cloud token refresh error: ${err.message}")
        }.getOrNull()
    }

    private suspend fun executeRaw(request: Request): Pair<Int, String> = runInterruptible(Dispatchers.IO) {
        val tagged = if (request.tag(CloudProxy.BypassTag::class.java) != null) {
            request
        } else {
            request.newBuilder().tag(CloudProxy.BypassTag::class.java, CloudProxy.BypassTag).build()
        }
        Http.client.newCall(tagged).execute().use { res ->
            res.code to (res.body?.string().orEmpty())
        }
    }

    private suspend fun requestRaw(
        path: String,
        method: String = "GET",
        bodyJson: String? = null,
        auth: Boolean = false,
        baseOverride: String? = null,
    ): String {
        val base = requireBaseUrl(baseOverride)
        val url = "$base$path"

        fun buildReq(token: String?): Request {
            val b = Request.Builder().url(url)
            if (auth && !token.isNullOrBlank()) {
                b.header("Authorization", "Bearer $token")
            }
            when (method) {
                "GET" -> b.get()
                "DELETE" -> if (bodyJson != null) b.delete(bodyJson.toRequestBody(JSON_MEDIA)) else b.delete()
                "PUT" -> b.put((bodyJson ?: "{}").toRequestBody(JSON_MEDIA))
                "POST" -> b.post((bodyJson ?: "{}").toRequestBody(JSON_MEDIA))
                else -> b.method(method, bodyJson?.toRequestBody(JSON_MEDIA))
            }
            return b.build()
        }

        val initialToken = if (auth) tokenProvider?.accessToken() else null
        var (code, text) = try {
            executeRaw(buildReq(initialToken))
        } catch (e: IOException) {
            throw CloudApiException(0, "NETWORK_ERROR", e.message ?: "Could not reach NepTune Cloud server")
        }

        if (code == 401 && auth) {
            val fresh = tryRefreshToken()
            if (!fresh.isNullOrBlank()) {
                val retry = try {
                    executeRaw(buildReq(fresh))
                } catch (e: IOException) {
                    throw CloudApiException(0, "NETWORK_ERROR", e.message ?: "Could not reach NepTune Cloud server")
                }
                code = retry.first
                text = retry.second
            }
        }

        if (code !in 200..299) {
            val parsedErr = runCatching { json.decodeFromString<CloudErrorBody>(text).error }.getOrNull()
            throw CloudApiException(
                status = code,
                code = parsedErr?.code ?: "HTTP_$code",
                message = parsedErr?.message ?: "Server answered HTTP $code",
            )
        }
        return text
    }

    // ---- Health & Auth ----

    suspend fun checkHealth(serverUrl: String): Boolean = runCatching {
        val text = requestRaw("/health", baseOverride = serverUrl)
        val obj = json.parseToJsonElement(text).jsonObject
        obj["status"]?.jsonPrimitive?.content == "ok" || obj["ok"]?.jsonPrimitive?.content == "true"
    }.getOrDefault(false)

    suspend fun getAuthStatus(serverUrl: String): CloudAuthStatus {
        val text = requestRaw("/v1/auth/status", baseOverride = serverUrl)
        return json.decodeFromString(text)
    }

    suspend fun register(
        serverUrl: String,
        username: String,
        password: String,
        displayName: String?,
        inviteCode: String?,
        deviceId: String,
        deviceName: String,
        platform: String = "android",
    ): CloudAuthResponse {
        val payload = buildJsonObject {
            put("username", username.trim())
            put("password", password)
            if (!displayName.isNullOrBlank()) put("displayName", displayName.trim())
            if (!inviteCode.isNullOrBlank()) put("inviteCode", inviteCode.trim())
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("platform", platform)
        }.toString()
        val text = requestRaw("/v1/auth/register", method = "POST", bodyJson = payload, baseOverride = serverUrl)
        return json.decodeFromString(text)
    }

    suspend fun login(
        serverUrl: String,
        username: String,
        password: String,
        deviceId: String,
        deviceName: String,
        platform: String = "android",
    ): CloudAuthResponse {
        val payload = buildJsonObject {
            put("username", username.trim())
            put("password", password)
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("platform", platform)
        }.toString()
        val text = requestRaw("/v1/auth/login", method = "POST", bodyJson = payload, baseOverride = serverUrl)
        return json.decodeFromString(text)
    }

    suspend fun logout(refreshToken: String?, allDevices: Boolean = false) {
        val payload = buildJsonObject {
            if (!refreshToken.isNullOrBlank()) put("refreshToken", refreshToken)
            put("allDevices", allDevices)
        }.toString()
        requestRaw("/v1/auth/logout", method = "POST", bodyJson = payload, auth = true)
    }

    suspend fun approveTvDeviceCode(code: String) {
        val digits = code.filter { it.isDigit() }
        val payload = buildJsonObject { put("code", digits) }.toString()
        requestRaw("/v1/auth/device-code/approve", method = "POST", bodyJson = payload, auth = true)
    }

    suspend fun startTvDeviceCode(
        serverUrl: String,
        deviceId: String,
        deviceName: String,
        platform: String = "android-tv",
    ): CloudDeviceCodeStart {
        val payload = buildJsonObject {
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("platform", platform)
        }.toString()
        val text = requestRaw("/v1/auth/device-code", method = "POST", bodyJson = payload, baseOverride = serverUrl)
        return json.decodeFromString(text)
    }

    suspend fun pollTvDeviceCode(
        serverUrl: String,
        code: String,
        pollToken: String,
    ): CloudDeviceCodePollResponse {
        val payload = buildJsonObject {
            put("code", code.filter { it.isDigit() })
            put("pollToken", pollToken)
        }.toString()
        val text = requestRaw("/v1/auth/device-code/poll", method = "POST", bodyJson = payload, baseOverride = serverUrl)
        return json.decodeFromString(text)
    }

    // ---- Admin Invites ----

    suspend fun listInvites(): List<CloudInvite> {
        val text = requestRaw("/v1/auth/invites", auth = true)
        val arr = json.parseToJsonElement(text).jsonObject["invites"]?.jsonArray ?: return emptyList()
        return arr.map { json.decodeFromJsonElement(it) }
    }

    suspend fun createInvite(maxUses: Int = 1, expiresInHours: Int = 168, note: String? = null): CloudInvite {
        val payload = buildJsonObject {
            put("maxUses", maxUses)
            put("expiresInHours", expiresInHours)
            if (!note.isNullOrBlank()) put("note", note.trim())
        }.toString()
        val text = requestRaw("/v1/auth/invites", method = "POST", bodyJson = payload, auth = true)
        val el = json.parseToJsonElement(text).jsonObject["invite"] ?: json.parseToJsonElement(text)
        return json.decodeFromJsonElement(el)
    }

    suspend fun revokeInvite(code: String) {
        requestRaw("/v1/auth/invites/$code", method = "DELETE", auth = true)
    }

    // ---- Zero-Knowledge Vault ----

    suspend fun listVault(): List<CloudVaultItemWire> {
        val text = requestRaw("/v1/vault", auth = true)
        val arr = json.parseToJsonElement(text).jsonObject["items"]?.jsonArray ?: return emptyList()
        return arr.map { json.decodeFromJsonElement(it) }
    }

    suspend fun putVaultSlot(
        slot: String,
        sealed: CloudCrypto.SealedVaultSlot,
        expectedVersion: Int? = null,
    ): CloudVaultItemWire {
        val payload = buildJsonObject {
            put("ciphertext", sealed.ciphertext)
            put("iv", sealed.iv)
            put("tag", sealed.tag)
            put("aad", sealed.aad)
            if (expectedVersion != null) put("expectedVersion", expectedVersion)
        }.toString()
        val text = requestRaw("/v1/vault/$slot", method = "PUT", bodyJson = payload, auth = true)
        val el = json.parseToJsonElement(text).jsonObject["item"] ?: json.parseToJsonElement(text)
        return json.decodeFromJsonElement(el)
    }

    suspend fun deleteVaultSlot(slot: String) {
        requestRaw("/v1/vault/$slot", method = "DELETE", auth = true)
    }

    // ---- Real-Time Sync ----

    suspend fun getSyncSnapshot(): CloudSyncSnapshot {
        val text = requestRaw("/v1/sync/snapshot", auth = true)
        return json.decodeFromString(text)
    }

    suspend fun pullSync(since: Long, limit: Int = 500): CloudSyncPullResponse {
        val text = requestRaw("/v1/sync/pull?since=$since&limit=$limit", auth = true)
        return json.decodeFromString(text)
    }

    suspend fun pushSync(payload: JsonObject): CloudSyncPushResponse {
        val text = requestRaw("/v1/sync/push", method = "POST", bodyJson = payload.toString(), auth = true)
        return json.decodeFromString(text)
    }

    // ---- Standby Android TV & Wake-to-Play ----

    suspend fun registerTv(
        lanIp: String,
        deviceId: String? = null,
        deviceName: String? = null,
        appLink: String = "opentune://open",
    ): CloudRegisteredTv {
        val payload = buildJsonObject {
            put("lanIp", lanIp.trim())
            if (!deviceId.isNullOrBlank()) put("deviceId", deviceId)
            if (!deviceName.isNullOrBlank()) put("deviceName", deviceName)
            put("appLink", appLink)
        }.toString()
        val text = requestRaw("/v1/connect/tv/register", method = "POST", bodyJson = payload, auth = true)
        val el = json.parseToJsonElement(text).jsonObject["tv"] ?: json.parseToJsonElement(text)
        return json.decodeFromJsonElement(el)
    }

    suspend fun listTvs(): List<CloudRegisteredTv> {
        val text = requestRaw("/v1/connect/tv", auth = true)
        val arr = json.parseToJsonElement(text).jsonObject["tvs"]?.jsonArray ?: return emptyList()
        return arr.map { json.decodeFromJsonElement(it) }
    }

    suspend fun removeTv(deviceId: String) {
        requestRaw("/v1/connect/tv/$deviceId", method = "DELETE", auth = true)
    }

    suspend fun startTvWakePairing(deviceId: String, lanIp: String? = null): CloudTvPairStartResponse {
        val payload = buildJsonObject {
            if (!lanIp.isNullOrBlank()) put("lanIp", lanIp.trim())
        }.toString()
        val text = requestRaw("/v1/connect/tv/$deviceId/pair/start", method = "POST", bodyJson = payload, auth = true)
        return json.decodeFromString(text)
    }

    suspend fun confirmTvWakePairing(deviceId: String, code: String): CloudRegisteredTv {
        val payload = buildJsonObject {
            put("code", code.trim())
        }.toString()
        val text = requestRaw("/v1/connect/tv/$deviceId/pair/confirm", method = "POST", bodyJson = payload, auth = true)
        val el = json.parseToJsonElement(text).jsonObject["tv"] ?: json.parseToJsonElement(text)
        return json.decodeFromJsonElement(el)
    }

    suspend fun saveTvWakeCredentials(deviceId: String, certPem: String, keyPem: String): CloudRegisteredTv {
        val payload = buildJsonObject {
            put("certPem", certPem)
            put("keyPem", keyPem)
        }.toString()
        val text = requestRaw("/v1/connect/tv/$deviceId/credentials", method = "PUT", bodyJson = payload, auth = true)
        val el = json.parseToJsonElement(text).jsonObject["tv"] ?: json.parseToJsonElement(text)
        return json.decodeFromJsonElement(el)
    }

    suspend fun getTvWakeConfig(deviceId: String): CloudTvWakeConfig {
        val text = requestRaw("/v1/connect/tv/$deviceId/wake-config", auth = true)
        val el = json.parseToJsonElement(text).jsonObject["tv"] ?: json.parseToJsonElement(text)
        return json.decodeFromJsonElement(el)
    }

    suspend fun wakeTv(deviceId: String): CloudTvWakeResponse {
        val text = requestRaw("/v1/connect/tv/$deviceId/wake", method = "POST", bodyJson = "{}", auth = true)
        return json.decodeFromString(text)
    }

    // ---- Media & API Proxy ----

    suspend fun proxyFetch(request: CloudProxyFetchRequest): CloudProxyFetchResponse {
        val payload = json.encodeToString(request)
        val text = requestRaw("/v1/proxy/fetch", method = "POST", bodyJson = payload, auth = true)
        return json.decodeFromString(text)
    }

    suspend fun mintStreamTicket(request: CloudProxyTicketRequest): CloudProxyTicketResponse {
        val payload = json.encodeToString(request)
        val text = requestRaw("/v1/proxy/ticket", method = "POST", bodyJson = payload, auth = true)
        return json.decodeFromString(text)
    }

    suspend fun youtubePlayerMeta(refresh: Boolean = false): CloudYoutubePlayerMetaResponse {
        val suffix = if (refresh) "?refresh=1" else ""
        val text = requestRaw("/v1/proxy/youtube/meta$suffix", auth = true)
        return json.decodeFromString(text)
    }

    suspend fun decipherYoutubeStreams(request: CloudYoutubeDecipherRequest): CloudYoutubeDecipherResponse {
        val payload = json.encodeToString(request)
        val text = requestRaw("/v1/proxy/youtube/decipher", method = "POST", bodyJson = payload, auth = true)
        return json.decodeFromString(text)
    }

    suspend fun listServerAddonsRaw(): String =
        requestRaw("/v1/addons", auth = true)

    suspend fun setServerAddonPreference(serverAddonId: String, enabled: Boolean) {
        val encoded = java.net.URLEncoder.encode(serverAddonId, "UTF-8")
        val payload = buildJsonObject { put("enabled", enabled) }.toString()
        requestRaw("/v1/addons/$encoded/preference", method = "PUT", bodyJson = payload, auth = true)
    }
}
