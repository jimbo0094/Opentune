package com.opentune.data.cloud

import com.opentune.data.history.PlayRecord
import com.opentune.data.library.LocalPlaylist
import com.opentune.data.library.SmartRules
import com.opentune.data.library.SongRef
import com.opentune.data.model.Song
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
data class CloudKdfParams(
    val iterations: Int? = 600_000,
)

@Serializable
data class CloudKdf(
    val algorithm: String = "PBKDF2-SHA256",
    val salt: String,
    val params: CloudKdfParams = CloudKdfParams(),
)

@Serializable
data class CloudUser(
    val id: String,
    val username: String,
    val displayName: String,
    val role: String = "user",
    val createdAt: Long = 0L,
    val kdf: CloudKdf,
)

@Serializable
data class CloudAuthResponse(
    val user: CloudUser,
    val sessionId: String = "",
    val deviceId: String = "",
    val accessToken: String,
    val refreshToken: String,
    val expiresIn: Long = 0L,
)

@Serializable
data class CloudAuthStatus(
    val hasUsers: Boolean = false,
    val registrationMode: String = "invite_only",
    val requiresInvite: Boolean = false,
    val remoteLoginEnabled: Boolean = false,
    val serverName: String = "NepTune Cloud",
) {
    val initialized: Boolean get() = hasUsers
    val inviteRequired: Boolean get() = requiresInvite
}

@Serializable
data class CloudDeviceCodeStart(
    val code: String,
    val formattedCode: String = "",
    val pollToken: String,
    val deviceId: String = "",
    val verificationUrl: String = "",
    val expiresAt: Long = 0L,
    val intervalSeconds: Int = 3,
)

@Serializable
data class CloudDeviceCodePollResponse(
    val status: String,
    val expiresAt: Long? = null,
    val wrappedVaultKey: String? = null,
    val accessToken: String? = null,
    val refreshToken: String? = null,
    val expiresIn: Long = 0L,
    val sessionId: String = "",
    val deviceId: String = "",
    val user: CloudUser? = null,
) {
    fun toAuthResponseOrNull(): CloudAuthResponse? {
        val u = user ?: return null
        val at = accessToken?.takeIf { it.isNotBlank() } ?: return null
        val rt = refreshToken?.takeIf { it.isNotBlank() } ?: return null
        return CloudAuthResponse(
            user = u,
            sessionId = sessionId,
            deviceId = deviceId,
            accessToken = at,
            refreshToken = rt,
            expiresIn = expiresIn,
        )
    }
}

@Serializable
data class CloudInvite(
    val code: String,
    val maxUses: Int = 1,
    val uses: Int = 0,
    val note: String? = null,
    val expiresAt: Long? = null,
    val revokedAt: Long? = null,
    val createdAt: Long = 0L,
)

@Serializable
data class CloudVaultItemWire(
    val slot: String,
    val ciphertext: String,
    val iv: String,
    val tag: String,
    val aad: String? = null,
    val version: Int = 1,
    val updatedAt: Long = 0L,
    val updatedByDeviceId: String? = null,
)

@Serializable
data class VaultYtmAccount(
    val id: String,
    val cookie: String,
    val name: String? = null,
    val email: String? = null,
    val photo: String? = null,
    val pageId: String? = null,
    val dataSyncId: String? = null,
    val channelName: String? = null,
    val authUser: String? = null,
)

@Serializable
data class YtmVaultData(
    val accounts: List<VaultYtmAccount> = emptyList(),
    val activeId: String? = null,
    val connected: Boolean? = true,
)

@Serializable
data class SpotifyVaultData(
    @SerialName("sp_dc")
    val spDc: String,
    val deviceId: String? = null,
    val connected: Boolean? = true,
)

@Serializable
data class VaultAddonEntry(
    val id: String? = null,
    val key: String? = null,
    val name: String,
    val url: String,
    val enabled: Boolean = true,
)

@Serializable
data class AddonsVaultData(
    val items: List<VaultAddonEntry> = emptyList(),
    val jioSaavn: Boolean? = null,
    val homeShelfOrder: List<String>? = null,
    val homeShelfDisabled: List<String>? = null,
    val playlistOrder: List<String>? = null,
)

