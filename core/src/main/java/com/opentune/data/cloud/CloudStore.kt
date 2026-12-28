package com.opentune.data.cloud

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import androidx.core.content.edit
import com.opentune.data.TrackLog as Log
import com.opentune.data.account.AccountStore
import com.opentune.data.addons.AddonClient
import com.opentune.data.addons.AddonProtocol
import com.opentune.data.addons.AddonStore
import com.opentune.data.settings.AppSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import java.util.UUID

data class CloudUiState(
    val serverUrl: String? = null,
    val user: CloudUser? = null,
    val authenticated: Boolean = false,
    val vaultUnlocked: Boolean = false,
    val vault: DecryptedVault? = null,
    val busy: Boolean = false,
    val error: String? = null,
    val deviceId: String = "",
    val deviceName: String = "",
    val platform: String = "android",
    val proxyMode: CloudProxyMode = CloudProxyMode.AUTO,
) {
    val isAdmin: Boolean get() = user?.role == "admin"
}

/**
 * NepTune Cloud session & Zero-Knowledge Vault store.
 *
 * Keeps auth tokens and the derived 256-bit vault key in app-private SharedPreferences,
 * hydrates local YouTube Music, Spotify, and Audio Add-on stores from the encrypted vault,
 * and pushes local credentials back when requested.
 */
object CloudStore {
    private const val TAG = "CloudStore"
    private const val PREFS_NAME = "neptune_cloud"
    private const val K_SERVER_URL = "server_url"
    private const val K_ACCESS_TOKEN = "access_token"
    private const val K_ACCESS_EXPIRES_AT = "access_token_expires_at"
    private const val K_REFRESH_TOKEN = "refresh_token"
    private const val K_USER = "user_json"
    private const val K_DEVICE_ID = "device_id"
    private const val K_VAULT_KEY = "vault_key_b64"
    private const val K_SPOTIFY_COOKIE = "vault_spotify_sp_dc"
    private const val K_PROXY_MODE = "proxy_mode"

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var prefs: SharedPreferences? = null

    @Volatile private var accessToken: String? = null
    @Volatile private var accessTokenExpiresAtMs: Long = 0L
    @Volatile private var refreshToken: String? = null
    @Volatile private var vaultKeyBytes: ByteArray? = null
    @Volatile private var cachedSpotifyCookie: String? = null

    private val _state = MutableStateFlow(CloudUiState())
    val state: StateFlow<CloudUiState> = _state.asStateFlow()

    /** Hook provided by the app layer to read the current Spotify `sp_dc` cookie. */
    @Volatile var spotifyCookieProvider: (() -> String?)? = null

    /** Hook provided by the app layer to import a decrypted Spotify `sp_dc` cookie from the cloud vault. */
    @Volatile var onSpotifyCookieFromCloud: ((String) -> Unit)? = null

    val isAuthenticated: Boolean
        get() = _state.value.authenticated && !accessToken.isNullOrBlank() && !_state.value.serverUrl.isNullOrBlank()

    fun currentAccessToken(): String? = accessToken
    fun currentRefreshToken(): String? = refreshToken
    fun currentServerUrl(): String? = _state.value.serverUrl
    fun currentSpotifyCookie(): String? =
        _state.value.vault?.spotify?.spDc?.takeIf { it.isNotBlank() } ?: cachedSpotifyCookie

    /** True when the cached JWT is expired or within [skewMs] of expiring. */
    fun isAccessTokenExpired(skewMs: Long = 45_000L): Boolean {
        if (accessToken.isNullOrBlank()) return true
        val exp = accessTokenExpiresAtMs
        return exp > 0L && System.currentTimeMillis() + skewMs >= exp
    }

