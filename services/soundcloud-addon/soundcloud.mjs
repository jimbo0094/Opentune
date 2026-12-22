// SoundCloud public API v2 client (no Go+ / non-authenticated public streams).
// Automatically discovers and refreshes the public web client_id from soundcloud.com.

const SOUNDCLOUD_WEB_URL = 'https://soundcloud.com';
const SOUNDCLOUD_API_BASE = 'https://api-v2.soundcloud.com';
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CLIENT_ID_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const SCRIPT_URL_RE = /https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'\s]+\.js/g;
const CLIENT_ID_PATTERNS = [
  /client_id\s*:\s*"([a-zA-Z0-9]{20,64})"/,
  /client_id=([a-zA-Z0-9]{20,64})/,
  /"client_id"\s*:\s*"([a-zA-Z0-9]{20,64})"/,
];

/** Upgrade SoundCloud's default 100x100 `-large` artwork to crisp 500x500. */
export function upscaleArtworkUrl(url) {
  if (!url || typeof url !== 'string') return null;
  if (!url.startsWith('https://') && !url.startsWith('http://')) return null;
  const httpsUrl = url.replace(/^http:\/\//i, 'https://');
  return httpsUrl.replace(/-large(\.[a-z0-9]+)(\?.*)?$/i, '-t500x500$1$2');
}

/**
 * Returns true if the SoundCloud track is a full public streamable track
 * (not blocked, not a 30-second Go+ preview snippet).
 */
export function isPublicPlayableTrack(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw.kind && raw.kind !== 'track') return false;
  if (!raw.id || !raw.title) return false;
  if (raw.streamable === false) return false;
  const policy = String(raw.policy || '').toUpperCase();
  if (policy === 'BLOCK' || policy === 'SNIP') return false;
  if (raw.monetization_model === 'SUB_HIGH_TIER' && policy !== 'ALLOW') return false;
  const transcodings = raw.media?.transcodings;
  if (Array.isArray(transcodings) && transcodings.length > 0) {
    const hasFullTranscoding = transcodings.some(
      (t) => t && t.url && !t.snipped && !isEncryptedTranscoding(t),
    );
    if (!hasFullTranscoding) return false;
  }
  return true;
}

export function isEncryptedTranscoding(transcoding) {
  const protocol = String(transcoding?.format?.protocol || '').toLowerCase();
  const mime = String(transcoding?.format?.mime_type || '').toLowerCase();
  return protocol.includes('encrypted') || mime.includes('encrypted') || Boolean(transcoding?.is_legacy_transcoding === false && protocol === 'ctr-encrypted-hls');
}

export function mapTrack(raw) {
  const durationMs = Number(raw.duration || 0);
  const fullDurationMs = Number(raw.full_duration || durationMs);
  const effectiveMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : fullDurationMs;
  const artwork =
    upscaleArtworkUrl(raw.artwork_url) ||
    upscaleArtworkUrl(raw.user?.avatar_url) ||
    null;

  const transcodings = Array.isArray(raw.media?.transcodings) ? raw.media.transcodings : [];
  const chosen = pickBestTranscoding(transcodings);

  return {
    id: String(raw.id),
    title: String(raw.title || '').trim(),
    artist: String(raw.user?.username || raw.publisher_metadata?.artist || 'Unknown Artist').trim(),
    artistId: raw.user?.id != null ? String(raw.user.id) : null,
    album: raw.publisher_metadata?.album_title || null,
    albumId: null,
    duration: Math.round((effectiveMs / 1000) * 100) / 100,
    artworkURL: artwork,
    permalinkUrl: typeof raw.permalink_url === 'string' ? raw.permalink_url : null,
    explicit: Boolean(raw.publisher_metadata?.explicit),
    playable: isPublicPlayableTrack(raw),
    format: chosen ? transcodingCodec(chosen) : 'mp3',
  };
}

export function mapArtist(raw) {
  return {
    id: String(raw.id),
    name: String(raw.username || raw.full_name || '').trim(),
    description: typeof raw.description === 'string' ? raw.description.slice(0, 1000) : null,
    artworkURL: upscaleArtworkUrl(raw.avatar_url),
    followers: Number.isFinite(Number(raw.followers_count)) ? Number(raw.followers_count) : null,
    trackCount: Number.isFinite(Number(raw.track_count)) ? Number(raw.track_count) : null,
  };
}

export function mapAlbum(raw) {
  return {
    id: String(raw.id),
    title: String(raw.title || '').trim(),
    artist: String(raw.user?.username || '').trim(),
    artistId: raw.user?.id != null ? String(raw.user.id) : null,
    artworkURL: upscaleArtworkUrl(raw.artwork_url) || upscaleArtworkUrl(raw.tracks?.[0]?.artwork_url),
    trackCount: Number.isFinite(Number(raw.track_count)) ? Number(raw.track_count) : null,
    year: raw.release_date ? Number(String(raw.release_date).slice(0, 4)) || null : null,
  };
}

