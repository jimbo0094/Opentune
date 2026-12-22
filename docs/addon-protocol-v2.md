# OpenTune Add-on Protocol v2

OpenTune Add-on Protocol v2 extends the BitChord-compatible HTTP audio add-on contract ([`audio-addons.md`](./audio-addons.md)) so full music providers (SoundCloud, YouTube Music, Spotify, Lyrics providers, etc.) can run as standalone HTTP services without embedding provider-specific code or executing downloaded code on client devices.

Reference implementation: [`services/soundcloud-addon/`](../services/soundcloud-addon/).

---

## 1. Design Principles

1. **Pure HTTP / JSON wire protocol** — Clients (Android Mobile, Android TV, Web) never download or execute extension code. Every add-on is an HTTP service reached over `https://` (or `http://127.0.0.1:<port>` for local loopback).
2. **100% backwards-compatible with v1 (BitChord)** — Existing lossless audio add-ons without `protocolVersion: 2` continue to work unchanged as `audio_source` (lossless upgrade) providers.
3. **Standalone & deployment-agnostic** — Add-ons run as independent HTTP services. Users can paste an add-on's URL directly into any OpenTune client, or a `cloud-server` administrator can register add-on URLs for all users (`auto_enable`) or publish them in the server's add-on catalog (`catalog`).
4. **Stateless per-request auth** — Add-ons that support user login (`login: true`) accept per-user credentials via the `X-OpenTune-Addon-Auth` request header (stored encrypted client-side in the Zero-Knowledge Vault), allowing one server-hosted add-on instance to serve many users with separate accounts.

---

## 2. Manifest (`GET /manifest.json`)

Every add-on exposes a JSON manifest at `{baseUrl}/manifest.json`.

```json
{
  "protocolVersion": 2,
  "id": "soundcloud",
  "name": "SoundCloud",
  "version": "1.2.0",
  "description": "Stream tracks, personalized mixes, playlists, and radio from SoundCloud",
  "iconUrl": "icon.svg",
  "capabilities": [
    "audio_source",
    "metadata",
    "related",
    "home",
    "playlists",
    "playlist_read",
    "playlist_add",
    "playlist_write",
    "library",
    "likes",
    "history"
  ],
  "upgradeable": false,
  "login": true,
  "loginRequired": false,
  "auth": {
    "type": "token",
    "loginUrl": "https://soundcloud.com/signin",
    "oauthStartUrl": "auth/oauth/start",
    "cookieDomains": ["soundcloud.com", ".soundcloud.com", "m.soundcloud.com"],
    "cookieName": "oauth_token",
    "refreshCookieName": "oauth_refresh_token",
    "refreshable": true,
    "label": "SoundCloud",
    "instructions": "Step-by-step instructions shown when the user clicks 'How to get token'."
  },
  "allowDownloads": true,
  "checkValidLossless": false,
  "resources": ["search", "stream"],
  "settings": [
    {
      "key": "quality",
      "label": "Stream transport",
      "default": "HIGH",
      "options": [
        { "label": "Progressive MP3 (recommended)", "value": "HIGH" },
        { "label": "HLS Opus / AAC", "value": "HLS" }
      ]
    }
  ]
}
```