    fun init(context: Context, platform: String = "android") {
        val p = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs = p

        val existingDeviceId = p.getString(K_DEVICE_ID, null)?.takeIf { it.isNotBlank() }
        val deviceId = existingDeviceId ?: "${platform}-${UUID.randomUUID().toString().replace("-", "").take(12)}".also {
            p.edit { putString(K_DEVICE_ID, it) }
        }
        val deviceName = buildDeviceName(platform)

        val savedServer = CloudClient.normalizeServerUrl(p.getString(K_SERVER_URL, null))
        val savedProxyMode = CloudProxyMode.fromId(p.getString(K_PROXY_MODE, null))
        accessToken = p.getString(K_ACCESS_TOKEN, null)?.takeIf { it.isNotBlank() }
        accessTokenExpiresAtMs = p.getLong(K_ACCESS_EXPIRES_AT, 0L)
        refreshToken = p.getString(K_REFRESH_TOKEN, null)?.takeIf { it.isNotBlank() }
        cachedSpotifyCookie = p.getString(K_SPOTIFY_COOKIE, null)?.takeIf { it.isNotBlank() }
        val savedUser = p.getString(K_USER, null)?.let {
            runCatching { CloudClient.json.decodeFromString<CloudUser>(it) }.getOrNull()
        }
        vaultKeyBytes = p.getString(K_VAULT_KEY, null)?.let {
            runCatching { CloudCrypto.decodeBase64(it).takeIf { b -> b.size == 32 } }.getOrNull()
        }

        val authenticated = savedServer != null && !accessToken.isNullOrBlank() && savedUser != null
        _state.value = CloudUiState(
            serverUrl = savedServer,
            user = if (authenticated) savedUser else null,
            authenticated = authenticated,
            vaultUnlocked = authenticated && vaultKeyBytes != null,
            deviceId = deviceId,
            deviceName = deviceName,
            platform = platform,
            proxyMode = savedProxyMode,
        )

        CloudClient.tokenProvider = object : CloudClient.TokenProvider {
            override fun serverUrl(): String? = _state.value.serverUrl
            override fun accessToken(): String? = accessToken
            override fun refreshToken(): String? = refreshToken
            override fun isAccessTokenExpired(): Boolean = this@CloudStore.isAccessTokenExpired()
            override fun onTokensRefreshed(response: CloudAuthResponse) {
                persistAuth(_state.value.serverUrl ?: return, response)
            }
            override fun onAuthLost() {
                clearLocalSession()
            }
        }

        CloudProxy.init(
            context = context,
            initialMode = savedProxyMode,
            provider = object : CloudProxy.CredentialsProvider {
                override val isAuthenticated: Boolean get() = this@CloudStore.isAuthenticated
                override val serverUrl: String? get() = _state.value.serverUrl
                override suspend fun accessToken(forceRefresh: Boolean): String? =
                    CloudClient.ensureFreshAccessToken(forceRefresh)
                override suspend fun fetchYoutubeMeta(refresh: Boolean): CloudYoutubePlayerMetaResponse? =
                    CloudClient.youtubePlayerMeta(refresh)
                override suspend fun decipherYoutube(request: CloudYoutubeDecipherRequest): CloudYoutubeDecipherResponse? =
                    CloudClient.decipherYoutubeStreams(request)
            },
        )
        AddonStore.onServerAddonToggled = { serverAddonId, enabled ->
            if (isAuthenticated) {
                scope.launch {
                    runCatching { CloudClient.setServerAddonPreference(serverAddonId, enabled) }
                        .onFailure { Log.w(TAG, "Failed to save server add-on preference for $serverAddonId", it) }
                }
            }
        }
        Log.d(TAG, "init platform=$platform authenticated=$authenticated proxyMode=${savedProxyMode.id}")

        if (authenticated) {
            scope.launch {
                runCatching { syncServerAddons() }
                    .onFailure { Log.w(TAG, "Initial server add-ons sync failed", it) }
                if (vaultKeyBytes != null) {
                    runCatching { refreshVault() }
                        .onFailure { Log.w(TAG, "Initial vault refresh failed", it) }
                }
            }
        }
    }

