// OpenTune Add-on Protocol v2 HTTP handler for SoundCloud.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parseAddonAuthHeader, SoundCloudClient } from './soundcloud.mjs';

let LIKED_COVER_JPEG = null;
try {
  LIKED_COVER_JPEG = fs.readFileSync(new URL('./liked-cover.jpg', import.meta.url));
} catch {
  LIKED_COVER_JPEG = null;
}

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#FF5500"><path d="M11.56 8.87V17h8.76c1.46 0 2.68-1.17 2.68-2.64 0-1.41-1.11-2.56-2.51-2.63-.21-2.4-2.22-4.29-4.68-4.29-1.08 0-2.08.37-2.88.99-.42-.31-.94-.49-1.37-.49v.93zM9.67 9.95v7.05h1.07V9.46a4.8 4.8 0 0 0-1.07.49zm-1.85 1.38V17h1.07v-6.38a4.7 4.7 0 0 0-1.07.71zm-1.86 1.24V17h1.07v-4.96c-.39.14-.75.32-1.07.53zm-1.86.99V17h1.07v-3.77c-.38.08-.74.19-1.07.33zM2.24 14.5V17h1.07v-2.97a2.4 2.4 0 0 0-1.07.47zM1 15.65c0 .75.46 1.35 1.07 1.35v-2.7C1.46 14.3 1 14.9 1 15.65z"/></svg>`;

function buildManifest(hasOfficialOAuth) {
  const capabilities = [
    'audio_source',
    'metadata',
    'related',
    'home',
    'playlists',
    'playlist_read',
    ...(hasOfficialOAuth ? ['playlist_add', 'playlist_write', 'likes'] : []),
    'library',
    'history',
  ];
  return {
    protocolVersion: 2,
    id: 'soundcloud',
    name: 'SoundCloud',
    version: '1.2.0',
    description: 'Stream tracks, personalized mixes, playlists, and radio from SoundCloud',
    iconUrl: 'icon.svg',
    capabilities,
    upgradeable: false,
    login: true,
    loginRequired: false,
    auth: {
      type: 'token',
      loginUrl: 'https://soundcloud.com/signin',
      ...(hasOfficialOAuth ? { oauthStartUrl: 'auth/oauth/start' } : {}),
      cookieDomains: ['soundcloud.com', '.soundcloud.com', 'm.soundcloud.com'],
      cookieName: 'oauth_token',
      refreshCookieName: 'oauth_refresh_token',
      refreshable: true,
      label: 'SoundCloud',
      instructions:
        '1. Sign in to soundcloud.com in a desktop browser (Chrome, Edge, Firefox, or Safari).\n' +
        '2. Open Developer Tools (F12 or Cmd+Option+I) → Application (or Storage in Firefox) → Cookies → https://soundcloud.com.\n' +
        '3. Copy the Value of "oauth_token" AND (recommended for 6-month auto-refresh) the Value of "oauth_refresh_token", then paste them below.\n\n' +
        'Your tokens are encrypted locally in your Zero-Knowledge Vault and synced automatically to your phone, TV, and browser.',
    },
    allowDownloads: true,
    checkValidLossless: false,
    resources: ['search', 'stream'],
    settings: [
      {
        key: 'quality',
        label: 'Stream transport',
        default: 'HIGH',
        options: [
          { label: 'Progressive MP3 (recommended)', value: 'HIGH' },
          { label: 'HLS Opus / AAC', value: 'HLS' },
        ],
      },
    ],
  };
}