@Serializable
data class AddonAuthVaultAccount(
    val token: String,
    val refreshToken: String? = null,
    val expiresAt: Long? = null,
    val accountName: String? = null,
    val avatarUrl: String? = null,
    val updatedAt: Long? = null,
)

@Serializable
data class AddonAuthVaultData(
    val accounts: Map<String, AddonAuthVaultAccount> = emptyMap(),
)

data class DecryptedVault(
    val ytmAccounts: YtmVaultData? = null,
    val spotify: SpotifyVaultData? = null,
    val addons: AddonsVaultData? = null,
    val addonAuth: AddonAuthVaultData? = null,
    val versions: Map<String, Int> = emptyMap(),
)

// ---- Sync DTOs ----

@Serializable
data class CloudSyncLikedEntry(
    val videoId: String,
    val song: SongRef? = null,
    val likedAt: Long? = null,
    val updatedAt: Long = 0L,
    val deletedAt: Long? = null,
    val seq: Long? = null,
)

@Serializable
data class CloudSyncHistoryEntry(
    val id: String,
    val videoId: String,
    val playedAt: Long,
    val listenedMs: Long = 0L,
    val record: PlayRecord? = null,
    val deletedAt: Long? = null,
    val seq: Long? = null,
)

@Serializable
data class CloudSyncPlaylistEntry(
    val id: String,
    val playlist: LocalPlaylist? = null,
    val updatedAt: Long = 0L,
    val deletedAt: Long? = null,
    val seq: Long? = null,
)

@Serializable
data class CloudSyncSmartPlaylistEntry(
    val id: String,
    val name: String? = null,
    val rules: SmartRules? = null,
    val createdAt: Long? = null,
    val updatedAt: Long = 0L,
    val deletedAt: Long? = null,
    val seq: Long? = null,
)

@Serializable
data class CloudSyncSettingEntry(
    val section: String,
    val payload: JsonObject,
    val updatedAt: Long = 0L,
    val seq: Long? = null,
)

@Serializable
data class CloudSyncSnapshot(
    val cursor: Long = 0L,
    val liked: List<CloudSyncLikedEntry> = emptyList(),
    val history: List<CloudSyncHistoryEntry> = emptyList(),
    val playlists: List<CloudSyncPlaylistEntry> = emptyList(),
    val smartPlaylists: List<CloudSyncSmartPlaylistEntry> = emptyList(),
    val settings: List<CloudSyncSettingEntry> = emptyList(),
)

@Serializable
data class CloudSyncPullResponse(
    val nextCursor: Long = 0L,
    val hasMore: Boolean = false,
    val liked: List<CloudSyncLikedEntry> = emptyList(),
    val history: List<CloudSyncHistoryEntry> = emptyList(),
    val playlists: List<CloudSyncPlaylistEntry> = emptyList(),
    val smartPlaylists: List<CloudSyncSmartPlaylistEntry> = emptyList(),
    val settings: List<CloudSyncSettingEntry> = emptyList(),
)

@Serializable
data class CloudSyncPushResponse(
    val latestSeq: Long = 0L,
)

// ---- Connect DTOs ----

@Serializable
data class CloudConnectTrack(
    val id: String,
    val title: String,
    val artist: String? = null,
    val thumb: String? = null,
    val length: Int? = null,
    val album: String? = null,
) {
    fun toSong(): Song {
        val durationText = length?.takeIf { it > 0 }?.let { sec ->
            val m = sec / 60
            val s = sec % 60
            "%d:%02d".format(m, s)
        }
        return Song(
            videoId = id,
            title = title,
            artist = artist.orEmpty(),
            thumbnailUrl = thumb,
            durationText = durationText,
            albumName = album,
        )
    }

    companion object {
        fun fromSong(song: Song): CloudConnectTrack {
            val sec = song.durationText?.split(":")?.mapNotNull { it.trim().toIntOrNull() }
                ?.takeIf { it.isNotEmpty() }
                ?.fold(0) { acc, n -> acc * 60 + n }
            return CloudConnectTrack(
                id = song.videoId,
                title = song.title,
                artist = song.artist.takeIf { it.isNotBlank() },
                thumb = song.thumbnailUrl?.takeIf { it.isNotBlank() },
                length = sec?.takeIf { it > 0 },
                album = song.albumName?.takeIf { it.isNotBlank() },
            )
        }
    }
}