    /** Fetches server-managed add-ons (`/v1/addons`) and merges them into [AddonStore]. */
    suspend fun syncServerAddons() = withContext(Dispatchers.IO) {
        if (!isAuthenticated) return@withContext
        val raw = CloudClient.listServerAddonsRaw()
        val root = org.json.JSONObject(raw)
        val arr = root.optJSONArray("addons") ?: return@withContext
        val incoming = (0 until arr.length()).mapNotNull { i ->
            val obj = arr.optJSONObject(i) ?: return@mapNotNull null
            val id = obj.optString("id").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val url = obj.optString("url").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val manifestObj = obj.optJSONObject("manifest") ?: return@mapNotNull null
            runCatching {
                val base = com.opentune.data.addons.AddonProtocol.normalize(url)
                val parsed = com.opentune.data.addons.AddonProtocol.manifest(manifestObj.toString())
                val displayName = obj.optString("name").takeIf { it.isNotBlank() } ?: parsed.name
                val userEnabled = obj.optBoolean("userEnabled", true)
                val adminEnabled = obj.optBoolean("enabled", true)
                com.opentune.data.addons.AudioAddon(
                    key = "cloud:$id",
                    base = base,
                    manifest = parsed.copy(name = displayName),
                    enabled = userEnabled,
                    admin = true,
                    ownerOff = !adminEnabled,
                )
            }.getOrNull()
        }
        AddonStore.syncServerAddons(incoming)
    }

    private fun buildDeviceName(platform: String): String {
        val mfr = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        val combined = when {
            model.isEmpty() -> if (platform == "android-tv") "Android TV" else "Android"
            mfr.isNotEmpty() && !model.startsWith(mfr, ignoreCase = true) ->
                "${mfr.replaceFirstChar { it.uppercase() }} $model"
            else -> model
        }
        return combined.take(48)
    }

    fun setServerUrl(rawUrl: String): String? {
        val normalized = CloudClient.normalizeServerUrl(rawUrl)
        prefs?.edit {
            if (normalized != null) putString(K_SERVER_URL, normalized) else remove(K_SERVER_URL)
        }
        _state.value = _state.value.copy(serverUrl = normalized, error = null)
        return normalized
    }

    /** Updates the local per-device NepTune Cloud YouTube proxy mode (not synced across devices). */
    fun setProxyMode(mode: CloudProxyMode) {
        prefs?.edit { putString(K_PROXY_MODE, mode.id) }
        _state.value = _state.value.copy(proxyMode = mode)
        CloudProxy.onModeChanged(mode)
    }

    fun clearError() {
        _state.value = _state.value.copy(error = null)
    }