function isAllowedReturnUrl(raw) {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
    return false;
  } catch {
    return false;
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function oauthCallbackHtml({ payload, targetOrigin, returnUrl, errorMessage = null }) {
  const safeJson = JSON.stringify(payload || null).replace(/</g, '\\u003c');
  const safeOrigin = JSON.stringify(targetOrigin || '*').replace(/</g, '\\u003c');
  const safeReturnUrl = JSON.stringify(returnUrl || null).replace(/</g, '\\u003c');
  const title = errorMessage ? 'SoundCloud Connection Failed' : 'SoundCloud Connected';
  const heading = errorMessage ? 'Could not connect SoundCloud' : 'SoundCloud connected';
  const subtitle = errorMessage
    ? escapeHtml(errorMessage)
    : 'Returning to OpenTune… You can close this window if it does not close automatically.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111; color: #f5f5f7; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; text-align: center; }
  .card { max-width: 420px; background: #1c1c1e; border: 1px solid #2c2c2e; border-radius: 16px; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; font-size: 14px; color: #a1a1a6; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <h1>${heading}</h1>
    <p>${subtitle}</p>
  </div>
  <script>
    (function () {
      var payload = ${safeJson};
      var targetOrigin = ${safeOrigin};
      var returnUrl = ${safeReturnUrl};
      window.__OPENTUNE_OAUTH_RESULT__ = payload;
      if (payload && window.opener && !window.opener.closed) {
        try {
          window.opener.postMessage(payload, targetOrigin || '*');
          window.close();
          return;
        } catch (e) {}
      }
      if (payload && returnUrl) {
        try {
          var base = returnUrl.split('#')[0];
          window.location.replace(base + '#opentune_oauth=' + encodeURIComponent(JSON.stringify(payload)));
        } catch (e) {}
      }
    })();
  </script>
</body>
</html>`;
}

class TtlCache {
  constructor(maxEntries = 500) {
    this.maxEntries = maxEntries;
    this.store = new Map();
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key, value, ttlMs) {
    if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  deletePrefix(prefix) {
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) this.store.delete(key);
    }
  }
}

function authCacheScope(authToken) {
  if (!authToken) return 'pub';
  return crypto.createHash('sha256').update(authToken).digest('hex').slice(0, 12);
}

export function createAddonHandler({
  client = new SoundCloudClient(),
  corsOrigin = '*',
  metadataCacheTtlMs = 5 * 60 * 1000,
  streamCacheTtlMs = 2 * 60 * 1000,
} = {}) {
  const cache = new TtlCache();
  const recentlyDeletedPlaylists = new TtlCache(200);
  const oauthStates = new Map();

  const pruneOAuthStates = () => {
    const now = Date.now();
    for (const [k, v] of oauthStates.entries()) {
      if (now > v.expiresAt) oauthStates.delete(k);
    }
    while (oauthStates.size > 200) {
      const oldest = oauthStates.keys().next().value;
      if (oldest !== undefined) oauthStates.delete(oldest);
      else break;
    }
  };

  const json = (status, body, extraHeaders = {}) => ({
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenTune-Addon-Auth',
      Vary: 'X-OpenTune-Addon-Auth',
      'Cache-Control': status === 200 ? 'public, max-age=60' : 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });

  const html = (status, body) => ({
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
    body,
  });

  const cached = async (key, ttlMs, loader) => {
    if (ttlMs > 0) {
      const hit = cache.get(key);
      if (hit !== null) return hit;
    }
    const value = await loader();
    if (ttlMs > 0) cache.set(key, value, ttlMs);
    return value;
  };

  return async function handleRequest(method, rawUrl, headers = {}, rawBody = '') {
    if (method === 'OPTIONS') {
      return {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenTune-Addon-Auth',
        },
        body: '',
      };
    }

    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST' && method !== 'DELETE') {
      return json(405, { error: 'Method not allowed' });
    }

    const rawAuth =
      headers['x-opentune-addon-auth'] ??
      headers['X-OpenTune-Addon-Auth'] ??
      null;
    const authToken = parseAddonAuthHeader(Array.isArray(rawAuth) ? rawAuth[0] : rawAuth);
    const scope = authCacheScope(authToken);
    const privateHeaders = authToken ? { 'Cache-Control': 'private, no-store' } : {};

    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/' || path === '/health') {
        return json(200, { ok: true, service: 'soundcloud-addon', protocolVersion: 2 });
      }

      if (path === '/manifest.json') {
        return json(200, buildManifest(Boolean(client.hasOfficialOAuth)), { 'Cache-Control': 'public, max-age=300' });
      }

      if (path === '/icon.svg') {
        return {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Access-Control-Allow-Origin': corsOrigin,
            'Cache-Control': 'public, max-age=86400',
          },
          body: ICON_SVG,
        };
      }

      if (path === '/liked-cover.jpg' && LIKED_COVER_JPEG) {
        return {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Access-Control-Allow-Origin': corsOrigin,
            'Cache-Control': 'public, max-age=86400',
          },
          body: LIKED_COVER_JPEG,
        };
      }

      if (path === '/auth/oauth/start' && (method === 'GET' || method === 'HEAD')) {
        if (!client.hasOfficialOAuth) {
          return json(501, { error: 'Official SoundCloud OAuth is not configured on this add-on' });
        }
        pruneOAuthStates();
        const rawOrigin = url.searchParams.get('origin') || '';
        const rawReturnUrl = url.searchParams.get('returnUrl') || '';
        const targetOrigin = isAllowedReturnUrl(rawOrigin) ? new URL(rawOrigin).origin : '*';
        const returnUrl = isAllowedReturnUrl(rawReturnUrl) ? rawReturnUrl : null;

        const codeVerifier = crypto.randomBytes(32).toString('base64url');
        const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
        const state = crypto.randomBytes(24).toString('hex');

        const reqProto =
          (typeof headers['x-forwarded-proto'] === 'string' && headers['x-forwarded-proto'].split(',')[0].trim()) ||
          'https';
        const reqHost =
          (typeof headers['x-forwarded-host'] === 'string' && headers['x-forwarded-host'].split(',')[0].trim()) ||
          (typeof headers.host === 'string' && headers.host.trim()) ||
          '';
        const redirectUri = client.oauthRedirectUri || (reqHost ? `${reqProto}://${reqHost}/auth/oauth/callback` : '');

        oauthStates.set(state, {
          codeVerifier,
          targetOrigin,
          returnUrl,
          redirectUri,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });

        const authorizeUrl = client.buildOAuthAuthorizeUrl({ state, codeChallenge, redirectUri });
        return {
          status: 302,
          headers: {
            Location: authorizeUrl,
            'Cache-Control': 'no-store',
          },
          body: '',
        };
      }

      if (path === '/auth/oauth/callback' && method === 'GET') {
        if (!client.hasOfficialOAuth) {
          return html(501, oauthCallbackHtml({ payload: null, errorMessage: 'Official OAuth is not configured.' }));
        }
        const errParam = url.searchParams.get('error');
        const state = url.searchParams.get('state') || '';
        const code = url.searchParams.get('code') || '';
        const pending = state ? oauthStates.get(state) : null;
        if (state) oauthStates.delete(state);

        if (errParam) {
          const msg = url.searchParams.get('error_description') || errParam;
          return html(
            400,
            oauthCallbackHtml({
              payload: { type: 'opentune-addon-oauth-error', addonId: 'soundcloud', error: msg },
              targetOrigin: pending?.targetOrigin || '*',
              returnUrl: pending?.returnUrl || null,
              errorMessage: msg,
            }),
          );
        }

        if (!pending || Date.now() > pending.expiresAt || !code) {
          return html(
            400,
            oauthCallbackHtml({
              payload: null,
              errorMessage: 'OAuth session expired or invalid. Please close this tab and try again.',
            }),
          );
        }

        try {
          const tokens = await client.exchangeOAuthCode({
            code,
            codeVerifier: pending.codeVerifier,
            redirectUri: pending.redirectUri,
          });
          const me = await client.getMe({ api: tokens.accessToken }).catch(() => null);
          const payload = {
            type: 'opentune-addon-oauth',
            addonId: 'soundcloud',
            apiToken: tokens.accessToken,
            apiRefreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
            accountName: me?.username || null,
            avatarUrl: me?.avatarUrl || null,
          };
          return html(
            200,
            oauthCallbackHtml({
              payload,
              targetOrigin: pending.targetOrigin,
              returnUrl: pending.returnUrl,
            }),
          );
        } catch (err) {
          return html(
            502,
            oauthCallbackHtml({
              payload: {
                type: 'opentune-addon-oauth-error',
                addonId: 'soundcloud',
                error: err?.message || 'OAuth token exchange failed',
              },
              targetOrigin: pending.targetOrigin,
              returnUrl: pending.returnUrl,
              errorMessage: err?.message || 'OAuth token exchange failed',
            }),
          );
        }
      }

      if (path === '/auth/me') {
        if (!authToken) {
          return json(200, { authenticated: false }, { 'Cache-Control': 'no-store' });
        }
        try {
          const me = await client.getMe(authToken);
          return json(
            200,
            {
              authenticated: true,
              userId: me.id,
              accountName: me.username,
              avatarUrl: me.avatarUrl,
              upgradeable: false,
              hasGoPlus: me.hasGoPlus,
              hasOfficialApi: Boolean(me.hasOfficialApi),
              hasWebSession: Boolean(me.hasWebSession),
              expiresAt: me.expiresAt ?? null,
            },
            { 'Cache-Control': 'private, no-store' },
          );
        } catch {
          return json(200, { authenticated: false }, { 'Cache-Control': 'no-store' });
        }
      }

      if (method === 'POST' && path === '/auth/refresh') {
        let parsed = {};
        try {
          parsed = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return json(400, { error: 'Invalid JSON body' });
        }
        const refreshToken = parsed.refreshToken || parsed.refresh_token || '';
        const currentToken = authToken || parsed.token || '';
        if (!refreshToken) {
          return json(400, { error: 'Missing required field: refreshToken' });
        }
        const refreshed = await client.refreshAuth(currentToken, refreshToken);
        return json(200, refreshed, { 'Cache-Control': 'private, no-store' });
      }

      if (path === '/search') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return json(400, { error: 'Missing required query parameter: q' });
        const type = url.searchParams.get('type') || 'tracks';
        const limit = url.searchParams.get('limit') || '20';
        const cursor = url.searchParams.get('cursor') || '';
        const cacheKey = `search:${scope}:${type}:${limit}:${cursor}:${q.toLowerCase()}`;
        const result = await cached(cacheKey, metadataCacheTtlMs, () =>
          client.search(q, { type, limit: Number(limit), cursor: cursor || null, authToken }),
        );
        return json(200, result, privateHeaders);
      }

      const trackMatch = path.match(/^\/track\/([^/]+)$/);
      if (trackMatch) {
        const id = decodeURIComponent(trackMatch[1]);
        const result = await cached(`track:${scope}:${id}`, metadataCacheTtlMs, async () => {
          const { track } = await client.getTrack(id, { authToken });
          return { track };
        });
        return json(200, result, privateHeaders);
      }

      const artistMatch = path.match(/^\/artist\/([^/]+)$/);
      if (artistMatch) {
        const id = decodeURIComponent(artistMatch[1]);
        const limit = Number(url.searchParams.get('limit') || '20');
        const result = await cached(`artist:${scope}:${id}:${limit}`, metadataCacheTtlMs, () =>
          client.getArtist(id, { limit, authToken }),
        );
        return json(200, result, privateHeaders);
      }

      if (method === 'POST' && path === '/playlists') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        let parsed = {};
        try {
          parsed = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return json(400, { error: 'Invalid JSON body' });
        }
        const title = parsed.title || parsed.name || '';
        const description = parsed.description || '';
        const trackIds = Array.isArray(parsed.trackIds) ? parsed.trackIds : [];
        const result = await client.createPlaylist(title, { description, trackIds, authToken });
        cache.deletePrefix(`lib-playlists:${scope}:`);
        return json(201, result, { 'Cache-Control': 'no-store' });
      }

      const playlistAddMatch = path.match(/^\/playlist\/([^/]+)\/tracks$/);
      if (playlistAddMatch && method === 'POST') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        let parsed = {};
        try {
          parsed = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return json(400, { error: 'Invalid JSON body' });
        }
        const playlistId = decodeURIComponent(playlistAddMatch[1]);
        const trackIds = Array.isArray(parsed.trackIds)
          ? parsed.trackIds
          : parsed.trackId
            ? [parsed.trackId]
            : [];
        const result = await client.addTracksToPlaylist(playlistId, trackIds, authToken);
        cache.deletePrefix(`playlist:${scope}:${playlistId}`);
        cache.deletePrefix(`lib-playlists:${scope}:`);
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      const playlistRemoveMatch = path.match(/^\/playlist\/([^/]+)\/tracks\/([^/]+)$/);
      if (playlistRemoveMatch && method === 'DELETE') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        const playlistId = decodeURIComponent(playlistRemoveMatch[1]);
        const trackId = decodeURIComponent(playlistRemoveMatch[2]);
        const result = await client.removeTrackFromPlaylist(playlistId, trackId, authToken);
        cache.deletePrefix(`playlist:${scope}:${playlistId}`);
        cache.deletePrefix(`lib-playlists:${scope}:`);
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      const playlistDeleteMatch = path.match(/^\/playlist\/([^/]+)$/);
      if (playlistDeleteMatch && method === 'DELETE') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        const playlistId = decodeURIComponent(playlistDeleteMatch[1]);
        const result = await client.deletePlaylist(playlistId, authToken);
        const cleanDeletedId = playlistId.replace(/^set:/, '').replace(/^soundcloud:playlists:/, '').trim();
        recentlyDeletedPlaylists.set(`${scope}:${cleanDeletedId}`, true, 5 * 60 * 1000);
        cache.deletePrefix(`playlist:${scope}:${playlistId}`);
        cache.deletePrefix(`lib-playlists:${scope}:`);
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      const reqProto =
        (typeof headers['x-forwarded-proto'] === 'string' && headers['x-forwarded-proto'].split(',')[0].trim()) ||
        'https';
      const reqHost =
        (typeof headers['x-forwarded-host'] === 'string' && headers['x-forwarded-host'].split(',')[0].trim()) ||
        (typeof headers.host === 'string' && headers.host.trim()) ||
        '';
      const likedCoverUrl = LIKED_COVER_JPEG && reqHost ? `${reqProto}://${reqHost}/liked-cover.jpg` : null;

      const playlistMatch = path.match(/^\/playlist\/(.+)$/);
      if (playlistMatch && (method === 'GET' || method === 'HEAD')) {
        const id = decodeURIComponent(playlistMatch[1]);
        const isLikes = id === 'likes' || id === 'liked';
        const ttl = isLikes ? 0 : (authToken ? 30_000 : metadataCacheTtlMs);
        const rawResult = await cached(`playlist:${scope}:${id}`, ttl, () =>
          client.getPlaylist(id, { authToken }),
        );
        const result =
          isLikes && likedCoverUrl && rawResult?.playlist
            ? { ...rawResult, playlist: { ...rawResult.playlist, artworkURL: likedCoverUrl } }
            : rawResult;
        return json(200, result, isLikes ? { 'Cache-Control': 'private, no-store' } : privateHeaders);
      }

      if (path === '/library/playlists') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        const limit = Number(url.searchParams.get('limit') || '30');
        const rawResult = await cached(`lib-playlists:${scope}:${limit}`, 30_000, () =>
          client.getLibraryPlaylists(authToken, { limit }),
        );
        const playlists = Array.isArray(rawResult?.playlists)
          ? rawResult.playlists
              .filter((p) => {
                const cid = String(p?.id || '').replace(/^set:/, '').replace(/^soundcloud:playlists:/, '').trim();
                return !recentlyDeletedPlaylists.get(`${scope}:${cid}`);
              })
              .map((p) => (p?.id === 'likes' && likedCoverUrl ? { ...p, artworkURL: likedCoverUrl } : p))
          : [];
        return json(200, { playlists }, { 'Cache-Control': 'private, no-store' });
      }

      if (method === 'POST' && path === '/history/played') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        let parsed = {};
        try {
          parsed = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          return json(400, { error: 'Invalid JSON body' });
        }
        const trackId = parsed.trackId || parsed.id || url.searchParams.get('trackId');
        const result = await client.reportPlayed(trackId, authToken);
        cache.deletePrefix(`shelf:${scope}:recently_played:`);
        cache.deletePrefix(`home:${scope}`);
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      const likeTrackMatch = path.match(/^\/library\/likes\/([^/]+)$/);
      if (likeTrackMatch && (method === 'POST' || method === 'DELETE')) {
        if (!authToken) return json(401, { error: 'Sign in required' });
        const trackId = decodeURIComponent(likeTrackMatch[1]);
        const result = await client.setTrackLiked(trackId, method === 'POST', authToken);
        cache.deletePrefix(`lib-likes:${scope}:`);
        cache.deletePrefix(`playlist:${scope}:likes`);
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      if (method !== 'GET' && method !== 'HEAD') {
        return json(405, { error: 'Method not allowed' });
      }

      if (path === '/library/likes') {
        if (!authToken) return json(401, { error: 'Sign in required' });
        const limit = Number(url.searchParams.get('limit') || '50');
        const result = await cached(`lib-likes:${scope}:${limit}`, 60_000, () =>
          client.getLibraryLikes(authToken, { limit }),
        );
        return json(200, result, { 'Cache-Control': 'private, no-store' });
      }

      const streamMatch = path.match(/^\/stream\/([^/]+)$/);
      if (streamMatch) {
        const id = decodeURIComponent(streamMatch[1]);
        const quality = url.searchParams.get('quality') || 'HIGH';
        const result = await cached(`stream:${scope}:${id}:${quality}`, streamCacheTtlMs, () =>
          client.getStream(id, { quality, authToken }),
        );
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      if (path === '/home/shelves') {
        const shelves = await cached(`shelves:${scope}`, authToken ? 60_000 : 300_000, () =>
          client.getHomeShelves({ authToken }),
        );
        return json(200, { shelves }, { 'Cache-Control': 'no-store' });
      }

      const shelfMatch = path.match(/^\/home\/shelves\/([^/]+)$/);
      if (shelfMatch) {
        const shelfId = decodeURIComponent(shelfMatch[1]);
        const limit = Number(url.searchParams.get('limit') || '20');
        const ttl = authToken ? 60_000 : metadataCacheTtlMs;
        const result = await cached(`shelf:${scope}:${shelfId}:${limit}`, ttl, () =>
          client.getHomeShelf(shelfId, { limit, authToken }),
        );
        return json(200, result, privateHeaders);
      }

      const relatedMatch = path.match(/^\/related\/([^/]+)$/);
      if (relatedMatch) {
        const id = decodeURIComponent(relatedMatch[1]);
        const limit = Number(url.searchParams.get('limit') || '20');
        const result = await cached(`related:${scope}:${id}:${limit}`, metadataCacheTtlMs, () =>
          client.getRelated(id, { limit, authToken }),
        );
        return json(200, result, privateHeaders);
      }

      return json(404, { error: 'Not found' });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 502;
      return json(status, { error: err?.message || 'Upstream SoundCloud error' });
    }
  };
}
