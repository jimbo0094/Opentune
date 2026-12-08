# NepTune Cloud Server (`cloud-server/`)

Self-hosted Node.js + TypeScript backend connecting all OpenTune / NepTune clients (**Android**, **Android TV**, **iOS**, and the **Web player** at `music.example.com`) behind Caddy on `nepapi.example.com`.

## Features

1. **Accounts, Invites & Zero-Knowledge Vault (`AES-256-GCM`)**
   - `REGISTRATION_MODE=invite_only` by default: the very first registered account automatically becomes `admin`, and all subsequent accounts require admin-generated invite codes (`NEPTUNE-XXXX-XXXX`).
   - Short-lived JWT Access Tokens + rotating Refresh Tokens with reuse detection & per-device session management.
   - Passwordless **TV Device Code Login** (`/v1/auth/device-code/*`) with optional ECDH-wrapped `VaultKey` transfer.
   - Zero-Knowledge encrypted vault slots (`ytm_accounts`, `spotify`, `addons`, `integrations`, `connect_keys`) with optimistic version locking (`expectedVersion`). The server only stores opaque AES-256-GCM ciphertexts.

2. **Real-Time Cloud Sync (`/v1/sync/*`)**
   - Monotonic per-user cursor (`sync_seq`) delta sync + tombstones (`deletedAt`) for liked songs (`SongRef`), play history (`PlayRecord`, capped at 10,000), playlists (`LocalPlaylist`), smart playlists (`SmartPlaylist` + `SmartRules`), library extras, and section-based settings.
   - Pushes `sync.invalidate` events over WebSockets to all other devices on the account immediately after a write.

3. **CORS & Audio Stream Proxy (`/v1/proxy/*`)**
   - Authenticated (JWT or short-lived HMAC stream ticket `?st=`) proxy with **strict SSRF protection** (blocks loopback, RFC1918, link-local, cloud metadata, and private IPv6 on both DNS lookup and every redirect hop) and **no domain allowlist** — all public `https://` addons and music services work out of the box.
   - Built-in header profiles (`ytm`, `yt_botguard`, `yt_stream`, `spotify`, `apple`, `lyrics`, `addon`) so the web player works without a browser extension.
   - Zero-buffer streaming on `GET/HEAD /v1/proxy/stream` with full HTTP `Range` (`206 Partial Content`) support and instant upstream abort on seek/disconnect. Audio stream proxying is opt-in in client settings (off by default on mobile/TV).

4. **NepTune Connect (`/v1/connect/ws` + TV Guest PIN)**
   - Real-time WebSocket hub for account devices (`presence.list`, `playback.state`, `playback.command`, `playback.ack`, `playback.transfer`, `remote.input` for Android TV D-pad/search, `sync.invalidate`, `vault.updated`).
   - **6-digit TV Guest PIN** (`/v1/connect/guest-pin` & `/v1/connect/guest-join`): living-room guests can control playback, queue, volume, and TV navigation on the paired TV without an account and with zero access to the vault, sync, or other devices.

5. **Single-File SQLite Persistence**
   - `better-sqlite3` + Drizzle ORM in WAL mode stored in a single file (`/data/neptune.db`) with zero-downtime online backups.

---

## Quick Start (Docker Compose + Cloudflare Tunnel)

Run both the **API (`localhost:3000`)** and the **Web Player (`localhost:8080`)** with one command:

```bash
cd cloud-server
cp .env.example .env
# Generate a strong JWT_SECRET (48 random bytes = 96 hex chars)
openssl rand -hex 48
# Edit .env: set JWT_SECRET, PUBLIC_BASE_URL, WEB_APP_URL, and CORS_ORIGINS

docker compose up -d --build
```

### Cloudflare Tunnel Mapping

Point two public hostnames in your Cloudflare Tunnel directly at the two containers:

| Public Hostname | Local Service URL |
| :--- | :--- |
| `nepapi.example.com` | `http://localhost:3000` |
| `music.example.com` | `http://localhost:8080` |

When you open `https://music.example.com`, the web player automatically discovers `https://nepapi.example.com/health` and hides the server URL field on login.

*(If you prefer Caddy on a VPS instead of Cloudflare Tunnel, see [`deploy/Caddyfile.example`](./deploy/Caddyfile.example) and point `reverse_proxy` to `127.0.0.1:3000`.)*

Verify locally:

```bash
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:8080/healthz
```

### Optional: On-Demand Web Sign-In for YouTube Music & Spotify (`remote-login`)

If family members use the web player on iPhone Safari without native mobile apps, you can enable the optional ephemeral Chromium sidecar (`auth-browser`). It stays idle with **zero Chromium processes running** until someone clicks **Sign in with YouTube Music** or **Sign in with Spotify** in the web app, captures the `HttpOnly` session cookies automatically, wipes the temporary profile immediately, and encrypts the credentials client-side into the user's Zero-Knowledge Vault.

Add these 3 lines to `cloud-server/.env`:

```env
COMPOSE_PROFILES=remote-login
REMOTE_LOGIN_URL=http://auth-browser:3001
REMOTE_LOGIN_SECRET=<generate with: openssl rand -hex 32>
```

Then restart with `docker compose up -d --build`. Leave them unset to keep remote login disabled (the web player hides the buttons automatically).

### Online SQLite Backup (No Downtime)

```bash
# Locally
npm run backup

# Inside running Docker container
docker compose exec neptune-cloud node -e "import('better-sqlite3').then(({default:D})=>{const db=new D('/data/neptune.db',{readonly:true});db.backup('/data/backup-' + Date.now() + '.db').then(()=>db.close())})"
```

---

## Development & Tests

```bash
npm install
npm run typecheck
npm test
npm run dev
```

## API Overview

| Module | Endpoints |
| :--- | :--- |
| Health | `GET /health` |
| Auth | `GET /v1/auth/status`, `POST /v1/auth/register`, `POST /v1/auth/login`, `POST /v1/auth/refresh`, `POST /v1/auth/logout`, `GET /v1/auth/me`, `POST /v1/auth/password`, `GET/DELETE /v1/auth/sessions` |
| Invites (Admin) | `POST /v1/auth/invites`, `GET /v1/auth/invites`, `DELETE /v1/auth/invites/:code` |
| TV Device Login | `POST /v1/auth/device-code`, `GET /v1/auth/device-code/:code`, `POST /v1/auth/device-code/approve`, `POST /v1/auth/device-code/poll` |
| Zero-Knowledge Vault | `GET /v1/vault/kdf`, `GET /v1/vault`, `GET/PUT/DELETE /v1/vault/:slot`, `POST /v1/vault/rotate` |
| Cloud Sync | `GET /v1/sync/snapshot`, `GET /v1/sync/pull?since=&limit=`, `POST /v1/sync/push` |
| CORS & Stream Proxy | `POST /v1/proxy/ticket`, `POST /v1/proxy/fetch`, `GET/HEAD /v1/proxy/stream` |
| Remote Login (Opt-in) | `GET /v1/remote-login/status`, `POST /v1/remote-login/sessions`, `DELETE /v1/remote-login/sessions/:id`, `WSS /v1/remote-login/ws/:id` |
| NepTune Connect | `WSS /v1/connect/ws`, `POST /v1/connect/guest-pin`, `GET /v1/connect/guests`, `DELETE /v1/connect/guests/:id`, `POST /v1/connect/guest-join` |