    suspend fun checkServer(rawUrl: String): Result<CloudAuthStatus> = withContext(Dispatchers.IO) {
        val url = CloudClient.normalizeServerUrl(rawUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Enter a valid server URL"))
        runCatching {
            val healthy = CloudClient.checkHealth(url)
            if (!healthy) throw CloudApiException(0, "UNHEALTHY", "Server did not respond to health check")
            val status = CloudClient.getAuthStatus(url)
            setServerUrl(url)
            status
        }
    }

    suspend fun register(
        rawUrl: String,
        username: String,
        password: String,
        displayName: String? = null,
        inviteCode: String? = null,
    ): Result<CloudUser> = withContext(Dispatchers.IO) {
        val url = CloudClient.normalizeServerUrl(rawUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Enter a valid server URL"))
        _state.value = _state.value.copy(busy = true, error = null)
        runCatching {
            val cur = _state.value
            val res = CloudClient.register(
                serverUrl = url,
                username = username,
                password = password,
                displayName = displayName,
                inviteCode = inviteCode,
                deviceId = cur.deviceId,
                deviceName = cur.deviceName,
                platform = cur.platform,
            )
            persistAuth(url, res)
            deriveAndStoreVaultKey(password, res.user.kdf)
            _state.value = _state.value.copy(busy = false, error = null)
            runCatching { refreshVault() }
            runCatching { syncServerAddons() }
            runCatching { CloudSync.syncNow(fullSnapshot = true) }
            res.user
        }.onFailure { err ->
            _state.value = _state.value.copy(busy = false, error = err.message ?: "Registration failed")
        }
    }

    suspend fun login(
        rawUrl: String,
        username: String,
        password: String,
    ): Result<CloudUser> = withContext(Dispatchers.IO) {
        val url = CloudClient.normalizeServerUrl(rawUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Enter a valid server URL"))
        _state.value = _state.value.copy(busy = true, error = null)
        runCatching {
            val cur = _state.value
            val res = CloudClient.login(
                serverUrl = url,
                username = username,
                password = password,
                deviceId = cur.deviceId,
                deviceName = cur.deviceName,
                platform = cur.platform,
            )
            persistAuth(url, res)
            deriveAndStoreVaultKey(password, res.user.kdf)
            _state.value = _state.value.copy(busy = false, error = null)
            runCatching { refreshVault() }
            runCatching { syncServerAddons() }
            runCatching { CloudSync.syncNow(fullSnapshot = true) }
            res.user
        }.onFailure { err ->
            _state.value = _state.value.copy(busy = false, error = err.message ?: "Sign in failed")
        }
    }

    /** Starts a passwordless 6-digit device-code sign-in session (used by Android TV). */
    suspend fun startTvDeviceCode(rawUrl: String): Result<CloudDeviceCodeStart> = withContext(Dispatchers.IO) {
        val url = CloudClient.normalizeServerUrl(rawUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Enter a valid server URL"))
        runCatching {
            val cur = _state.value
            val started = CloudClient.startTvDeviceCode(
                serverUrl = url,
                deviceId = cur.deviceId,
                deviceName = cur.deviceName,
                platform = cur.platform,
            )
            setServerUrl(url)
            started
        }
    }

    /** Polls a pending TV device-code; returns the authenticated [CloudUser] once approved, or null while pending. */
    suspend fun pollTvDeviceCode(rawUrl: String, code: String, pollToken: String): Result<CloudUser?> = withContext(Dispatchers.IO) {
        val url = CloudClient.normalizeServerUrl(rawUrl)
            ?: return@withContext Result.failure(IllegalArgumentException("Enter a valid server URL"))
        runCatching {
            val poll = CloudClient.pollTvDeviceCode(url, code, pollToken)
            if (poll.status != "approved") return@runCatching null
            val auth = poll.toAuthResponseOrNull()
                ?: throw CloudApiException(500, "INVALID_RESPONSE", "Approved response missing auth tokens")
            persistAuth(url, auth)
            _state.value = _state.value.copy(busy = false, error = null)
            runCatching { syncServerAddons() }
            runCatching { CloudSync.syncNow(fullSnapshot = true) }
            auth.user
        }
    }

    suspend fun logout(allDevices: Boolean = false) = withContext(Dispatchers.IO) {
        val rt = refreshToken
        if (isAuthenticated) {
            runCatching { CloudClient.logout(rt, allDevices) }
        }
        clearLocalSession()
        AddonStore.syncServerAddons(emptyList())
        CloudSync.reset()
        CloudConnect.disconnect()
    }

    suspend fun unlockVault(password: String): Result<DecryptedVault> = withContext(Dispatchers.IO) {
        val user = _state.value.user
            ?: return@withContext Result.failure(IllegalStateException("Sign in to NepTune Cloud first"))
        _state.value = _state.value.copy(busy = true, error = null)
        runCatching {
            val key = CloudCrypto.deriveVaultKey(password, user.kdf)
            // Verify the key against existing vault slots if any exist before persisting it.
            val items = CloudClient.listVault()
            val decoded = decryptItems(items, key)
            vaultKeyBytes = key
            prefs?.edit { putString(K_VAULT_KEY, CloudCrypto.encodeBase64(key)) }
            _state.value = _state.value.copy(
                vaultUnlocked = true,
                vault = decoded,
                busy = false,
                error = null,
            )
            hydrateFromVault(decoded)
            decoded
        }.onFailure { err ->
            _state.value = _state.value.copy(
                busy = false,
                error = err.message ?: "Could not unlock vault (wrong password?)",
            )
        }
    }

    fun lockVault() {
        vaultKeyBytes = null
        prefs?.edit { remove(K_VAULT_KEY) }
        _state.value = _state.value.copy(vaultUnlocked = false, vault = null)
    }

    suspend fun refreshVault(): Result<DecryptedVault> = withContext(Dispatchers.IO) {
        val key = vaultKeyBytes
            ?: return@withContext Result.failure(IllegalStateException("Vault is locked"))
        if (!isAuthenticated) {
            return@withContext Result.failure(IllegalStateException("Not signed in"))
        }
        runCatching {
            val items = CloudClient.listVault()
            val decoded = decryptItems(items, key)
            _state.value = _state.value.copy(vault = decoded, vaultUnlocked = true)
            hydrateFromVault(decoded)
            decoded
        }
    }

    suspend fun saveYtmToVault(): Result<Unit> = withContext(Dispatchers.IO) {
        val key = vaultKeyBytes
            ?: return@withContext Result.failure(IllegalStateException("Vault is locked"))
        val snap = AccountStore.activeStoredSnapshot()
            ?: return@withContext Result.failure(IllegalStateException("No active YouTube Music session on this device"))
        runCatching {
            val acct = VaultYtmAccount(
                id = snap["id"] ?: "default",
                cookie = snap["cookie"].orEmpty(),
                name = snap["name"]?.takeIf { it.isNotBlank() },
                email = snap["email"]?.takeIf { it.isNotBlank() },
                photo = snap["photo"],
                pageId = snap["pageId"],
                dataSyncId = snap["dataSyncId"],
                channelName = snap["channelName"],
            )
            val data = YtmVaultData(accounts = listOf(acct), activeId = acct.id, connected = true)
            val plaintext = CloudClient.json.encodeToString(data)
            val sealed = CloudCrypto.encryptVaultSlot(SLOT_YTM, plaintext, key)
            val wire = CloudClient.putVaultSlot(SLOT_YTM, sealed)
            val prev = _state.value.vault ?: DecryptedVault()
            _state.value = _state.value.copy(
                vault = prev.copy(
                    ytmAccounts = data,
                    versions = prev.versions + (SLOT_YTM to wire.version),
                ),
            )
        }
    }

    suspend fun saveSpotifyToVault(spDcOverride: String? = null): Result<Unit> = withContext(Dispatchers.IO) {
        val key = vaultKeyBytes
            ?: return@withContext Result.failure(IllegalStateException("Vault is locked"))
        val spDc = (spDcOverride ?: spotifyCookieProvider?.invoke())?.trim()
        if (spDc.isNullOrBlank()) {
            return@withContext Result.failure(IllegalStateException("No Spotify session on this device"))
        }
        runCatching {
            val data = SpotifyVaultData(spDc = spDc, connected = true)
            val plaintext = CloudClient.json.encodeToString(data)
            val sealed = CloudCrypto.encryptVaultSlot(SLOT_SPOTIFY, plaintext, key)
            val wire = CloudClient.putVaultSlot(SLOT_SPOTIFY, sealed)
            val prev = _state.value.vault ?: DecryptedVault()
            _state.value = _state.value.copy(
                vault = prev.copy(
                    spotify = data,
                    versions = prev.versions + (SLOT_SPOTIFY to wire.version),
                ),
            )
        }
    }

    suspend fun saveAddonsToVault(): Result<Unit> = withContext(Dispatchers.IO) {
        val key = vaultKeyBytes
            ?: return@withContext Result.failure(IllegalStateException("Vault is locked"))
        runCatching {
            val entries = AddonStore.addons.value
                .filterNot { it.admin }
                .map { addon ->
                    VaultAddonEntry(
                        id = addon.manifest.id,
                        key = addon.key,
                        name = addon.manifest.name,
                        url = addon.base,
                        enabled = addon.enabled,
                    )
                }
            val homePrefs = com.opentune.data.addons.AddonHomeShelves.prefs.value
            val data = AddonsVaultData(
                items = entries,
                jioSaavn = AppSettings.playback.value.jioSaavnQuality,
                homeShelfOrder = homePrefs.order,
                homeShelfDisabled = homePrefs.disabled.toList(),
                playlistOrder = AddonStore.playlistOrder.value,
            )
            val plaintext = CloudClient.json.encodeToString(data)
            val sealed = CloudCrypto.encryptVaultSlot(SLOT_ADDONS, plaintext, key)
            val wire = CloudClient.putVaultSlot(SLOT_ADDONS, sealed)
            val prev = _state.value.vault ?: DecryptedVault()
            _state.value = _state.value.copy(
                vault = prev.copy(
                    addons = data,
                    versions = prev.versions + (SLOT_ADDONS to wire.version),
                ),
            )
        }
    }

    /** Uploads all locally available accounts & add-ons to the Zero-Knowledge Vault. */
    suspend fun syncAllToVault(): Result<Int> = withContext(Dispatchers.IO) {
        if (vaultKeyBytes == null) {
            return@withContext Result.failure(IllegalStateException("Vault is locked"))
        }
        var uploaded = 0
        if (AccountStore.activeCookie() != null && saveYtmToVault().isSuccess) uploaded++
        if (!spotifyCookieProvider?.invoke().isNullOrBlank() && saveSpotifyToVault().isSuccess) uploaded++
        if (saveAddonsToVault().isSuccess) uploaded++
        Result.success(uploaded)
    }

    /** Re-runs Spotify hydration once the app layer registers [onSpotifyCookieFromCloud]. */
    fun notifySpotifyHookReady() {
        val spDc = _state.value.vault?.spotify?.spDc?.takeIf { it.isNotBlank() } ?: return
        scope.launch {
            runCatching { onSpotifyCookieFromCloud?.invoke(spDc) }
        }
    }

    private fun decryptItems(items: List<CloudVaultItemWire>, key: ByteArray): DecryptedVault {
        var ytm: YtmVaultData? = null
        var spotify: SpotifyVaultData? = null
        var addons: AddonsVaultData? = null
        var addonAuth: AddonAuthVaultData? = null
        val versions = mutableMapOf<String, Int>()
        for (item in items) {
            versions[item.slot] = item.version
            val plaintext = CloudCrypto.decryptVaultSlot(item, key)
            when (item.slot) {
                SLOT_YTM -> ytm = runCatching { CloudClient.json.decodeFromString<YtmVaultData>(plaintext) }.getOrNull()
                SLOT_SPOTIFY -> spotify = runCatching { CloudClient.json.decodeFromString<SpotifyVaultData>(plaintext) }.getOrNull()
                SLOT_ADDONS -> addons = runCatching { CloudClient.json.decodeFromString<AddonsVaultData>(plaintext) }.getOrNull()
                SLOT_ADDON_AUTH -> addonAuth = runCatching { CloudClient.json.decodeFromString<AddonAuthVaultData>(plaintext) }.getOrNull()
            }
        }
        return DecryptedVault(ytmAccounts = ytm, spotify = spotify, addons = addons, addonAuth = addonAuth, versions = versions)
    }

    suspend fun saveAddonAuth(
        addonId: String,
        token: String,
        accountName: String? = null,
        avatarUrl: String? = null,
        refreshToken: String? = null,
        expiresAt: Long? = null,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        val key = vaultKeyBytes
            ?: return@withContext Result.failure(IllegalStateException("Vault is locked"))
        val cleanId = addonId.trim().lowercase()
        val cleanToken = token.trim()
        if (cleanId.isBlank() || cleanToken.isBlank()) {
            return@withContext Result.failure(IllegalArgumentException("Missing add-on id or token"))
        }
        runCatching {
            val prev = _state.value.vault ?: DecryptedVault()
            val existing = prev.addonAuth?.accounts?.get(cleanId)
            val cleanRefresh = refreshToken?.trim()?.takeIf { it.isNotBlank() } ?: existing?.refreshToken
            val resolvedExp = expiresAt ?: decodeJwtExpMs(cleanToken)
            val updated = (prev.addonAuth?.accounts ?: emptyMap()) + (cleanId to AddonAuthVaultAccount(
                token = cleanToken,
                refreshToken = cleanRefresh,
                expiresAt = resolvedExp,
                accountName = accountName ?: existing?.accountName,
                avatarUrl = avatarUrl ?: existing?.avatarUrl,
                updatedAt = System.currentTimeMillis(),
            ))
            val data = AddonAuthVaultData(accounts = updated)
            val plaintext = CloudClient.json.encodeToString(data)
            val sealed = CloudCrypto.encryptVaultSlot(SLOT_ADDON_AUTH, plaintext, key)
            val wire = CloudClient.putVaultSlot(SLOT_ADDON_AUTH, sealed)
            _state.value = _state.value.copy(
                vault = prev.copy(
                    addonAuth = data,
                    versions = prev.versions + (SLOT_ADDON_AUTH to wire.version),
                ),
            )
            applyAddonAuthToStore(data)
        }
    }

    suspend fun removeAddonAuth(addonId: String): Result<Unit> = withContext(Dispatchers.IO) {
        val key = vaultKeyBytes
            ?: return@withContext Result.failure(IllegalStateException("Vault is locked"))
        val cleanId = addonId.trim().lowercase()
        runCatching {
            val prev = _state.value.vault ?: DecryptedVault()
            val updated = (prev.addonAuth?.accounts ?: emptyMap()) - cleanId
            val data = AddonAuthVaultData(accounts = updated)
            val plaintext = CloudClient.json.encodeToString(data)
            val sealed = CloudCrypto.encryptVaultSlot(SLOT_ADDON_AUTH, plaintext, key)
            val wire = CloudClient.putVaultSlot(SLOT_ADDON_AUTH, sealed)
            _state.value = _state.value.copy(
                vault = prev.copy(
                    addonAuth = data,
                    versions = prev.versions + (SLOT_ADDON_AUTH to wire.version),
                ),
            )
            applyAddonAuthToStore(data)
        }
    }

    private fun decodeJwtExpMs(token: String?): Long? {
        if (token.isNullOrBlank()) return null
        val parts = token.split('.')
        if (parts.size != 3) return null
        return runCatching {
            val decoded = android.util.Base64.decode(parts[1], android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
            val exp = org.json.JSONObject(String(decoded, Charsets.UTF_8)).optLong("exp", -1L)
            if (exp > 0L) exp * 1000L else null
        }.getOrNull()
    }

    private val addonRefreshMutex = kotlinx.coroutines.sync.Mutex()

    suspend fun refreshExpiringAddonTokens() = withContext(Dispatchers.IO) {
        if (vaultKeyBytes == null) return@withContext
        val accounts = _state.value.vault?.addonAuth?.accounts ?: return@withContext
        val leadMs = 10 * 60_000L
        addonRefreshMutex.withLock {
            val currentAccounts = _state.value.vault?.addonAuth?.accounts ?: return@withLock
            for ((addonId, account) in currentAccounts) {
                val addon = AddonStore.addons.value.firstOrNull {
                    !it.ownerOff && it.manifest.id.equals(addonId, ignoreCase = true)
                } ?: continue
                val isRefreshable = addon.manifest.auth?.refreshable == true
                val rt = account.refreshToken?.trim()?.takeIf { it.isNotBlank() }
                    ?: (if (isRefreshable) account.token.trim().takeIf { it.isNotBlank() } else null)
                    ?: continue
                val expMs = account.expiresAt ?: decodeJwtExpMs(account.token)
                if (expMs != null && expMs - System.currentTimeMillis() > leadMs) continue
                runCatching {
                    val refreshed = com.opentune.data.addons.AddonClient.forBase(addon.base)
                        .authRefresh(account.token, rt)
                    saveAddonAuth(
                        addonId = addonId,
                        token = refreshed.token,
                        accountName = account.accountName,
                        avatarUrl = account.avatarUrl,
                        refreshToken = refreshed.refreshToken,
                        expiresAt = refreshed.expiresAt,
                    )
                }.onFailure {
                    Log.w(TAG, "Auto-refresh failed for add-on $addonId: ${it.message}")
                }
            }
        }
    }

    private fun applyAddonAuthToStore(data: AddonAuthVaultData?) {
        val mapped = data?.accounts?.mapValues { (_, v) ->
            com.opentune.data.addons.AddonAuthAccount(
                token = v.token,
                refreshToken = v.refreshToken,
                expiresAt = v.expiresAt,
                accountName = v.accountName,
                avatarUrl = v.avatarUrl,
                updatedAt = v.updatedAt ?: 0L,
            )
        }.orEmpty()
        AddonStore.setAuthAccounts(mapped)
    }

    private suspend fun hydrateFromVault(vault: DecryptedVault) {
        // 1. YouTube Music account
        vault.ytmAccounts?.let { ytm ->
            val chosen = ytm.accounts.firstOrNull { it.id == ytm.activeId } ?: ytm.accounts.firstOrNull()
            if (chosen != null && chosen.cookie.isNotBlank()) {
                AccountStore.importFromCloud(
                    cookie = chosen.cookie,
                    name = chosen.name,
                    email = chosen.email,
                    photo = chosen.photo,
                    pageId = chosen.pageId,
                    dataSyncId = chosen.dataSyncId,
                    channelName = chosen.channelName,
                )
            }
        }

        // 2. Spotify sp_dc cookie (cached in :core so Android TV has Spotify Radio without WebView)
        vault.spotify?.spDc?.takeIf { it.isNotBlank() }?.let { spDc ->
            val clean = spDc.trim()
            cachedSpotifyCookie = clean
            prefs?.edit { putString(K_SPOTIFY_COOKIE, clean) }
            runCatching { onSpotifyCookieFromCloud?.invoke(clean) }
                .onFailure { Log.w(TAG, "Failed to hydrate Spotify session from vault", it) }
        }

        // 3. Protocol v2 Add-on accounts (e.g. SoundCloud OAuth)
        applyAddonAuthToStore(vault.addonAuth)
        runCatching { refreshExpiringAddonTokens() }

        // 4. Audio add-ons & JioSaavn toggle
        vault.addons?.let { addons ->
            addons.jioSaavn?.let { enabled ->
                if (AppSettings.playback.value.jioSaavnQuality != enabled) {
                    AppSettings.updatePlayback { it.copy(jioSaavnQuality = enabled) }
                }
            }
            if (addons.homeShelfOrder != null || addons.homeShelfDisabled != null) {
                com.opentune.data.addons.AddonHomeShelves.hydrateFromVault(
                    disabled = addons.homeShelfDisabled,
                    order = addons.homeShelfOrder,
                )
            }
            addons.playlistOrder?.let { order ->
                AddonStore.hydratePlaylistOrder(order)
            }
            for (entry in addons.items) {
                val base = runCatching { AddonProtocol.normalize(entry.url) }.getOrNull() ?: continue
                val existing = AddonStore.addons.value.firstOrNull { it.base == base }
                if (existing == null) {
                    runCatching {
                        val manifest = AddonClient.forBase(base).manifest()
                        AddonStore.add(base, manifest)
                        if (!entry.enabled) {
                            AddonStore.addons.value.firstOrNull { it.base == base }?.let { added ->
                                AddonStore.enable(added.key, false)
                            }
                        }
                    }.onFailure { Log.w(TAG, "Couldn't hydrate audio add-on from vault", it) }
                } else if (existing.enabled != entry.enabled) {
                    AddonStore.enable(existing.key, entry.enabled)
                }
            }
        }
    }

    private fun deriveAndStoreVaultKey(password: String, kdf: CloudKdf) {
        val key = CloudCrypto.deriveVaultKey(password, kdf)
        vaultKeyBytes = key
        prefs?.edit { putString(K_VAULT_KEY, CloudCrypto.encodeBase64(key)) }
        _state.value = _state.value.copy(vaultUnlocked = true)
    }

    private fun persistAuth(serverUrl: String, res: CloudAuthResponse) {
        val expiresAt = if (res.expiresIn > 0L) System.currentTimeMillis() + res.expiresIn * 1000L else 0L
        accessToken = res.accessToken
        accessTokenExpiresAtMs = expiresAt
        refreshToken = res.refreshToken
        prefs?.edit {
            putString(K_SERVER_URL, serverUrl)
            putString(K_ACCESS_TOKEN, res.accessToken)
            putLong(K_ACCESS_EXPIRES_AT, expiresAt)
            putString(K_REFRESH_TOKEN, res.refreshToken)
            putString(K_USER, CloudClient.json.encodeToString(res.user))
        }
        _state.value = _state.value.copy(
            serverUrl = serverUrl,
            user = res.user,
            authenticated = true,
            vaultUnlocked = vaultKeyBytes != null,
        )
        CloudProxy.onAuthChanged(true)
    }

    private fun clearLocalSession() {
        accessToken = null
        accessTokenExpiresAtMs = 0L
        refreshToken = null
        vaultKeyBytes = null
        cachedSpotifyCookie = null
        prefs?.edit {
            remove(K_ACCESS_TOKEN)
            remove(K_ACCESS_EXPIRES_AT)
            remove(K_REFRESH_TOKEN)
            remove(K_USER)
            remove(K_VAULT_KEY)
            remove(K_SPOTIFY_COOKIE)
        }
        _state.value = _state.value.copy(
            user = null,
            authenticated = false,
            vaultUnlocked = false,
            vault = null,
            busy = false,
        )
        AddonStore.setAuthAccounts(emptyMap())
        CloudProxy.onAuthChanged(false)
    }

    const val SLOT_YTM = "ytm_accounts"
    const val SLOT_SPOTIFY = "spotify"
    const val SLOT_ADDONS = "addons"
    const val SLOT_ADDON_AUTH = "addon_auth"
}
