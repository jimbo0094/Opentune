package com.opentune.playback

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import com.opentune.data.DebugLog as Log
import com.opentune.data.Http
import com.opentune.data.download.Downloads
import com.opentune.data.model.highResArtworkCandidates
import com.opentune.data.subsonic.Subsonic
import java.io.File
import java.io.FileNotFoundException
import java.net.InetAddress
import java.security.MessageDigest
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request

/**
 * Serves cover art to Android Auto, which only loads `content://` artwork
 * for the items it browses (see [CarArtwork]).
 *
 * `download/<videoId>` is a downloaded song's own cover file. `web?u=<url>`
 * is fetched once into the cache and served from there. Only YouTube's image
 * hosts and your own music server are fetched, so nothing can use this as a
 * general web proxy. The provider isn't exported: the browser that asked
 * for a list is granted read access to the artwork in it.
 */
class ArtworkProvider : ContentProvider() {
    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String = "image/jpeg"

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw SecurityException("Artwork is read-only")
        val file = when (uri.pathSegments.firstOrNull()) {
            "download" -> uri.pathSegments.getOrNull(1)?.let(Downloads::artFor)
            "web" -> uri.getQueryParameter("u")?.let(::cached)
            else -> null
        } ?: throw FileNotFoundException(uri.toString())
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    private fun cached(url: String): File? {
        val context = context ?: return null
        val dir = File(context.cacheDir, "car-art").apply { mkdirs() }
        val candidates = url.highResArtworkCandidates().ifEmpty { listOf(url) }
        for (candidate in candidates) {
            val parsed = candidate.toHttpUrlOrNull() ?: continue
            val host = parsed.host
            val isSubsonic = host == Subsonic.host()
            // https only, except your own server, which may be on a home network.
            if (parsed.scheme != "https" && !isSubsonic) continue

            val file = File(dir, sha1(candidate))
            if (file.length() > 0) return file

            val isKnownHost = ALLOWED_HOSTS.any { host == it || host.endsWith(".$it") }
            val allowed = isSubsonic || isKnownHost || (isRegisteredUrl(candidate) && isPublicHost(host))
            if (!allowed) continue

            val fetched = runCatching {
                Http.client.newCall(Request.Builder().url(candidate).build()).execute().use { response ->
                    val body = response.body
                    if (!response.isSuccessful || body == null) return@use null
                    val contentType = response.header("Content-Type")?.substringBefore(';')?.trim()?.lowercase()
                    if (!isSubsonic && !isKnownHost && !contentType.isNullOrBlank() && !contentType.startsWith("image/")) {
                        return@use null
                    }
                    val tmp = File.createTempFile(file.name, ".tmp", dir)
                    try {
                        val copied = copyBounded(body.byteStream(), tmp, MAX_BYTES)
                        if (!copied || tmp.length() == 0L) return@use null
                        if (!tmp.renameTo(file) && file.length() == 0L) return@use null
                        file.takeIf { it.length() > 0 }
                    } finally {
                        if (tmp.exists()) tmp.delete()
                    }
                }
            }.onFailure { Log.w(TAG, "artwork fetch failed", it) }.getOrNull()
            if (fetched != null) return fetched
        }
        return null
    }

    private fun copyBounded(input: java.io.InputStream, target: File, maxBytes: Long): Boolean {
        var total = 0L
        val buffer = ByteArray(16 * 1024)
        input.use { src ->
            target.outputStream().use { out ->
                while (true) {
                    val read = src.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > maxBytes) return false
                    out.write(buffer, 0, read)
                }
            }
        }
        return true
    }

    private fun sha1(text: String): String =
        MessageDigest.getInstance("SHA-1").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

    internal companion object {
        const val TAG = "ArtworkProvider"
        private const val MAX_REGISTERED_URLS = 2048
        private const val MAX_BYTES = 8L * 1024L * 1024L
        val ALLOWED_HOSTS = listOf("googleusercontent.com", "ytimg.com", "ggpht.com", "gstatic.com")

        private val registeredUrls = object : LinkedHashMap<String, Boolean>(256, 0.75f, true) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean =
                size > MAX_REGISTERED_URLS
        }

        fun registerUrl(url: String) {
            val candidates = url.highResArtworkCandidates().ifEmpty { listOf(url) }
            synchronized(registeredUrls) {
                for (candidate in candidates) {
                    if (candidate.startsWith("https://", ignoreCase = true) || candidate.startsWith("http://", ignoreCase = true)) {
                        registeredUrls[candidate] = true
                    }
                }
            }
        }

        fun isRegisteredUrl(url: String): Boolean =
            synchronized(registeredUrls) { registeredUrls.containsKey(url) }

        fun isPublicHost(host: String): Boolean {
            val lower = host.trim().lowercase()
            if (lower.isEmpty() || lower == "localhost" || lower.endsWith(".local")) return false
            val addrs = runCatching { InetAddress.getAllByName(lower) }.getOrNull() ?: return false
            if (addrs.isEmpty()) return false
            return addrs.none { addr ->
                addr.isAnyLocalAddress ||
                    addr.isLoopbackAddress ||
                    addr.isSiteLocalAddress ||
                    addr.isLinkLocalAddress ||
                    addr.isMulticastAddress
            }
        }

        fun canFetchUrl(url: String, hostCheck: (String) -> Boolean = ::isPublicHost): Boolean {
            val parsed = url.toHttpUrlOrNull() ?: return false
            val host = parsed.host
            if (host == Subsonic.host()) return true
            if (parsed.scheme != "https") return false
            if (ALLOWED_HOSTS.any { host == it || host.endsWith(".$it") }) return true
            return isRegisteredUrl(url) && hostCheck(host)
        }
    }
}