export function mapPlaylist(raw) {
  const firstArt = Array.isArray(raw.tracks)
    ? raw.tracks.find((t) => t && (t.artwork_url || t.user?.avatar_url))
    : null;
  const rawId = raw.kind === 'system-playlist' && raw.urn ? raw.urn : (raw.id ?? raw.urn);
  return {
    id: String(rawId),
    title: String(raw.title || raw.short_title || 'Playlist').trim(),
    author: String(raw.user?.username || raw.user?.full_name || 'SoundCloud').trim(),
    authorId: raw.user?.id != null ? String(raw.user.id) : null,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 1000) : null,
    artworkURL:
      upscaleArtworkUrl(raw.artwork_url) ||
      upscaleArtworkUrl(raw.calculated_artwork_url) ||
      upscaleArtworkUrl(firstArt?.artwork_url) ||
      upscaleArtworkUrl(firstArt?.user?.avatar_url) ||
      upscaleArtworkUrl(raw.user?.avatar_url) ||
      null,
    trackCount: Number.isFinite(Number(raw.track_count))
      ? Number(raw.track_count)
      : Array.isArray(raw.tracks)
        ? raw.tracks.length
        : null,
    permalinkUrl: typeof raw.permalink_url === 'string' ? raw.permalink_url : null,
    isSystem: Boolean(raw.kind === 'system-playlist' || String(raw.urn || '').includes('system-playlists')),
  };
}

/**
 * Extracts a SoundCloud OAuth token from the X-OpenTune-Addon-Auth header.
 * Supports raw token, "OAuth <token>", "Bearer <token>", JSON payload, or Cookie string.
 */
export function parseAddonAuthHeader(rawHeader) {
  if (!rawHeader || typeof rawHeader !== 'string') return null;
  const trimmed = rawHeader.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const cand = parsed.oauth_token || parsed.token || parsed.cookie || null;
      if (typeof cand === 'string' && cand.trim()) {
        return parseAddonAuthHeader(cand);
      }
    } catch {
      return null;
    }
  }

  const cookieMatch = trimmed.match(/(?:^|;\s*)oauth_token=([^;\s]+)/i);
  if (cookieMatch && cookieMatch[1]) {
    return decodeURIComponent(cookieMatch[1].trim());
  }

  const prefixMatch = trimmed.match(/^(?:OAuth|Bearer)\s+(.+)$/i);
  if (prefixMatch && prefixMatch[1]) {
    return prefixMatch[1].trim();
  }

  return trimmed;
}

export function transcodingCodec(transcoding) {
  const mime = String(transcoding?.format?.mime_type || '').toLowerCase();
  if (mime.includes('opus')) return 'opus';
  if (mime.includes('mp4') || mime.includes('aac')) return 'aac';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  return 'mp3';
}

export function transcodingTransport(transcoding) {
  const protocol = String(transcoding?.format?.protocol || '').toLowerCase();
  if (protocol === 'hls') return 'hls';
  return null;
}

/**
 * Pick the best public non-snipped, non-encrypted transcoding.
 * Prefers progressive MP3 (direct file, universally playable & downloadable),
 * then HLS Opus, then HLS AAC, then HLS MP3.
 */
export function pickBestTranscoding(transcodings, quality = 'HIGH') {
  if (!Array.isArray(transcodings)) return null;
  const eligible = transcodings.filter(
    (t) => t && typeof t.url === 'string' && !t.snipped && !isEncryptedTranscoding(t),
  );
  if (eligible.length === 0) return null;

  const preferHls = String(quality || '').toUpperCase() === 'HLS';
  const score = (t) => {
    const protocol = String(t.format?.protocol || '').toLowerCase();
    const mime = String(t.format?.mime_type || '').toLowerCase();
    const isProgressive = protocol === 'progressive';
    const isHls = protocol === 'hls';
    if (!preferHls) {
      if (isProgressive && (mime.includes('mpeg') || mime.includes('mp3'))) return 100;
      if (isProgressive && mime.includes('aac')) return 95;
      if (isHls && mime.includes('opus')) return 80;
      if (isHls && (mime.includes('aac') || mime.includes('mp4'))) return 75;
      if (isHls && mime.includes('mpeg')) return 70;
    } else {
      if (isHls && mime.includes('opus')) return 100;
      if (isHls && (mime.includes('aac') || mime.includes('mp4'))) return 95;
      if (isHls && mime.includes('mpeg')) return 90;
      if (isProgressive) return 80;
    }
    return 10;
  };

  return [...eligible].sort((a, b) => score(b) - score(a))[0];
}

function extractJwtClientId(authToken) {
  if (!authToken || typeof authToken !== 'string') return null;
  const parts = authToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(json);
    const cid = typeof payload?.client_id === 'string' ? payload.client_id.trim() : '';
    return /^[a-zA-Z0-9]{20,64}$/.test(cid) ? cid : null;
  } catch {
    return null;
  }
}

