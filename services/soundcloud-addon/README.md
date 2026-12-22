# SoundCloud Add-on (OpenTune Protocol v2)

Standalone, zero-dependency HTTP add-on implementing [OpenTune Add-on Protocol v2](../../docs/addon-protocol-v2.md) for SoundCloud tracks, metadata, personalized Home shelves, playlists, likes, play history, and Radio / Up Next (locked Go+ 30-second previews are filtered out automatically).

## Capabilities

- `audio_source` — Resolves progressive MP3 (default, downloadable) or HLS Opus/AAC streams (`GET /stream/:id`)
- `metadata` — Search tracks/artists/albums/playlists (`GET /search`), track detail (`GET /track/:id`), artist detail (`GET /artist/:id`)
- `related` — Radio / Up Next continuations (`GET /related/:id`)
- `home` — Public charts + personalized Home shelves (`More of what you like`, `Recently Played`, `Mixed for <user>`, `Made for you`)
- `playlist_read` / `library` — User playlists + virtual `Liked Songs` playlist (with custom cover at `/liked-cover.jpg`)
- `playlist_add` / `playlist_write` / `likes` — **Automatically unlocked** when optional Official SoundCloud OAuth 2.1 credentials (`SOUNDCLOUD_OAUTH_CLIENT_ID` + `SOUNDCLOUD_OAUTH_CLIENT_SECRET`) are configured; bypasses DataDome via `https://api.soundcloud.com`
- `history` — Reports played tracks (`POST /history/played`) so SoundCloud recommendations evolve organically
- `allowDownloads: true` — Supports offline downloads on Android (both progressive MP3 and unencrypted HLS `.m3u8`)
- `login: true`, `loginRequired: false` — Works signed out for public browsing/streaming; supports 6-month rolling web token auto-refresh (`POST /auth/refresh`) and optional Official OAuth 2.1 PKCE (`/auth/oauth/start` + `/auth/oauth/callback`)

## Run Locally

```bash
node server.mjs
# Listens on http://0.0.0.0:8790
# Verify: curl http://127.0.0.1:8790/manifest.json
```

## Run with Docker

```bash
docker build -t opentune-soundcloud-addon .
docker run -d -p 8790:8790 opentune-soundcloud-addon
```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `8790` | HTTP port |
| `CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` header |
| `SOUNDCLOUD_CLIENT_ID` | *(auto-discovered)* | Optional static SoundCloud public web `client_id` for `api-v2` |
| `SOUNDCLOUD_OAUTH_CLIENT_ID` | *(unset)* | Optional official SoundCloud OAuth 2.1 app Client ID (from `soundcloud.com/you/apps`). Together with `SOUNDCLOUD_OAUTH_CLIENT_SECRET`, unlocks `playlist_write`, `playlist_add`, `likes`, and one-click OAuth sign-in. |
| `SOUNDCLOUD_OAUTH_CLIENT_SECRET` | *(unset)* | Optional official SoundCloud OAuth 2.1 app Client Secret |
| `SOUNDCLOUD_OAUTH_REDIRECT_URI` | *(derived from Host)* | Redirect URI registered on your SoundCloud app (e.g. `https://soundcloud.example.com/auth/oauth/callback`) |

## Test

```bash
npm test
```
