# SoundCloud Add-on (OpenTune Protocol v2)

Standalone, zero-dependency HTTP add-on implementing [OpenTune Add-on Protocol v2](../../docs/addon-protocol-v2.md) for public SoundCloud tracks, metadata, and Radio / Up Next (Go+ tracks are skipped).

## Capabilities

- `audio_source` — Resolves progressive MP3 / HLS Opus streams (`GET /stream/:id`)
- `metadata` — Search tracks/artists/albums (`GET /search`), track detail (`GET /track/:id`), artist detail (`GET /artist/:id`)
- `related` — Radio / Up Next continuations (`GET /related/:id`)
- `upgradeable: false` — Plays directly from SoundCloud without lossless upgrade attempts and keeps Up Next within SoundCloud radio
- `login: false` — No user login required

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
| `SOUNDCLOUD_CLIENT_ID` | *(auto-discovered)* | Optional static SoundCloud public web `client_id` |

## Test

```bash
npm test
```