function extractJwtUserId(authToken) {
  if (!authToken || typeof authToken !== 'string') return null;
  const parts = authToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(json);
    const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
    const match = sub.match(/soundcloud:users:(\d+)$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function extractJwtExpMs(authToken) {
  if (!authToken || typeof authToken !== 'string') return null;
  const parts = authToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(json);
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch {
    return null;
  }
}

function parseSetCookieValue(headers, cookieName) {
  if (!headers) return null;
  const rawList =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (() => {
          const single = typeof headers.get === 'function' ? headers.get('set-cookie') : null;
          return single ? [single] : [];
        })();
  const prefix = `${cookieName}=`;
  for (const header of rawList) {
    const firstPart = String(header || '').split(';')[0]?.trim() || '';
    if (firstPart.startsWith(prefix)) {
      const val = firstPart.slice(prefix.length).trim();
      if (val) return val;
    }
  }
  return null;
}

export class SoundCloudClient {
  constructor({ fetchImpl = globalThis.fetch, clientId = '', userAgent = DEFAULT_USER_AGENT } = {}) {
    this.fetchImpl = fetchImpl;
    this.staticClientId = clientId.trim();
    this.cachedClientId = this.staticClientId || null;
    this.cachedAppVersion = null;
    this.clientIdExpiresAt = this.staticClientId ? Number.MAX_SAFE_INTEGER : 0;
    this.clientIdPromise = null;
    this.userAgent = userAgent;
  }

  async getClientId(forceRefresh = false) {
    if (this.staticClientId && !forceRefresh) return this.staticClientId;
    if (!forceRefresh && this.cachedClientId && Date.now() < this.clientIdExpiresAt) {
      return this.cachedClientId;
    }
    if (this.clientIdPromise) return this.clientIdPromise;

    this.clientIdPromise = this.#discoverClientId()
      .then((id) => {
        this.cachedClientId = id;
        this.clientIdExpiresAt = Date.now() + CLIENT_ID_TTL_MS;
        return id;
      })
      .finally(() => {
        this.clientIdPromise = null;
      });

    return this.clientIdPromise;
  }

  async #discoverClientId() {
    const homeRes = await this.fetchImpl(SOUNDCLOUD_WEB_URL, {
      headers: { 'User-Agent': this.userAgent, Accept: 'text/html' },
    });
    if (!homeRes.ok) {
      throw new Error(`Failed to fetch SoundCloud homepage (HTTP ${homeRes.status})`);
    }
    const html = await homeRes.text();
    const versionMatch = html.match(/__sc_version\s*=\s*"(\d+)"/);
    if (versionMatch && versionMatch[1]) {
      this.cachedAppVersion = versionMatch[1];
    }
    const scriptUrls = [...new Set(html.match(SCRIPT_URL_RE) || [])].reverse();
    if (scriptUrls.length === 0) {
      throw new Error('Could not find SoundCloud asset scripts to extract client_id');
    }

    // Check up to the last 8 asset bundles (client_id is typically in one of the final bundles).
    for (const scriptUrl of scriptUrls.slice(0, 8)) {
      const jsRes = await this.fetchImpl(scriptUrl, {
        headers: { 'User-Agent': this.userAgent },
      });
      if (!jsRes.ok) continue;
      const js = await jsRes.text();
      for (const pattern of CLIENT_ID_PATTERNS) {
        const match = js.match(pattern);
        if (match && match[1]) return match[1];
      }
    }

    throw new Error('Unable to discover SoundCloud client_id from public assets');
  }

  async apiJson(pathOrUrl, params = {}, options = {}) {
    const opts = typeof options === 'boolean' ? { retried: options } : options;
    const { authToken = null, retried = false } = opts;
    const clientId = (!retried && extractJwtClientId(authToken)) || (await this.getClientId(retried));
    const url = new URL(pathOrUrl.startsWith('http') ? pathOrUrl : `${SOUNDCLOUD_API_BASE}${pathOrUrl}`);
    url.searchParams.set('client_id', clientId);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    const headers = {
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      Origin: SOUNDCLOUD_WEB_URL,
      Referer: `${SOUNDCLOUD_WEB_URL}/`,
    };
    if (authToken) {
      headers.Authorization = `OAuth ${authToken}`;
    }

    const res = await this.fetchImpl(url.toString(), { headers });

    if ((res.status === 401 || res.status === 403) && !retried) {
      this.cachedClientId = null;
      this.clientIdExpiresAt = 0;
      return this.apiJson(pathOrUrl, params, { authToken, retried: true });
    }

    if (!res.ok) {
      const err = new Error(`SoundCloud API returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    return res.json();
  }

  async apiMutate(method, pathOrUrl, { params = {}, body = null, authToken = null, retried = false } = {}) {
    if (!authToken) {
      const err = new Error('Authentication required');
      err.status = 401;
      throw err;
    }
    const clientId = (!retried && extractJwtClientId(authToken)) || (await this.getClientId(retried));
    const url = new URL(pathOrUrl.startsWith('http') ? pathOrUrl : `${SOUNDCLOUD_API_BASE}${pathOrUrl}`);
    url.searchParams.set('client_id', clientId);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    const headers = {
      'User-Agent': this.userAgent,
      Accept: 'application/json',
      Origin: SOUNDCLOUD_WEB_URL,
      Referer: `${SOUNDCLOUD_WEB_URL}/`,
      Authorization: `OAuth ${authToken}`,
    };
    const init = { method, headers };
    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url.toString(), init);

    if ((res.status === 401 || res.status === 403) && !retried) {
      this.cachedClientId = null;
      this.clientIdExpiresAt = 0;
      return this.apiMutate(method, pathOrUrl, { params, body, authToken, retried: true });
    }

    if (!res.ok) {
      const err = new Error(`SoundCloud API returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    let data = null;
    try {
      const text = await res.text();
      if (text) data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  async reportPlayed(trackId, authToken) {
    const cleanId = String(trackId || '').trim();
    if (!/^\d+$/.test(cleanId)) {
      const err = new Error('Invalid trackId');
      err.status = 400;
      throw err;
    }
    let userId = extractJwtUserId(authToken);
    if (!userId) {
      const me = await this.getMe(authToken).catch(() => null);
      userId = me?.id || null;
    }
    const params = { app_locale: 'en' };
    if (this.cachedAppVersion) params.app_version = this.cachedAppVersion;
    const body = userId
      ? {
          context_urn: `soundcloud:system-playlists:personalized-tracks:${userId}:${cleanId}`,
          track_urn: `soundcloud:tracks:${cleanId}`,
        }
      : { track_urn: `soundcloud:tracks:${cleanId}` };
    const { status } = await this.apiMutate('POST', '/me/play-history', {
      params,
      body,
      authToken,
    });
    return { ok: true, upstreamStatus: status };
  }

  async setTrackLiked(trackId, liked, authToken) {
    const cleanId = String(trackId || '').trim();
    if (!/^\d+$/.test(cleanId)) {
      const err = new Error('Invalid trackId');
      err.status = 400;
      throw err;
    }
    let userId = extractJwtUserId(authToken);
    if (!userId) {
      const me = await this.getMe(authToken);
      userId = me.id;
    }
    const method = liked ? 'PUT' : 'DELETE';
    const params = { app_locale: 'en' };
    if (this.cachedAppVersion) params.app_version = this.cachedAppVersion;
    await this.apiMutate(
      method,
      `/users/${encodeURIComponent(userId)}/track_likes/${encodeURIComponent(cleanId)}`,
      { params, authToken },
    );
    return { ok: true, liked: Boolean(liked) };
  }

  async getMe(authToken) {
    if (!authToken) {
      const err = new Error('Authentication required');
      err.status = 401;
      throw err;
    }
    const me = await this.apiJson('/me', {}, { authToken });
    if (!me || !me.id) {
      const err = new Error('Invalid SoundCloud session');
      err.status = 401;
      throw err;
    }
    const subscriptions = Array.isArray(me.consumer_subscription)
      ? me.consumer_subscription
      : me.consumer_subscription
        ? [me.consumer_subscription]
        : [];
    const hasGoPlus = subscriptions.some((s) =>
      String(s?.product?.id || s?.product?.name || '').toLowerCase().includes('high-tier'),
    );
    return {
      id: String(me.id),
      username: String(me.username || me.full_name || 'SoundCloud').trim(),
      avatarUrl: upscaleArtworkUrl(me.avatar_url),
      hasGoPlus,
      expiresAt: extractJwtExpMs(authToken),
    };
  }

  /**
   * Refreshes an expiring/expired SoundCloud `oauth_token` using the 6-month
   * `oauth_refresh_token` cookie via SoundCloud's web refresh proxy.
   * Returns `{ token, refreshToken, expiresAt }` (refresh tokens rotate on each use).
   */
  async refreshAuth(authToken, refreshToken) {
    const cleanRefresh = String(refreshToken || '').trim();
    const cleanAuth = String(authToken || '').trim();
    if (!cleanRefresh) {
      const err = new Error('Missing refreshToken');
      err.status = 400;
      throw err;
    }
    const cookieParts = [`oauth_refresh_token=${cleanRefresh}`];
    if (cleanAuth) cookieParts.push(`oauth_token=${cleanAuth}`);

    const res = await this.fetchImpl(`${SOUNDCLOUD_WEB_URL}/n/api/refresh-token`, {
      method: 'POST',
      headers: {
        'User-Agent': this.userAgent,
        Accept: 'application/json',
        Origin: SOUNDCLOUD_WEB_URL,
        Referer: `${SOUNDCLOUD_WEB_URL}/`,
        Cookie: cookieParts.join('; '),
      },
    });

    if (!res.ok) {
      const err = new Error(`SoundCloud token refresh returned HTTP ${res.status}`);
      err.status = res.status === 401 || res.status === 403 ? 401 : 502;
      throw err;
    }

    let body = {};
    try {
      body = await res.json();
    } catch {
      body = {};
    }

    const newToken =
      (typeof body?.authToken === 'string' && body.authToken.trim()) ||
      parseSetCookieValue(res.headers, 'oauth_token');
    const newRefreshToken =
      parseSetCookieValue(res.headers, 'oauth_refresh_token') || cleanRefresh;

    if (!newToken) {
      const err = new Error('SoundCloud refresh did not return a new oauth_token');
      err.status = 502;
      throw err;
    }

    return {
      token: newToken,
      refreshToken: newRefreshToken,
      expiresAt: extractJwtExpMs(newToken),
    };
  }

  async search(query, { type = 'tracks', limit = 20, cursor = null, authToken = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const offset = cursor ? Math.max(Number.parseInt(cursor, 10) || 0, 0) : 0;
    const normalizedType = String(type || 'tracks').toLowerCase();

    const endpoint =
      normalizedType === 'artists'
        ? '/search/users'
        : normalizedType === 'albums'
          ? '/search/albums'
          : normalizedType === 'playlists'
            ? '/search/playlists_without_albums'
            : normalizedType === 'all'
              ? '/search'
              : '/search/tracks';

    const data = await this.apiJson(
      endpoint,
      {
        q: query,
        limit: safeLimit,
        offset,
        linked_partitioning: 1,
      },
      { authToken },
    );

    const collection = Array.isArray(data?.collection) ? data.collection : [];
    const tracks = [];
    const artists = [];
    const albums = [];
    const playlists = [];

    for (const item of collection) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind === 'track' || normalizedType === 'tracks') {
        if (isPublicPlayableTrack(item)) tracks.push(mapTrack(item));
      } else if (item.kind === 'user' || normalizedType === 'artists') {
        if (item.id && item.username) artists.push(mapArtist(item));
      } else if (normalizedType === 'playlists' || (item.kind === 'playlist' && !item.is_album)) {
        if ((item.id || item.urn) && item.title) playlists.push(mapPlaylist(item));
      } else if (item.kind === 'playlist' || normalizedType === 'albums') {
        if (item.id && item.title) albums.push(mapAlbum(item));
      }
    }

    const nextCursor = data?.next_href ? String(offset + safeLimit) : null;
    return { tracks, artists, albums, playlists, nextCursor };
  }

  async getTrack(id, { authToken = null } = {}) {
    const raw = await this.apiJson(`/tracks/${encodeURIComponent(id)}`, {}, { authToken });
    if (!raw || !raw.id) {
      const err = new Error('Track not found');
      err.status = 404;
      throw err;
    }
    return { raw, track: mapTrack(raw) };
  }

  async getTracksByIds(ids, { authToken = null } = {}) {
    const cleanIds = [...new Set(ids.map((id) => String(id)).filter((id) => /^\d+$/.test(id)))];
    if (cleanIds.length === 0) return new Map();
    const map = new Map();
    for (let i = 0; i < cleanIds.length; i += 50) {
      const batch = cleanIds.slice(i, i + 50);
      const list = await this.apiJson('/tracks', { ids: batch.join(',') }, { authToken }).catch(() => []);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.id) map.set(String(item.id), item);
        }
      }
    }
    return map;
  }

  async hydrateTrackList(rawTracks, { authToken = null, maxTracks = 100 } = {}) {
    const sliced = (Array.isArray(rawTracks) ? rawTracks : []).slice(0, maxTracks);
    const stubIds = [];
    for (const t of sliced) {
      if (t && t.id && (!t.title || !t.media?.transcodings)) {
        stubIds.push(String(t.id));
      }
    }
    const hydrated = stubIds.length > 0 ? await this.getTracksByIds(stubIds, { authToken }) : new Map();
    const result = [];
    for (const t of sliced) {
      if (!t || !t.id) continue;
      const full = (!t.title || !t.media?.transcodings) ? hydrated.get(String(t.id)) || t : t;
      if (isPublicPlayableTrack(full)) {
        result.push(mapTrack(full));
      }
    }
    return result;
  }

  async getPlaylist(id, { authToken = null } = {}) {
    const cleanId = String(id).replace(/^set:/, '');
    const isSystemUrn = cleanId.startsWith('soundcloud:system-playlists:');
    let raw = null;
    if (isSystemUrn) {
      raw = await this.apiJson(`/playlists/${encodeURIComponent(cleanId)}`, { representation: 'full' }, { authToken })
        .catch(() => this.apiJson(`/system-playlists/${encodeURIComponent(cleanId)}`, {}, { authToken }));
    } else {
      raw = await this.apiJson(`/playlists/${encodeURIComponent(cleanId)}`, { representation: 'full' }, { authToken });
    }
    if (!raw || (!raw.id && !raw.urn)) {
      const err = new Error('Playlist not found');
      err.status = 404;
      throw err;
    }
    const tracks = await this.hydrateTrackList(raw.tracks || [], { authToken, maxTracks: 100 });
    return {
      playlist: mapPlaylist(raw),
      tracks,
    };
  }

  async createPlaylist(title, { description = '', trackIds = [], authToken = null } = {}) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      const err = new Error('Missing playlist title');
      err.status = 400;
      throw err;
    }
    const cleanTrackIds = [...new Set(
      (Array.isArray(trackIds) ? trackIds : [])
        .map((id) => Number(String(id).trim()))
        .filter((n) => Number.isFinite(n) && n > 0),
    )];
    const params = { app_locale: 'en' };
    if (this.cachedAppVersion) params.app_version = this.cachedAppVersion;
    const { data } = await this.apiMutate('POST', '/playlists', {
      params,
      body: {
        playlist: {
          title: cleanTitle,
          sharing: 'private',
          ...(description ? { description: String(description).trim() } : {}),
          tracks: cleanTrackIds,
        },
      },
      authToken,
    });
    return {
      playlist: data && (data.id || data.urn) ? mapPlaylist(data) : { id: '', title: cleanTitle, trackCount: cleanTrackIds.length },
    };
  }

  async addTracksToPlaylist(playlistId, trackIds, authToken) {
    const cleanId = String(playlistId || '').replace(/^set:/, '').trim();
    if (!/^\d+$/.test(cleanId)) {
      const err = new Error('Only user playlists can be edited');
      err.status = 400;
      throw err;
    }
    const incoming = (Array.isArray(trackIds) ? trackIds : [trackIds])
      .map((id) => Number(String(id || '').trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (incoming.length === 0) {
      const err = new Error('Missing valid trackId');
      err.status = 400;
      throw err;
    }
    const current = await this.apiJson(`/playlists/${encodeURIComponent(cleanId)}`, { representation: 'compact' }, { authToken });
    const existingIds = (Array.isArray(current?.tracks) ? current.tracks : [])
      .map((t) => Number(typeof t === 'object' ? t?.id : t))
      .filter((n) => Number.isFinite(n) && n > 0);
    const merged = [...existingIds];
    for (const tid of incoming) {
      if (!merged.includes(tid)) merged.push(tid);
    }
    const params = { app_locale: 'en' };
    if (this.cachedAppVersion) params.app_version = this.cachedAppVersion;
    await this.apiMutate('PUT', `/playlists/${encodeURIComponent(cleanId)}`, {
      params,
      body: { playlist: { tracks: merged } },
      authToken,
    });
    return { ok: true, trackCount: merged.length };
  }

  async removeTrackFromPlaylist(playlistId, trackId, authToken) {
    const cleanId = String(playlistId || '').replace(/^set:/, '').trim();
    const targetTrack = Number(String(trackId || '').trim());
    if (!/^\d+$/.test(cleanId) || !Number.isFinite(targetTrack) || targetTrack <= 0) {
      const err = new Error('Invalid playlistId or trackId');
      err.status = 400;
      throw err;
    }
    const current = await this.apiJson(`/playlists/${encodeURIComponent(cleanId)}`, { representation: 'compact' }, { authToken });
    const existingIds = (Array.isArray(current?.tracks) ? current.tracks : [])
      .map((t) => Number(typeof t === 'object' ? t?.id : t))
      .filter((n) => Number.isFinite(n) && n > 0);
    const filtered = existingIds.filter((n) => n !== targetTrack);
    const params = { app_locale: 'en' };
    if (this.cachedAppVersion) params.app_version = this.cachedAppVersion;
    await this.apiMutate('PUT', `/playlists/${encodeURIComponent(cleanId)}`, {
      params,
      body: { playlist: { tracks: filtered } },
      authToken,
    });
    return { ok: true, trackCount: filtered.length };
  }

  async getArtist(id, { limit = 20, authToken = null } = {}) {
    const cleanId = String(id).replace(/^user:/, '');
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const [user, topTracksRes, albumsRes, playlistsRes] = await Promise.all([
      this.apiJson(`/users/${encodeURIComponent(cleanId)}`, {}, { authToken }),
      this.apiJson(`/users/${encodeURIComponent(cleanId)}/toptracks`, { limit: safeLimit }, { authToken })
        .catch(() => this.apiJson(`/users/${encodeURIComponent(cleanId)}/tracks`, { limit: safeLimit }, { authToken })),
      this.apiJson(`/users/${encodeURIComponent(cleanId)}/albums`, { limit: 20 }, { authToken }).catch(() => ({ collection: [] })),
      this.apiJson(`/users/${encodeURIComponent(cleanId)}/playlists_without_albums`, { limit: 20 }, { authToken }).catch(() => ({ collection: [] })),
    ]);

    let topTracks = (Array.isArray(topTracksRes?.collection) ? topTracksRes.collection : [])
      .filter(isPublicPlayableTrack)
      .map(mapTrack);
    if (topTracks.length === 0) {
      const fallback = await this.apiJson(`/users/${encodeURIComponent(cleanId)}/tracks`, { limit: safeLimit }, { authToken })
        .catch(() => ({ collection: [] }));
      topTracks = (Array.isArray(fallback?.collection) ? fallback.collection : [])
        .filter(isPublicPlayableTrack)
        .map(mapTrack);
    }
    const albums = (Array.isArray(albumsRes?.collection) ? albumsRes.collection : [])
      .filter((a) => a && a.id && a.title)
      .map(mapAlbum);
    const playlists = (Array.isArray(playlistsRes?.collection) ? playlistsRes.collection : [])
      .filter((p) => p && (p.id || p.urn) && p.title)
      .map(mapPlaylist);

    return {
      artist: mapArtist(user),
      topTracks,
      albums,
      playlists,
    };
  }

  async getLibraryPlaylists(authToken, { limit = 30 } = {}) {
    const me = await this.getMe(authToken);
    const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 50);
    const [ownRes, likedRes, libraryRes] = await Promise.all([
      this.apiJson(`/users/${encodeURIComponent(me.id)}/playlists_without_albums`, { limit: safeLimit }, { authToken }).catch(() => ({ collection: [] })),
      this.apiJson(`/users/${encodeURIComponent(me.id)}/playlist_likes`, { limit: safeLimit }, { authToken }).catch(() => ({ collection: [] })),
      this.apiJson('/me/library/all', { limit: safeLimit }, { authToken }).catch(() => ({ collection: [] })),
    ]);

    const seen = new Set();
    const playlists = [];
    const pushPlaylist = (raw) => {
      if (!raw || typeof raw !== 'object') return;
      const p = raw.playlist && typeof raw.playlist === 'object' ? raw.playlist : raw;
      if (p.kind && p.kind !== 'playlist' && p.kind !== 'system-playlist') return;
      if (!p.title || (!p.id && !p.urn)) return;
      const mapped = mapPlaylist(p);
      if (seen.has(mapped.id)) return;
      seen.add(mapped.id);
      playlists.push(mapped);
    };

    for (const entry of Array.isArray(ownRes?.collection) ? ownRes.collection : []) pushPlaylist(entry);
    for (const entry of Array.isArray(likedRes?.collection) ? likedRes.collection : []) pushPlaylist(entry);
    for (const entry of Array.isArray(libraryRes?.collection) ? libraryRes.collection : []) pushPlaylist(entry);

    return { playlists };
  }

  async getLibraryLikes(authToken, { limit = 50 } = {}) {
    const me = await this.getMe(authToken);
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 50);
    const data = await this.apiJson(
      `/users/${encodeURIComponent(me.id)}/track_likes`,
      { limit: safeLimit, linked_partitioning: 1 },
      { authToken },
    );
    const tracks = (Array.isArray(data?.collection) ? data.collection : [])
      .map((entry) => (entry && typeof entry === 'object' && entry.track ? entry.track : entry))
      .filter(isPublicPlayableTrack)
      .map(mapTrack);
    return { tracks };
  }

  async getStream(id, { quality = 'HIGH', authToken = null } = {}) {
    const { raw } = await this.getTrack(id, { authToken });
    if (!isPublicPlayableTrack(raw)) {
      const err = new Error('Track is not publicly streamable (Go+ or blocked)');
      err.status = 404;
      throw err;
    }

    const transcoding = pickBestTranscoding(raw.media?.transcodings, quality);
    if (!transcoding) {
      const err = new Error('No playable non-encrypted stream available for this track');
      err.status = 404;
      throw err;
    }

    const params = {};
    if (raw.track_authorization) {
      params.track_authorization = raw.track_authorization;
    }
    const resolved = await this.apiJson(transcoding.url, params, { authToken });
    if (!resolved?.url || typeof resolved.url !== 'string') {
      const err = new Error('SoundCloud did not return a media URL');
      err.status = 502;
      throw err;
    }

    const codec = transcodingCodec(transcoding);
    const transport = transcodingTransport(transcoding);
    return {
      url: resolved.url,
      codec,
      ...(transport ? { transport, mediaType: 'application/x-mpegURL' } : {}),
      bitrate: codec === 'opus' ? 64 : 128,
      encrypted: false,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    };
  }

  async getRelated(trackId, { limit = 20, authToken = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const data = await this.apiJson(
      `/tracks/${encodeURIComponent(trackId)}/related`,
      { limit: safeLimit },
      { authToken },
    );
    const tracks = (Array.isArray(data?.collection) ? data.collection : [])
      .filter(isPublicPlayableTrack)
      .map(mapTrack);
    return { tracks };
  }

  async getHomeShelves({ authToken = null } = {}) {
    const publicShelves = HOME_SHELVES.map(({ id, title, personalized }) => ({ id, title, personalized }));
    if (!authToken) return publicShelves;

    let username = null;
    try {
      const me = await this.getMe(authToken);
      username = me.username;
    } catch {
      return publicShelves;
    }

    const personalShelves = [
      { id: 'more_of_what_you_like', title: 'More of what you like', personalized: true },
      { id: 'recently_played', title: 'Recently Played', personalized: true },
      { id: 'mixed_for_you', title: username ? `Mixed for ${username}` : 'Mixed for you', personalized: true },
      { id: 'made_for_you', title: 'Made for you', personalized: true },
    ];
    return [...personalShelves, ...publicShelves];
  }

  async #fetchMixedSelections(authToken) {
    const data = await this.apiJson(
      '/mixed-selections',
      { variant_ids: '', limit: 15 },
      { authToken },
    ).catch(() => ({ collection: [] }));
    return Array.isArray(data?.collection) ? data.collection : [];
  }

  #extractSelectionItems(selection, limit) {
    const items = Array.isArray(selection?.items?.collection)
      ? selection.items.collection
      : Array.isArray(selection?.collection)
        ? selection.collection
        : [];
    const tracks = [];
    const playlists = [];
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      if (raw.kind === 'track') {
        if (isPublicPlayableTrack(raw)) tracks.push(mapTrack(raw));
      } else if (raw.kind === 'playlist' || raw.kind === 'system-playlist') {
        if ((raw.id || raw.urn) && raw.title) playlists.push(mapPlaylist(raw));
      }
    }
    return {
      tracks: tracks.slice(0, limit),
      playlists: playlists.slice(0, limit),
    };
  }

  async getHomeShelf(shelfId, { limit = 20, authToken = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);

    // Personalized shelves (require authToken)
    if (PERSONAL_SHELF_IDS.has(shelfId)) {
      if (!authToken) {
        const err = new Error('Authentication required for personalized shelf');
        err.status = 401;
        throw err;
      }

      if (shelfId === 'recently_played') {
        const data = await this.apiJson(
          '/me/play-history/tracks',
          { limit: safeLimit, linked_partitioning: 1 },
          { authToken },
        ).catch(() => ({ collection: [] }));
        const seen = new Set();
        const tracks = [];
        for (const entry of Array.isArray(data?.collection) ? data.collection : []) {
          const raw = entry?.track || entry;
          if (!isPublicPlayableTrack(raw)) continue;
          const mapped = mapTrack(raw);
          if (seen.has(mapped.id)) continue;
          seen.add(mapped.id);
          tracks.push(mapped);
          if (tracks.length >= safeLimit) break;
        }
        return {
          shelf: { id: 'recently_played', title: 'Recently Played', personalized: true },
          tracks,
          playlists: [],
        };
      }

      const selections = await this.#fetchMixedSelections(authToken);
      const findSelection = (patterns) =>
        selections.find((sel) => {
          const hay = `${sel?.urn || ''} ${sel?.title || ''} ${sel?.style || ''}`.toLowerCase();
          return patterns.some((p) => hay.includes(p));
        });

      if (shelfId === 'more_of_what_you_like') {
        const match = findSelection(['more-of-what-you-like', 'more of what you like', 'because-you-liked', 'similar']);
        let { tracks, playlists } = match ? this.#extractSelectionItems(match, safeLimit) : { tracks: [], playlists: [] };
        if (tracks.length === 0 && playlists.length === 0) {
          const likes = await this.getLibraryLikes(authToken, { limit: safeLimit }).catch(() => ({ tracks: [] }));
          tracks = likes.tracks;
        }
        return {
          shelf: { id: 'more_of_what_you_like', title: match?.title || 'More of what you like', personalized: true },
          tracks,
          playlists,
        };
      }

      if (shelfId === 'mixed_for_you') {
        const me = await this.getMe(authToken).catch(() => null);
        const match = findSelection(['personalized-mixes', 'mixed-for', 'mixed for', 'mixes']);
        const { tracks, playlists } = match ? this.#extractSelectionItems(match, safeLimit) : { tracks: [], playlists: [] };
        const title = match?.title || (me?.username ? `Mixed for ${me.username}` : 'Mixed for you');
        return {
          shelf: { id: 'mixed_for_you', title, personalized: true },
          tracks,
          playlists,
        };
      }

      if (shelfId === 'made_for_you') {
        const match = findSelection(['made-for', 'made for', 'daily-drops', 'the-upload', 'discover', 'weekly']);
        let { tracks, playlists } = match ? this.#extractSelectionItems(match, safeLimit) : { tracks: [], playlists: [] };
        if (tracks.length === 0 && playlists.length === 0 && selections.length > 0) {
          const fallbackSel = selections.find((s) => Array.isArray(s?.items?.collection) && s.items.collection.length > 0);
          if (fallbackSel) ({ tracks, playlists } = this.#extractSelectionItems(fallbackSel, safeLimit));
        }
        return {
          shelf: { id: 'made_for_you', title: match?.title || 'Made for you', personalized: true },
          tracks,
          playlists,
        };
      }
    }

    const def = HOME_SHELVES.find((s) => s.id === shelfId);
    if (!def) {
      const err = new Error(`Unknown home shelf: ${shelfId}`);
      err.status = 404;
      throw err;
    }
    let tracks = [];
    try {
      const data = await this.apiJson(
        '/charts',
        {
          kind: def.kind,
          genre: def.genre,
          limit: Math.min(safeLimit * 2, 50),
          linked_partitioning: 1,
        },
        { authToken },
      );
      const collection = Array.isArray(data?.collection) ? data.collection : [];
      tracks = collection
        .map((entry) => (entry && typeof entry === 'object' && entry.track ? entry.track : entry))
        .filter(isPublicPlayableTrack)
        .map(mapTrack)
        .slice(0, safeLimit);
    } catch {
      /* fall through to search fallback */
    }
    if (tracks.length === 0 && def.fallbackQuery) {
      const searched = await this.search(def.fallbackQuery, { type: 'tracks', limit: safeLimit, authToken });
      tracks = searched.tracks;
    }
    return {
      shelf: { id: def.id, title: def.title, personalized: def.personalized },
      tracks,
      playlists: [],
    };
  }
}

export const PERSONAL_SHELF_IDS = new Set([
  'more_of_what_you_like',
  'recently_played',
  'mixed_for_you',
  'made_for_you',
]);

export const HOME_SHELVES = Object.freeze([
  {
    id: 'trending',
    title: 'Trending',
    personalized: false,
    kind: 'trending',
    genre: 'soundcloud:genres:all-music',
    fallbackQuery: 'trending remix',
  },
  {
    id: 'top_charts',
    title: 'Top 50',
    personalized: false,
    kind: 'top',
    genre: 'soundcloud:genres:all-music',
    fallbackQuery: 'top hits',
  },
  {
    id: 'electronic',
    title: 'Electronic & Dance',
    personalized: false,
    kind: 'trending',
    genre: 'soundcloud:genres:electronic',
    fallbackQuery: 'electronic house mix',
  },
  {
    id: 'hiphop',
    title: 'Hip-Hop & Rap',
    personalized: false,
    kind: 'trending',
    genre: 'soundcloud:genres:hiphoprap',
    fallbackQuery: 'hip hop beats',
  },
]);