@Serializable
data class CloudPlaybackState(
    val track: CloudConnectTrack? = null,
    val private: Boolean = false,
    val playing: Boolean = false,
    val wants: Boolean = false,
    val pos: Double = 0.0,
    val queue: List<CloudConnectTrack> = emptyList(),
    val volume: Int? = null,
    val muted: Boolean = false,
    val shuffle: Boolean = false,
    val repeat: String = "off",
    val quality: String? = null,
    val serverTime: Long = 0L,
)

@Serializable
data class CloudConnectDevice(
    val deviceId: String,
    val deviceName: String,
    val platform: String = "unknown",
    val capabilities: List<String> = emptyList(),
    val active: Boolean = false,
    val online: Boolean = true,
    val connectedAt: Long? = null,
    val state: CloudPlaybackState? = null,
    val wakeable: Boolean = false,
    val lanIp: String? = null,
    val pairedForWake: Boolean = false,
    val serverCanWake: Boolean = false,
)

@Serializable
data class CloudRegisteredTv(
    val deviceId: String,
    val deviceName: String,
    val lanIp: String,
    val appLink: String = "opentune://open",
    val pairedForWake: Boolean = false,
    val serverCanWake: Boolean = false,
    val lastProbedAt: Long = 0L,
    val updatedAt: Long = 0L,
)

@Serializable
data class CloudTvPairStartResponse(
    val deviceId: String,
    val deviceName: String,
    val lanIp: String,
    val expiresAt: Long,
)

@Serializable
data class CloudTvWakeConfig(
    val deviceId: String,
    val deviceName: String,
    val lanIp: String,
    val appLink: String = "opentune://open",
    val pairedForWake: Boolean = false,
    val serverCanWake: Boolean = false,
    val certPem: String? = null,
    val keyPem: String? = null,
)

@Serializable
data class CloudTvWakeResponse(
    val ok: Boolean = false,
    val wokeFromStandby: Boolean = false,
    val deviceId: String? = null,
)

@Serializable
data class CloudErrorBody(
    val error: CloudErrorDetail? = null,
)

@Serializable
data class CloudErrorDetail(
    val code: String? = null,
    val message: String? = null,
    val details: JsonElement? = null,
)

class CloudApiException(
    val status: Int,
    val code: String,
    override val message: String,
) : Exception(message)

/**
 * Local per-device setting controlling how NepTune Cloud proxies YouTube
 * resolution requests and media streams when signed in to a Cloud server.
 */
@Serializable
enum class CloudProxyMode(val id: String, val label: String) {
    OFF("off", "Off"),
    AUTO("auto", "Auto"),
    ON("on", "Always on");

    companion object {
        fun fromId(id: String?): CloudProxyMode = entries.firstOrNull { it.id == id } ?: AUTO
    }
}

@Serializable
data class CloudProxyFetchRequest(
    val url: String,
    val method: String = "GET",
    val profile: String = "none",
    val headers: Map<String, String> = emptyMap(),
    val body: String? = null,
    val responseType: String = "base64",
)

@Serializable
data class CloudProxyFetchResponse(
    val status: Int,
    val finalUrl: String = "",
    val headers: Map<String, String> = emptyMap(),
    val body: String = "",
    val encoding: String = "text",
)

@Serializable
data class CloudProxyTicketRequest(
    val url: String,
    val profile: String = "yt_stream",
    val headers: Map<String, String> = emptyMap(),
    val ttlSeconds: Int? = null,
)

@Serializable
data class CloudProxyTicketResponse(
    val ticket: String,
    val streamUrl: String = "",
    val expiresAt: Long,
)

@Serializable
data class CloudYoutubePlayerMetaResponse(
    val playerId: String = "",
    val signatureTimestamp: Int = 0,
)

@Serializable
data class CloudYoutubeDecipherItem(
    val url: String? = null,
    val signatureCipher: String? = null,
)

@Serializable
data class CloudYoutubeDecipherRequest(
    val items: List<CloudYoutubeDecipherItem>,
    val poToken: String? = null,
)

@Serializable
data class CloudYoutubeDecipherResponse(
    val playerId: String = "",
    val signatureTimestamp: Int = 0,
    val urls: List<String?> = emptyList(),
)


