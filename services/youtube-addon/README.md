# OpenTune YouTube Music Add-on (Protocol v2)

Standalone HTTP add-on implementing **OpenTune Add-on Protocol v2** (`docs/addon-protocol-v2.md`) for YouTube Music — including audio streaming, widescreen music video playback (`video` capability for Android TV), personalized Home shelves, search & suggestions, artist/album/playlist pages, playlist mutations, likes, and playback history.

## Capabilities
- `audio_source`, `video`, `metadata`, `related`, `home`, `playlist_read`, `playlist_add`, `playlist_write`, `library`, `likes`, `history`, `search_suggestions`
- `upgradeable: true` — YouTube Music tracks can be upgraded by Lossless audio add-ons (e.g. FLAC / Hi-Res).
- `allowDownloads: true` — Android clients can download tracks offline.

## Environment Variables
| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | Bind host |
| `PORT` | `8791` | HTTP listen port |
| `CORS_ORIGIN` | `*` | Allowed CORS origin |
| `YT_STREAM_PROXY` | `always` | `always` proxies IP-bound `googlevideo.com` URLs through `/media/:token` with Range support; `direct` returns raw `googlevideo.com` URLs (only works when client shares server IP). |
| `YT_MEDIA_PROXY_SECRET` | *(random per boot)* | HMAC-SHA256 secret used to sign `/media/:token` URLs. |

## Running Locally
```bash
npm install
npm start
```

## Running Tests
```bash
npm test
```