### Manifest Fields

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `protocolVersion` | `number` | `1` | Set to `2` for Protocol v2 add-ons. Missing or `1` is treated as a legacy v1 lossless audio add-on. |
| `id` | `string` | *(required)* | Stable lowercase slug (`[a-z0-9._-]+`, max 64 chars), e.g. `soundcloud`, `ytm`, `spotify`. |
| `name` | `string` | `id` | Human-readable display name. |
| `version` | `string` | `""` | Semver version string. |
| `description` | `string` | `""` | Short user-facing description. |
| `iconUrl` | `string?` | `null` | Optional absolute HTTPS URL or relative path (e.g. `"icon.svg"`, resolved against the add-on's base URL). Rendered in color in settings/library/sidebar, and tinted/monochrome on Home shelf headers. |
| `capabilities` | `string[]` | `["audio_source"]` | Declared feature set (see §3). |
| `upgradeable` | `boolean` | `false` | When `true`, tracks may be upgraded by lossless audio add-ons and placed in the lossless priority list. When `false`, tracks play strictly from this add-on without lossless upgrade attempts, Up Next / Radio uses only this add-on's `related` endpoint, and the add-on is grouped under non-upgradeable add-ons in settings. |
| `login` | `boolean` | `false` | When `true`, clients show this add-on in the Zero-Knowledge Vault / Account settings so users can connect their account. |
| `loginRequired` | `boolean` | `false` | Only meaningful when `login: true`. When `true`, nothing from the add-on is shown or queried until the user signs in. When `false`, public features work signed out and personalized features unlock after sign-in. |
| `auth` | `object?` | `null` | Sign-in descriptor used when `login: true` (see §6.1). |
| `allowDownloads` | `boolean` | `true` | Whether offline downloads are permitted for tracks from this add-on (Android supports both progressive audio files and unencrypted HLS `.m3u8` playlists). |
| `checkValidLossless` | `boolean` | `false` | Legacy v1 gate for wired/USB lossless output checks. |
| `resources` | `string[]` | `["search", "stream"]` | Kept for backwards compatibility with v1 clients. |
| `settings` | `Setting[]` | `[]` | Optional add-on settings (including `quality` options). |

---

## 3. Capabilities

An add-on announces what it supports via `capabilities`:

| Capability | Description |
| :--- | :--- |
| `audio_source` | Resolves playable audio streams via `GET /stream/{id}`. |
| `metadata` | Provides catalog search (`GET /search`) and entity detail pages (`GET /track/{id}`, `GET /artist/{id}`). |
| `related` | Provides Radio / Up Next continuations via `GET /related/{trackId}`. |
| `home` | Exposes selectable Home shelves (`GET /home/shelves` and `GET /home/shelves/{shelfId}`). All shelves are enabled by default and can be toggled/reordered by users. |
| `playlist_read` | Exposes user playlists (`GET /library/playlists`) and playlist details (`GET /playlist/{id}`) in Web sidebar, Web Mobile Library Hub, and Android Library. (Legacy alias: `playlists`.) |
| `playlist_add` | Extends `playlist_read`: allows adding and removing tracks in existing playlists (`POST /playlist/{id}/tracks`, `DELETE /playlist/{id}/tracks/{trackId}`). |
| `playlist_write` | Extends `playlist_add`: allows creating and deleting playlists (`POST /playlists`, `DELETE /playlist/{id}`). |
| `library` | Exposes user library endpoints (`GET /library/playlists`, `GET /library/likes`) when signed in. |
| `likes` | Supports syncing track likes/unlikes back to the upstream provider (`POST /library/likes/{trackId}`, `DELETE /library/likes/{trackId}`). If omitted, OpenTune still saves likes locally / in NepTune Cloud without sending doomed upstream requests. |
| `history` | Supports reporting played tracks back to the upstream provider (`POST /history/played`) so recommendations update organically. |
| `video` | *(Reserved)* Music video playback via `GET /video/{id}` (e.g. YouTube Music add-on). |
| `lyrics` | *(Reserved)* Plain or time-synced lyrics via `GET /lyrics`. |
| `search_suggestions` | *(Reserved)* Autocomplete suggestions via `GET /search/suggestions?q=...`. |

---

## 4. Cross-Source Item IDs & CORS / Caching

### 4.1 Item IDs
Add-ons return their own native opaque IDs (e.g. `"123456789"`). Inside OpenTune clients (queue, history, downloads, liked songs, playlists, cloud sync), add-on items are namespaced as:

```text
addon:<addonId>:<nativeId>
```

Examples:
- Track: `addon:soundcloud:123456789`
- Playlist: `addon:soundcloud:2349509913` (or virtual `addon:soundcloud:likes`)
- Artist: `addon:soundcloud:987654`

When calling the add-on's HTTP endpoints, clients strip `addon:<addonId>:` and URL-encode `<nativeId>`.

### 4.2 CORS & Auth Caching Rules (Important for Web Clients)
Every add-on accessed from OpenTune Web MUST return CORS headers on all responses (including `OPTIONS` preflight `204`):
- `Access-Control-Allow-Origin: *` (or the Web app's origin)
- `Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS`
- `Access-Control-Allow-Headers: Content-Type, Authorization, X-OpenTune-Addon-Auth`
- `Vary: X-OpenTune-Addon-Auth`

Any endpoint whose response changes when `X-OpenTune-Addon-Auth` is present (such as `/home/shelves`, `/auth/me`, `/library/*`, `/playlist/likes`) MUST return `Cache-Control: private, no-store` (or `no-store`) so browsers never serve a cached signed-out response after the user unlocks their Vault.

---

## 5. Core Endpoints

All JSON endpoints return `Content-Type: application/json; charset=utf-8`. Errors return an HTTP `4xx`/`5xx` status and `{ "error": "Human-readable message" }`.

### 5.1 Health & Icon
- `GET /health` → `{ "ok": true, "service": "...", "protocolVersion": 2 }`
- `GET /manifest.json` → Manifest (§2)
- `GET /icon.svg` (optional, if `iconUrl: "icon.svg"`) → `image/svg+xml`

### 5.2 Search — `GET /search` (`metadata`)
Query parameters:
- `q` (required): search query
- `type` (optional, default `tracks`): `tracks` | `artists` | `albums` | `playlists` | `all`
- `limit` (optional, default `20`, max `50`)
- `cursor` (optional): opaque pagination cursor returned as `nextCursor`

Response:
```json
{
  "tracks": [
    {
      "id": "123456789",
      "title": "Track Title",
      "artist": "Artist Name",
      "artistId": "987654",
      "album": "Optional Album",
      "albumId": null,
      "duration": 214.5,
      "artworkURL": "https://example.com/art-500x500.jpg",
      "permalinkUrl": "https://provider.example/artist/track",
      "explicit": false,
      "playable": true,
      "format": "mp3"
    }
  ],
  "artists": [
    {
      "id": "987654",
      "name": "Artist Name",
      "artworkURL": "https://...",
      "followers": 42000,
      "trackCount": 38
    }
  ],
  "albums": [],
  "playlists": [],
  "nextCursor": "20"
}
```
> `duration` is in **seconds** (number) for v1 compatibility.

### 5.3 Track, Artist & Album Detail (`metadata`)
- `GET /track/{id}` → `{ "track": { ...Track } }`
- `GET /artist/{id}?limit=20` → `{ "artist": { ...Artist, "description": "..." }, "spotlight": { "tracks": [...], "playlists": [...] }, "topTracks": [...], "albums": [...], "playlists": [...] }`
  - `spotlight` is optional; when non-empty, OpenTune renders a **Spotlight** shelf at the top of the artist page on Web, Mobile, and TV.
- `GET /album/{id}` → `{ "album": { "id", "title", "artist", "artistId", "description", "year", "artworkURL", "trackCount" }, "tracks": [ /* Track[] */ ] }`

### 5.3b Music Video Resolution — `GET /video/{id}` (`video`)
Query parameters:
- `maxHeight` (optional, default `1080`): maximum vertical resolution (e.g. `720`, `1080`).

Response (`200 OK`, or `404 Not Found` if no widescreen music video exists for the track):
```json
{
  "videoId": "dQw4w9WgXcQ",
  "url": null,
  "videoUrl": "https://addon.example.com/media/<signed-video-token>",
  "videoMimeType": "video/mp4",
  "audioUrl": "https://addon.example.com/media/<signed-audio-token>",
  "audioMimeType": "audio/mp4",
  "width": 1920,
  "height": 1080,
  "expiresAt": "2026-12-23T00:00:00.000Z"
}
```
> Only devices/clients that support music video playback (currently **Android TV**) query `GET /video/{id}` and display the video toggle button when the track's add-on declares `"video"` in `capabilities`. Mobile and Web play audio only.

### 5.4 Stream Resolution — `GET /stream/{id}` (`audio_source`)
Query parameters:
- `quality` (optional): matches manifest `settings` quality option (e.g. `HIGH`, `HLS`, `LOSSLESS`, `HI_RES_LOSSLESS`)

Response:
```json
{
  "url": "https://cdn.example.com/audio/123456789.mp3",
  "codec": "mp3",
  "bitrate": 128,
  "encrypted": false,
  "expiresAt": "2026-12-22T14:00:00.000Z"
}
```
For HLS/DASH streams, include:
- `"transport": "hls"`, `"mediaType": "application/x-mpegURL"` (or `"dash"` / `"application/dash+xml"`).
- `codec`: one of `flac`, `alac`, `wav`, `pcm`, `aac`, `mp3`, `opus`.
- `encrypted`: must be `false` (DRM streams are rejected).
- **Offline downloads (`allowDownloads: true`):** Android supports downloading both progressive audio files (`mp3`, `m4a`/`aac`, `flac`, `ogg`/`opus`, `wav`) and unencrypted HLS (`.m3u8`) segment playlists.

### 5.5 Related / Radio — `GET /related/{trackId}` (`related`)
Query parameters: `limit` (default `20`, max `50`).
Response: `{ "tracks": [ /* Track[] */ ] }`.

### 5.6 Selectable Home Shelves (`home`)
- `GET /home/shelves` (respects `X-OpenTune-Addon-Auth` when present):
  ```json
  {
    "shelves": [
      { "id": "more_of_what_you_like", "title": "More of what you like", "personalized": true },
      { "id": "trending", "title": "Trending", "personalized": false }
    ]
  }
  ```
- `GET /home/shelves/{shelfId}?limit=20`:
  ```json
  {
    "shelf": { "id": "trending", "title": "Trending", "personalized": false },
    "tracks": [ /* Track[] */ ],
    "playlists": [ /* Playlist[] */ ]
  }
  ```

### 5.7 Playlists & Library (`playlist_read`, `playlist_add`, `playlist_write`, `library`, `likes`)
- **List user playlists (`playlist_read` / `library`):**
  `GET /library/playlists?limit=30` → `{ "playlists": [ { "id", "title", "author", "authorId", "description", "artworkURL", "trackCount", "permalinkUrl", "isSystem" } ] }`
  > Tip: Add-ons can include a virtual `"id": "likes"`, `"title": "Liked Songs"`, `"isSystem": true` playlist at index 0 to expose liked tracks alongside playlists on all platforms.
- **Fetch playlist tracks (`playlist_read`):**
  `GET /playlist/{id}` → `{ "playlist": { ...Playlist }, "tracks": [ /* Track[] */ ] }`
- **Create playlist (`playlist_write`):**
  `POST /playlists` with `{ "title": "My Mix", "description": "", "trackIds": ["123"] }` → `201 Created` `{ "playlist": { ...Playlist } }`
- **Add tracks (`playlist_add` / `playlist_write`):**
  `POST /playlist/{id}/tracks` with `{ "trackId": "123" }` (or `{ "trackIds": ["123", "456"] }`) → `200 OK` `{ "ok": true, "trackCount": 2 }`
- **Remove track (`playlist_add` / `playlist_write`):**
  `DELETE /playlist/{id}/tracks/{trackId}` → `200 OK` `{ "ok": true, "trackCount": 1 }`
- **Delete playlist (`playlist_write`):**
  `DELETE /playlist/{id}` → `200 OK` `{ "ok": true, "deleted": true }`
- **Liked tracks (`library` / `likes`):**
  - `GET /library/likes?limit=50` → `{ "tracks": [ /* Track[] */ ] }`
  - `POST /library/likes/{trackId}` → `200 OK` `{ "ok": true, "liked": true }`
  - `DELETE /library/likes/{trackId}` → `200 OK` `{ "ok": true, "liked": false }`

### 5.8 Play History (`history`)
- `POST /history/played` with `{ "trackId": "123456789", "playedSeconds": 180 }` → `200 OK` `{ "ok": true }`
  Called once per track play after sufficient playback so the upstream service can update listening history and recommendations.

---

## 6. Per-User Authentication (`login: true`)

When `login: true`, clients store the user's add-on credentials encrypted inside the Zero-Knowledge Vault (`addon_auth.accounts[addonId]`) and send the opaque `token` string only to that add-on via:

```http
X-OpenTune-Addon-Auth: <opaque-token-or-json-bundle>
```

### 6.1 Manifest `auth` Descriptor

| Field | Type | Description |
| :--- | :--- | :--- |
| `type` | `"browser" \| "oauth" \| "token"` | Primary Web sign-in mode (`"browser"` uses remote login browser if enabled; `"token"` shows manual token input + instructions; `"oauth"` uses `oauthStartUrl`). |
| `oauthStartUrl` | `string?` | Relative or absolute URL to start an OAuth 2.1 PKCE flow (e.g. `"auth/oauth/start"`). Shows a one-click **Connect** button on Web (including iPhone Safari) and Android. |
| `loginUrl` | `string?` | Provider sign-in URL used by Android native WebView login (and Web remote-login browser when `type: "browser"`). |
| `cookieDomains` | `string[]?` | Domains to inspect for session cookies after WebView sign-in (e.g. `["example.com", ".example.com"]`). |
| `cookieName` | `string?` | Session cookie name captured after sign-in (e.g. `"oauth_token"`). |
| `refreshCookieName` | `string?` | Optional refresh cookie name captured alongside `cookieName` (Android `CookieManager` can read `HttpOnly` cookies). |
| `refreshable` | `boolean?` | When `true`, clients proactively call `POST /auth/refresh` ~10 minutes before `expiresAt` and persist the rotated `token` / `refreshToken` back to the Vault. |
| `label` | `string?` | Display label for sign-in dialogs. |
| `instructions` | `string?` | Multi-line guide shown when the user clicks **How to get token**. |

### 6.2 Session Verification — `GET /auth/me`
Called with `X-OpenTune-Addon-Auth` to validate a token and fetch profile metadata:
```json
{
  "authenticated": true,
  "userId": "12345",
  "accountName": "Username",
  "avatarUrl": "https://...",
  "upgradeable": false,
  "expiresAt": 1798000000000
}
```
When unauthenticated or invalid, return `200 OK` `{ "authenticated": false }` with `Cache-Control: no-store`.

### 6.3 Token Refresh — `POST /auth/refresh` (`auth.refreshable: true`)
Request body: `{ "refreshToken": "...", "token": "..." }` (also receives `X-OpenTune-Addon-Auth`).
Response (`200 OK`, `Cache-Control: private, no-store`):
```json
{
  "token": "<new-access-token-or-bundle>",
  "refreshToken": "<rotated-or-same-refresh-token>",
  "expiresAt": 1798086400000
}
```

### 6.4 OAuth 2.1 Callback Contract (`auth.oauthStartUrl`)
1. Client opens `{oauthStartUrl}?origin=<callerOrigin>&returnUrl=<callerUrl>` (popup on Desktop Web with same-tab fallback on iOS Safari; WebView dialog on Android).
2. Add-on redirects to the provider's OAuth 2.1 authorization page (with PKCE `S256` and one-time `state`), then exchanges the authorization code on its own `/auth/oauth/callback`.
3. Callback returns an HTML page that delivers the JSON payload:
   ```json
   {
     "type": "opentune-addon-oauth",
     "addonId": "soundcloud",
     "apiToken": "<access_token>",
     "apiRefreshToken": "<refresh_token>",
     "expiresAt": 1798000000000,
     "accountName": "Username",
     "avatarUrl": "https://..."
   }
   ```
   via all three channels:
   - `window.__OPENTUNE_OAUTH_RESULT__ = payload` (captured by Android WebView)
   - `window.opener.postMessage(payload, targetOrigin)` + `window.close()` (Desktop Web popup)
   - `window.location.replace(returnUrl + '#opentune_oauth=' + encodeURIComponent(JSON.stringify(payload)))` (same-tab fallback for iPhone Safari; hash fragment is never sent to any server)

---

## 7. Server-Managed Add-ons (`cloud-server`)

In `cloud-server`, an admin registers standalone add-on base URLs with a distribution mode:
- **`auto_enable`**: Automatically pushed to and enabled for all users connected to the server.
- **`catalog`**: Listed in the server's add-on catalog so users can opt in/out themselves.

In both modes, the add-on runs as an independent HTTP service (e.g. alongside `cloud-server` in Docker Compose or on any HTTPS host); clients never download executable code. Users without a `cloud-server` can still add any Protocol v2 HTTPS add-on URL directly in client settings.
