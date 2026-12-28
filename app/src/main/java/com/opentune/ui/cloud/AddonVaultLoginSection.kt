package com.opentune.ui.cloud

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Message
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Login
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.compose.AsyncImage
import com.opentune.data.addons.AddonClient
import com.opentune.data.addons.AddonProtocol
import com.opentune.data.addons.AddonStore
import com.opentune.data.addons.AudioAddon
import com.opentune.data.cloud.CloudStore
import com.opentune.data.Pills
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

private data class HybridTokens(val web: String? = null, val api: String? = null)

private fun parseHybridTokens(raw: String?): HybridTokens {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isBlank()) return HybridTokens()
    if (trimmed.startsWith("{")) {
        runCatching {
            val obj = JSONObject(trimmed)
            if (obj.optInt("v", 0) == 2 || obj.has("api") || obj.has("web")) {
                return HybridTokens(
                    web = obj.optString("web").trim().takeIf { it.isNotBlank() },
                    api = obj.optString("api").trim().takeIf { it.isNotBlank() },
                )
            }
        }
    }
    return HybridTokens(web = trimmed, api = null)
}

private fun encodeHybridTokens(tokens: HybridTokens): String? {
    val web = tokens.web?.trim()?.takeIf { it.isNotBlank() }
    val api = tokens.api?.trim()?.takeIf { it.isNotBlank() }
    if (api != null) {
        return JSONObject().apply {
            put("v", 2)
            if (web != null) put("web", web)
            put("api", api)
        }.toString()
    }
    return web
}

/**
 * Dynamically lists installed Protocol v2 add-ons that declare `login = true`
 * inside the Zero-Knowledge Vault card, allowing native WebView, OAuth 2.1, or token sign-in.
 */
