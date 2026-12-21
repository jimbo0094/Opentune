# OpenTune Add-on Protocol v2

OpenTune Add-on Protocol v2 extends the existing BitChord-compatible HTTP audio add-on contract ([`audio-addons.md`](./audio-addons.md)) so that full music providers (SoundCloud, YouTube Music, Spotify, Lyrics providers, etc.) can run as standalone HTTP services without embedding provider-specific code or executing downloaded code on client devices.

---

## 1. Design Principles

1. **Pure HTTP / JSON wire protocol** — Clients (Android, Android TV, Web, iOS, Desktop) never download or execute extension code. Every add-on is an HTTP service reached over `https://` (or `http://127.0.0.1:<port>` for local loopback).
2. **100% backwards-compatible with v1 (BitChord)** — Existing lossless audio add-ons without `protocolVersion: 2` continue to work unchanged as `audio_source` (lossless upgrade) providers.
3. **Standalone & deployment-agnostic** — Add-ons run as independent services. Users can either paste an add-on's URL directly into any OpenTune client, or a `cloud-server` administrator can register add-on URLs for all users (`auto_enable`) or publish them in the server's add-on catalog.
4. **Stateless per-request auth** — Add-ons that support user login (`login: true`) accept per-user credentials via request headers (stored client-side in the Zero-Knowledge Vault), allowing a single server-hosted add-on instance to serve multiple users with separate personal accounts.

---

## 2. Manifest (`GET /manifest.json`)

Every add-on exposes a JSON manifest at `{baseUrl}/manifest.json`.

```json
{
  "protocolVersion": 2,
  "id": "soundcloud",
  "name": "SoundCloud",
  "version": "1.0.0",
  "description": "Stream public tracks, mixes, and radio from SoundCloud",
  "iconUrl": "https://example.com/soundcloud/icon.png",
  "capabilities": ["audio_source", "metadata", "related"],
  "upgradeable": false,
  "login": false,
  "loginRequired": false,
  "allowDownloads": true,
  "checkValidLossless": false,
  "resources": ["search", "stream"],
  "settings": [],
  "auth": {
    "type": "browser",
    "loginUrl": "https://soundcloud.com/signin",
    "label": "SoundCloud"
  }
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
| `iconUrl` | `string?` | `null` | Optional HTTPS icon URL for settings, search tabs, and Vault UI. |
| `capabilities` | `string[]` | `["audio_source"]` | Declared feature set (see §3). |
| `upgradeable` | `boolean` | `false` | When `true`, tracks from this add-on represent canonical catalog recordings that may be upgraded by lossless audio add-ons and may use the user's global Up Next / recommendation source. When `false`, tracks always play directly from this add-on without lossless upgrade attempts, and Up Next / Radio uses only this add-on's own `related` endpoint. |
| `login` | `boolean` | `false` | When `true`, the client displays this add-on in the Zero-Knowledge Vault / Account sign-in settings so the user can connect their account. |
| `loginRequired` | `boolean` | `false` | Only meaningful when `login: true`. When `true`, nothing from the add-on is shown or queried until the user has signed in. When `false`, public features work signed out and personal features unlock after sign-in. |
| `auth` | `object?` | `null` | Optional sign-in descriptor used when `login: true` (`type`: `"browser" \| "oauth" \| "token"`, `loginUrl`, `cookieDomains`, `label`). |
| `allowDownloads` | `boolean` | `true` | Whether direct audio downloads are permitted for this source. |
| `checkValidLossless` | `boolean` | `false` | Legacy v1 gate for wired/USB lossless output checks. |
| `resources` | `string[]` | `["search", "stream"]` | Kept for backwards compatibility with v1 clients. |
| `settings` | `Setting[]` | `[]` | Optional add-on settings (including `quality` options). |

---

## 3. Capabilities

An add-on announces what it can provide to OpenTune via `capabilities`:

| Capability | Phase | Description |
| :--- | :--- | :--- |
| `audio_source` | **Phase 1** | Resolves playable audio streams via `GET /stream/{id}`. Can act as a primary audio source (lossy or lossless) for its own tracks, and/or as a lossless upgrade source if `protocolVersion == 1` or explicitly configured. |
| `metadata` | **Phase 1** | Provides catalog search (`GET /search`) and entity detail pages (`GET /track/{id}`, `GET /artist/{id}`, `GET /album/{id}`). |
| `related` | **Phase 1** | Provides Radio / Up Next track continuations via `GET /related/{trackId}`. |
| `video` | Phase 2 | Provides music video playback via `GET /video/{id}` (e.g., for YouTube Music add-on). |
| `home` | Phase 2 | Exposes selectable Home shelves (`GET /home/shelves` and `GET /home/shelves/{shelfId}`) that users can pick and reorder freely across add-ons. |
| `playlists` | Phase 2 | Resolves public or user playlists via `GET /playlist/{id}` (and optionally user library playlists). |
| `lyrics` | Phase 2 | Provides plain or time-synced lyrics via `GET /lyrics`. |
| `search_suggestions` | Phase 2 | Provides autocomplete suggestions via `GET /search/suggestions?q=...`. |
| `library` | Phase 2 | Provides user library read/write (liked tracks, followed artists, saved playlists) when `login: true`. |

---

## 4. Cross-Source Item IDs

Add-ons return their own native opaque IDs (e.g., SoundCloud track ID `"293"`). Inside OpenTune clients (queue, history, liked songs, playlists, cloud sync), add-on items are namespaced to prevent collisions across providers:

```text
addon:<addonId>:<nativeId>
```

Examples:
- Track: `addon:soundcloud:123456789`
- Artist: `addon:soundcloud:user:987654`
- Album / Set: `addon:soundcloud:set:456789`

When calling the add-on's HTTP endpoints, the client strips the `addon:<addonId>:` prefix and URL-encodes `<nativeId>`.

---

## 5. Phase 1 Endpoints

All endpoints return `application/json` with UTF-8 encoding. Error responses should return an appropriate HTTP status code and `{ "error": "Human-readable message" }`.

### 5.1 Search — `GET /search`

Query parameters:
- `q` (required): search query string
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
      "album": "Optional Album or Set",
      "albumId": null,
      "duration": 214.5,
      "artworkURL": "https://i1.sndcdn.com/artworks-...-t500x500.jpg",
      "permalinkUrl": "https://soundcloud.com/artist/track",
      "explicit": false,
      "playable": true,
      "format": "opus"
    }
  ],
  "artists": [
    {
      "id": "987654",
      "name": "Artist Name",
      "artworkURL": "https://i1.sndcdn.com/avatars-...-t500x500.jpg",
      "followers": 42000,
      "trackCount": 38
    }
  ],
  "albums": [],
  "playlists": [],
  "nextCursor": "opaque-cursor-or-null"
}
```
> Note: `duration` is in **seconds** (number) to stay compatible with v1 (`AddonProtocol.search` multiplies by 1000 for milliseconds).

