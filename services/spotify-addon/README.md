# OpenTune Spotify Add-on (Protocol v2)

Standalone OpenTune Add-on Protocol v2 server for **Spotify** — providing:

- **Playlists & Liked Songs** (`playlists`, `playlist_read`, `library`)
- **Personalized "Made for you" Home shelves** (`home` — Daily Mixes, Discover Weekly, Release Radar, On Repeat, Daylist, etc.)
- **Song Radio Recommendations** (`related` — works for Spotify tracks AND cross-add-on tracks via `title`/`artist` lookup)

Spotify does not stream audio directly (`audio_source` is omitted, `upgradeable: true`), so tracks from Spotify playlists, mixes, and recommendations play seamlessly through your configured audio source add-ons (Lossless, YouTube Music, SoundCloud).

## Run locally

```bash
node server.mjs
```

Default port: `8792` (override with `PORT`).

## Endpoints

- `GET /manifest.json`
- `GET /icon.svg`
- `GET /health`
- `GET /auth/me`
- `GET /library/playlists`
- `GET /playlist/:id` (`liked` or Spotify playlist ID)
- `GET /home/shelves`
- `GET /home/shelves/made_for_you`
- `GET /related/:id?title=...&artist=...&duration=...&limit=20`