@Composable
internal fun AddonVaultLoginSection() {
    val addons by AddonStore.addons.collectAsState()
    val authAccounts by AddonStore.authAccounts.collectAsState()
    val scope = rememberCoroutineScope()

    val loginAddons = remember(addons) {
        addons.filter { !it.ownerOff && it.manifest.isV2 && it.manifest.login }
    }
    if (loginAddons.isEmpty()) return

    var webLoginTarget by remember { mutableStateOf<AudioAddon?>(null) }
    var oauthLoginTarget by remember { mutableStateOf<AudioAddon?>(null) }
    var tokenDialogTarget by remember { mutableStateOf<AudioAddon?>(null) }
    var tokenInput by remember { mutableStateOf("") }
    var busyId by remember { mutableStateOf<String?>(null) }
    var expiredIds by remember { mutableStateOf<Set<String>>(emptySet()) }

    LaunchedEffect(loginAddons, authAccounts) {
        val checkedExpired = mutableSetOf<String>()
        for (addon in loginAddons) {
            val addonId = addon.manifest.id.lowercase()
            val account = authAccounts[addonId] ?: continue
            if (account.token.isBlank()) continue
            val me = runCatching { AddonClient.forBase(addon.base).authMe(account.token) }.getOrNull()
            if (me != null && !me.authenticated) {
                var recovered = false
                if (addon.manifest.auth?.refreshable == true) {
                    val rt = account.refreshToken?.trim()?.takeIf { it.isNotBlank() } ?: account.token
                    val refreshed = runCatching {
                        AddonClient.forBase(addon.base).authRefresh(account.token, rt)
                    }.getOrNull()
                    if (refreshed != null && refreshed.token.isNotBlank()) {
                        val recheck = runCatching { AddonClient.forBase(addon.base).authMe(refreshed.token) }.getOrNull()
                        if (recheck?.authenticated == true) {
                            CloudStore.saveAddonAuth(
                                addonId = addonId,
                                token = refreshed.token,
                                accountName = recheck.accountName ?: account.accountName,
                                avatarUrl = recheck.avatarUrl ?: account.avatarUrl,
                                refreshToken = refreshed.refreshToken,
                                expiresAt = refreshed.expiresAt ?: recheck.expiresAt,
                            )
                            recovered = true
                        }
                    }
                }
                if (!recovered) checkedExpired += addonId
            }
        }
        expiredIds = checkedExpired
    }

    fun saveWebToken(addon: AudioAddon, rawToken: String, rawRefreshToken: String? = null) {
        val clean = rawToken.trim()
        val cleanRefresh = rawRefreshToken?.trim()?.takeIf { it.isNotBlank() }
        if (clean.isBlank()) return
        val addonId = addon.manifest.id.lowercase()
        val existing = authAccounts[addonId]
        val existingTokens = parseHybridTokens(existing?.token)
        val existingRefresh = parseHybridTokens(existing?.refreshToken)
        val mergedToken = encodeHybridTokens(HybridTokens(web = clean, api = existingTokens.api)) ?: clean
        val mergedRefresh = encodeHybridTokens(
            HybridTokens(web = cleanRefresh ?: existingRefresh.web, api = existingRefresh.api),
        )
        busyId = addonId
        scope.launch {
            val me = runCatching { AddonClient.forBase(addon.base).authMe(mergedToken) }.getOrNull()
            if (me != null && !me.authenticated) {
                busyId = null
                Pills.error("${addon.manifest.name} rejected that session")
                return@launch
            }
            val res = CloudStore.saveAddonAuth(
                addonId = addonId,
                token = mergedToken,
                accountName = me?.accountName ?: existing?.accountName,
                avatarUrl = me?.avatarUrl ?: existing?.avatarUrl,
                refreshToken = mergedRefresh,
                expiresAt = me?.expiresAt ?: existing?.expiresAt,
            )
            busyId = null
            res.onSuccess {
                expiredIds = expiredIds - addonId
                val label = me?.accountName?.let { " as $it" }.orEmpty()
                Pills.done("${addon.manifest.name} connected$label & synced to Vault")
            }.onFailure {
                Pills.error(it.message ?: "Failed to save ${addon.manifest.name} session")
            }
        }
    }

    fun saveOAuthToken(
        addon: AudioAddon,
        apiToken: String,
        apiRefreshToken: String?,
        expiresAt: Long?,
        accountName: String?,
        avatarUrl: String?,
    ) {
        val addonId = addon.manifest.id.lowercase()
        val existing = authAccounts[addonId]
        val existingTokens = parseHybridTokens(existing?.token)
        val existingRefresh = parseHybridTokens(existing?.refreshToken)
        val mergedToken = encodeHybridTokens(HybridTokens(web = existingTokens.web, api = apiToken)) ?: return
        val mergedRefresh = encodeHybridTokens(
            HybridTokens(web = existingRefresh.web, api = apiRefreshToken ?: existingRefresh.api),
        )
        val earliestExp = listOfNotNull(existing?.expiresAt, expiresAt).filter { it > 0L }.minOrNull()
        busyId = addonId
        scope.launch {
            val res = CloudStore.saveAddonAuth(
                addonId = addonId,
                token = mergedToken,
                accountName = accountName ?: existing?.accountName,
                avatarUrl = avatarUrl ?: existing?.avatarUrl,
                refreshToken = mergedRefresh,
                expiresAt = earliestExp,
            )
            busyId = null
            res.onSuccess {
                expiredIds = expiredIds - addonId
                val label = (accountName ?: existing?.accountName)?.let { " as $it" }.orEmpty()
                Pills.done("${addon.manifest.name} OAuth connected$label (playlists & likes enabled)")
            }.onFailure {
                Pills.error(it.message ?: "Failed to save ${addon.manifest.name} OAuth")
            }
        }
    }

    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        loginAddons.forEach { addon ->
            val addonId = addon.manifest.id.lowercase()
            val account = authAccounts[addonId]
            val connected = account != null && account.token.isNotBlank()
            val isExpired = connected && addonId in expiredIds
            val parsedTokens = remember(account?.token) { parseHybridTokens(account?.token) }
            val hasOfficialApi = !parsedTokens.api.isNullOrBlank()
            val iconUrl = remember(addon.base, addon.manifest.iconUrl) {
                AddonProtocol.resolveIconUrl(addon.base, addon.manifest.iconUrl)
            }
            val oauthUrl = remember(addon.base, addon.manifest.auth?.oauthStartUrl) {
                AddonProtocol.resolveIconUrl(addon.base, addon.manifest.auth?.oauthStartUrl)
            }
            val canWebLogin = !addon.manifest.auth?.loginUrl.isNullOrBlank() &&
                !addon.manifest.auth?.cookieName.isNullOrBlank()
            val isBusy = busyId == addonId

            Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (iconUrl != null) {
                        AsyncImage(
                            model = iconUrl,
                            contentDescription = addon.manifest.name,
                            modifier = Modifier.size(28.dp),
                        )
                    } else {
                        Icon(Icons.Rounded.Key, null, modifier = Modifier.size(24.dp))
                    }
                    Column(Modifier.weight(1f)) {
                        Text(
                            addon.manifest.name,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val subtitle = when {
                            isExpired -> "Cookie expired · Sign in again"
                            connected -> buildList {
                                add("Connected · ${account.accountName ?: "Signed in"}")
                                if (hasOfficialApi) add("Playlists & Likes")
                            }.joinToString(" · ")
                            addon.manifest.loginRequired -> "Not connected · Sign-in required"
                            else -> "Not connected"
                        }
                        Text(
                            subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = if (isExpired) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (connected) {
                        IconButton(
                            enabled = !isBusy,
                            onClick = {
                                busyId = addonId
                                scope.launch {
                                    val res = CloudStore.removeAddonAuth(addonId)
                                    busyId = null
                                    res.onSuccess { Pills.done("${addon.manifest.name} disconnected") }
                                        .onFailure { Pills.error(it.message ?: "Failed to disconnect") }
                                }
                            },
                        ) {
                            Icon(Icons.Rounded.Delete, contentDescription = "Disconnect ${addon.manifest.name}")
                        }
                    }
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (oauthUrl != null) {
                        FilledTonalButton(
                            enabled = !isBusy,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            onClick = { oauthLoginTarget = addon },
                        ) {
                            Icon(Icons.Rounded.Link, null, Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(if (hasOfficialApi) "Reconnect OAuth" else "Connect OAuth")
                        }
                    }
                    if (canWebLogin) {
                        FilledTonalButton(
                            enabled = !isBusy,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            onClick = { webLoginTarget = addon },
                        ) {
                            Icon(Icons.Rounded.Login, null, Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(if (!parsedTokens.web.isNullOrBlank()) "Re-sign in" else "Sign in")
                        }
                    } else if (oauthUrl == null) {
                        FilledTonalButton(
                            enabled = !isBusy,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            onClick = {
                                tokenInput = ""
                                tokenDialogTarget = addon
                            },
                        ) {
                            Icon(Icons.Rounded.Key, null, Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("Token")
                        }
                    }
                }
            }
        }
    }

    oauthLoginTarget?.let { target ->
        val oauthUrl = AddonProtocol.resolveIconUrl(target.base, target.manifest.auth?.oauthStartUrl)
        if (oauthUrl != null) {
            AddonOAuthLoginDialog(
                title = "Connect ${target.manifest.name}",
                startUrl = oauthUrl,
                onDismiss = { oauthLoginTarget = null },
                onOAuthCaptured = { apiToken, apiRefresh, expiresAt, accountName, avatarUrl ->
                    oauthLoginTarget = null
                    saveOAuthToken(target, apiToken, apiRefresh, expiresAt, accountName, avatarUrl)
                },
            )
        }
    }

    webLoginTarget?.let { target ->
        val auth = target.manifest.auth
        val loginUrl = auth?.loginUrl
        val cookieName = auth?.cookieName
        val captureFullCookie = auth?.type.equals("cookie", ignoreCase = true)
        val previousToken = parseHybridTokens(authAccounts[target.manifest.id.lowercase()]?.token).web
        if (!loginUrl.isNullOrBlank() && !cookieName.isNullOrBlank()) {
            AddonWebLoginDialog(
                title = "Sign in to ${auth.label ?: target.manifest.name}",
                loginUrl = loginUrl,
                cookieName = cookieName,
                refreshCookieName = auth.refreshCookieName,
                cookieDomains = auth.cookieDomains,
                captureFullCookie = captureFullCookie,
                previousToken = previousToken,
                onDismiss = { webLoginTarget = null },
                onTokenCaptured = { captured, refresh ->
                    webLoginTarget = null
                    saveWebToken(target, captured, refresh)
                },
            )
        }
    }

    tokenDialogTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { tokenDialogTarget = null },
            title = { Text("Connect ${target.manifest.name}") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    target.manifest.auth?.instructions?.takeIf { it.isNotBlank() }?.let { guide ->
                        Text(
                            guide,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    OutlinedTextField(
                        value = tokenInput,
                        onValueChange = { tokenInput = it },
                        label = { Text(target.manifest.auth?.cookieName ?: "Access token") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = tokenInput.isNotBlank(),
                    onClick = {
                        val value = tokenInput
                        tokenDialogTarget = null
                        saveWebToken(target, value)
                    },
                ) { Text("Save") }
            },
            dismissButton = {
                TextButton(onClick = { tokenDialogTarget = null }) { Text("Cancel") }
            },
        )
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun AddonOAuthLoginDialog(
    title: String,
    startUrl: String,
    onDismiss: () -> Unit,
    onOAuthCaptured: (apiToken: String, apiRefreshToken: String?, expiresAt: Long?, accountName: String?, avatarUrl: String?) -> Unit,
) {
    var captured by remember { mutableStateOf(false) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    LaunchedEffect(startUrl) {
        while (!captured) {
            delay(800)
            val wv = webViewRef ?: continue
            wv.evaluateJavascript(
                "(function(){ return window.__OPENTUNE_OAUTH_RESULT__ ? JSON.stringify(window.__OPENTUNE_OAUTH_RESULT__) : ''; })()",
            ) { raw ->
                if (captured || raw.isNullOrBlank() || raw == "null" || raw == "\"\"") return@evaluateJavascript
                runCatching {
                    val unquoted = org.json.JSONTokener(raw).nextValue()?.toString().orEmpty()
                    if (!unquoted.startsWith("{")) return@evaluateJavascript
                    val obj = JSONObject(unquoted)
                    if (obj.optString("type") == "opentune-addon-oauth") {
                        val apiToken = obj.optString("apiToken").trim()
                        if (apiToken.isNotBlank()) {
                            captured = true
                            val apiRefresh = obj.optString("apiRefreshToken").trim().takeIf { it.isNotBlank() }
                            val exp = obj.optLong("expiresAt", 0L).takeIf { it > 0L }
                            val accountName = obj.optString("accountName").trim().takeIf { it.isNotBlank() }
                            val avatarUrl = obj.optString("avatarUrl").trim().takeIf { it.isNotBlank() }
                            onOAuthCaptured(apiToken, apiRefresh, exp, accountName, avatarUrl)
                        }
                    }
                }
            }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxSize().padding(12.dp),
            shape = RoundedCornerShape(20.dp),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                ) {
                    Text(
                        title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close")
                    }
                }
                HorizontalDivider()
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        val container = FrameLayout(ctx).apply {
                            layoutParams = ViewGroup.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT,
                            )
                        }
                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        val wv = WebView(ctx).apply {
                            setBackgroundColor(Color.WHITE)
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.javaScriptCanOpenWindowsAutomatically = true
                            settings.setSupportMultipleWindows(true)
                            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                            settings.userAgentString = settings.userAgentString
                                .replace("; wv", "")
                                .replace(Regex("""Version/\d+\.\d+\s+"""), "")
                            cm.setAcceptThirdPartyCookies(this, true)
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                                    val scheme = request?.url?.scheme?.lowercase().orEmpty()
                                    return scheme != "http" && scheme != "https"
                                }
                            }
                            webChromeClient = object : WebChromeClient() {
                                override fun onCreateWindow(
                                    view: WebView?,
                                    isDialog: Boolean,
                                    isUserGesture: Boolean,
                                    resultMsg: Message?,
                                ): Boolean {
                                    val popup = WebView(ctx).apply {
                                        setBackgroundColor(Color.WHITE)
                                        settings.javaScriptEnabled = true
                                        settings.domStorageEnabled = true
                                        settings.userAgentString = this@apply.settings.userAgentString
                                        cm.setAcceptThirdPartyCookies(this, true)
                                        webViewClient = object : WebViewClient() {
                                            override fun shouldOverrideUrlLoading(v: WebView?, req: WebResourceRequest?): Boolean {
                                                val scheme = req?.url?.scheme?.lowercase().orEmpty()
                                                return scheme != "http" && scheme != "https"
                                            }
                                        }
                                        webChromeClient = object : WebChromeClient() {
                                            override fun onCloseWindow(window: WebView?) {
                                                container.removeView(window)
                                                window?.destroy()
                                            }
                                        }
                                    }
                                    container.addView(
                                        popup,
                                        FrameLayout.LayoutParams(
                                            FrameLayout.LayoutParams.MATCH_PARENT,
                                            FrameLayout.LayoutParams.MATCH_PARENT,
                                        ),
                                    )
                                    val transport = resultMsg?.obj as? WebView.WebViewTransport
                                    transport?.webView = popup
                                    resultMsg?.sendToTarget()
                                    return true
                                }
                            }
                            loadUrl(startUrl)
                        }
                        webViewRef = wv
                        container.addView(
                            wv,
                            FrameLayout.LayoutParams(
                                FrameLayout.LayoutParams.MATCH_PARENT,
                                FrameLayout.LayoutParams.MATCH_PARENT,
                            ),
                        )
                        container
                    },
                )
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun AddonWebLoginDialog(
    title: String,
    loginUrl: String,
    cookieName: String,
    refreshCookieName: String? = null,
    cookieDomains: List<String>,
    captureFullCookie: Boolean = false,
    previousToken: String? = null,
    onDismiss: () -> Unit,
    onTokenCaptured: (token: String, refreshToken: String?) -> Unit,
) {
    var captured by remember { mutableStateOf(false) }

    fun urlsForCookies(url: String?): List<String> = buildList {
        if (!url.isNullOrBlank()) add(url)
        add(loginUrl)
        cookieDomains.forEach { d ->
            val clean = d.trim().removePrefix(".")
            if (clean.isNotBlank()) add("https://$clean/")
        }
    }.distinct()

    fun readCookieByName(name: String, url: String?, ignoreValue: String? = null): String? {
        val cm = CookieManager.getInstance()
        val prefix = "$name="
        for (u in urlsForCookies(url)) {
            val cookieStr = cm.getCookie(u) ?: continue
            for (part in cookieStr.split(';')) {
                val trimmed = part.trim()
                if (trimmed.startsWith(prefix, ignoreCase = false)) {
                    val value = trimmed.substring(prefix.length).trim()
                    if (value.length > 4 && value != ignoreValue) return value
                }
            }
        }
        return null
    }

    fun extractFullCookieHeader(url: String?): String? {
        val cm = CookieManager.getInstance()
        val merged = linkedMapOf<String, String>()
        for (u in urlsForCookies(url)) {
            val cookieStr = cm.getCookie(u) ?: continue
            for (part in cookieStr.split(';')) {
                val eq = part.indexOf('=')
                if (eq <= 0) continue
                val k = part.substring(0, eq).trim()
                val v = part.substring(eq + 1).trim()
                if (k.isNotBlank() && v.isNotBlank()) merged[k] = v
            }
        }
        val marker = merged[cookieName] ?: merged["__Secure-3PAPISID"] ?: merged["__Secure-1PAPISID"] ?: return null
        if (marker.length <= 4) return null
        val full = merged.entries.joinToString("; ") { "${it.key}=${it.value}" }
        return if (full != previousToken) full else null
    }

    fun extractCookie(url: String?): String? =
        if (captureFullCookie) extractFullCookieHeader(url) else readCookieByName(cookieName, url, previousToken)

    fun extractRefreshCookie(url: String?): String? =
        refreshCookieName?.takeIf { it.isNotBlank() }?.let { readCookieByName(it, url) }

    fun tryCapture(url: String?): Boolean {
        if (captured) return true
        val token = extractCookie(url)
        if (!token.isNullOrBlank()) {
            captured = true
            CookieManager.getInstance().flush()
            onTokenCaptured(token, extractRefreshCookie(url))
            return true
        }
        return false
    }

    LaunchedEffect(loginUrl, cookieName) {
        while (!captured) {
            delay(1_000L)
            tryCapture(null)
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            modifier = Modifier.fillMaxSize().padding(12.dp),
            shape = RoundedCornerShape(20.dp),
            color = MaterialTheme.colorScheme.surface,
        ) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                ) {
                    Text(
                        title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close")
                    }
                }
                HorizontalDivider()
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { context ->
                        val container = FrameLayout(context)
                        val popups = mutableListOf<WebView>()
                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        // Expire any stale auth cookie before loading loginUrl so Re-sign in
                        // never captures the old expired token (while preserving long-lived
                        // session cookies on auth subdomains for faster re-authentication).
                        cm.setCookie(loginUrl, "$cookieName=; Max-Age=0; Path=/")
                        cookieDomains.forEach { d ->
                            val clean = d.trim().removePrefix(".")
                            if (clean.isNotBlank()) {
                                cm.setCookie("https://$clean/", "$cookieName=; Max-Age=0; Path=/")
                                cm.setCookie("https://$clean/", "$cookieName=; Max-Age=0; Path=/; Domain=.$clean")
                            }
                        }
                        cm.flush()

                        fun checkOnMain(view: WebView, url: String?) {
                            if (captured) return
                            val token = extractCookie(url)
                            if (!token.isNullOrBlank()) {
                                captured = true
                                cm.flush()
                                val refresh = extractRefreshCookie(url)
                                view.post { onTokenCaptured(token, refresh) }
                            }
                        }

                        lateinit var createWebView: () -> WebView
                        createWebView = {
                            WebView(context).apply {
                                setBackgroundColor(Color.WHITE)
                                settings.javaScriptEnabled = true
                                settings.domStorageEnabled = true
                                settings.javaScriptCanOpenWindowsAutomatically = true
                                settings.setSupportMultipleWindows(true)
                                settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                settings.userAgentString = settings.userAgentString
                                    .replace("; wv", "")
                                    .replace(Regex("""Version/\d+\.\d+ """), "")
                                cm.setAcceptThirdPartyCookies(this, true)
                                webViewClient = object : WebViewClient() {
                                    override fun onPageFinished(view: WebView?, url: String?) {
                                        super.onPageFinished(view, url)
                                        if (view != null) checkOnMain(view, url)
                                    }
                                    override fun shouldOverrideUrlLoading(
                                        view: WebView?,
                                        request: WebResourceRequest?,
                                    ): Boolean {
                                        val uri = request?.url
                                        if (view != null) checkOnMain(view, uri?.toString())
                                        val scheme = uri?.scheme
                                        return scheme != "https" && scheme != "http"
                                    }
                                }
                                webChromeClient = object : WebChromeClient() {
                                    override fun onCreateWindow(
                                        view: WebView,
                                        isDialog: Boolean,
                                        isUserGesture: Boolean,
                                        resultMsg: Message,
                                    ): Boolean {
                                        val child = createWebView()
                                        popups.add(child)
                                        container.addView(
                                            child,
                                            FrameLayout.LayoutParams(
                                                ViewGroup.LayoutParams.MATCH_PARENT,
                                                ViewGroup.LayoutParams.MATCH_PARENT,
                                            ),
                                        )
                                        (resultMsg.obj as WebView.WebViewTransport).webView = child
                                        resultMsg.sendToTarget()
                                        return true
                                    }

                                    override fun onCloseWindow(window: WebView) {
                                        popups.remove(window)
                                        (window.parent as? ViewGroup)?.removeView(window)
                                        window.destroy()
                                        checkOnMain(this@apply, null)
                                    }
                                }
                            }
                        }

                        val root = createWebView()
                        container.addView(
                            root,
                            FrameLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT,
                            ),
                        )
                        root.loadUrl(loginUrl)
                        container
                    },
                    onRelease = { container ->
                        for (i in container.childCount - 1 downTo 0) {
                            (container.getChildAt(i) as? WebView)?.destroy()
                        }
                        container.removeAllViews()
                    },
                )
            }
        }
    }
}