### 5.2 Track Detail — `GET /track/{id}`

Response:
```json
{
  "track": {
    "id": "123456789",
    "title": "Track Title",
    "artist": "Artist Name",
    "artistId": "987654",
    "duration": 214.5,
    "artworkURL": "https://...",
    "playable": true
  }
}
```

### 5.3 Artist Detail — `GET /artist/{id}`

Response:
```json
{
  "artist": {
    "id": "987654",
    "name": "Artist Name",
    "description": "Bio text",
    "artworkURL": "https://...",
    "followers": 42000,
    "trackCount": 38
  },
  "topTracks": [ /* Track[] */ ],
  "albums": [ /* Album[] */ ]
}
```

### 5.4 Stream Resolution — `GET /stream/{id}`

Query parameters:
- `quality` (optional): e.g. `HIGH`, `LOW`, `LOSSLESS`, `HI_RES_LOSSLESS` (or add-on setting option)

Response (compatible with v1 [`AddonProtocol.stream`](../core/src/main/java/com/opentune/data/addons/AddonModels.kt)):
```json
{
  "url": "https://cf-hls-opus-media.sndcdn.com/playlist/...",
  "codec": "opus",
  "transport": "hls",
  "mediaType": "application/x-mpegURL",
  "bitrate": 64,
  "encrypted": false,
  "expiresAt": "2026-12-21T11:30:00.000Z"
}
```
- `codec`: one of `flac`, `alac`, `wav`, `pcm`, `aac`, `mp3`, `opus`.
- `transport` / `mediaType`: `"hls"` / `"application/x-mpegURL"`, `"dash"` / `"application/dash+xml"`, or omitted for progressive direct audio files.
- `encrypted`: must be `false` (DRM/encrypted streams are rejected by clients).
- `headers` (optional): map of safe HTTP headers if required for media playback.

### 5.5 Related / Up Next (Radio) — `GET /related/{trackId}`

Query parameters:
- `limit` (optional, default `20`, max `50`)

Response:
```json
{
  "tracks": [ /* Track[] */ ]
}
```

---

## 6. Reserved Phase 2 Endpoints

### 6.1 Selectable Home Shelves (`home`)
- `GET /home/shelves` → `{ "shelves": [{ "id": "trending", "title": "Trending on SoundCloud", "personalized": false }] }`
- `GET /home/shelves/{shelfId}?limit=20&cursor=...` → `{ "shelf": { "id": "trending", "title": "..." }, "items": [...], "nextCursor": null }`

Users choose which shelves from which add-ons appear on their Home screen and in what order.

### 6.2 Playlists (`playlists`)
- `GET /playlist/{id}` → `{ "playlist": { "id": "...", "title": "...", "author": "...", "artworkURL": "...", "trackCount": 25 }, "tracks": [...] }`

### 6.3 Lyrics (`lyrics`)
- `GET /lyrics?title=...&artist=...&album=...&duration=...` → `{ "synced": "[00:12.34] ...", "plain": "..." }`

### 6.4 Per-User Authentication (`login: true`)
When `login: true`, clients store the user's add-on credentials encrypted in the Zero-Knowledge Vault and forward them only to that add-on over HTTPS using:
- `X-OpenTune-Addon-Auth: <opaque-credential-payload>`

---

## 7. Server-Managed Add-ons (`cloud-server`)

In `cloud-server`, an admin registers standalone add-on base URLs with a distribution mode:
- **`auto_enable`**: Automatically pushed to and enabled for all users connected to the server.
- **`catalog`**: Listed in the server's add-on catalog so users can opt in/out themselves.

In both modes, the add-on runs as an HTTP service (e.g. alongside `cloud-server` or on any HTTPS host); clients never download executable code. Users without a `cloud-server` can still add any Protocol v2 HTTPS add-on URL directly in client settings.
