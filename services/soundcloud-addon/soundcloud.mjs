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

export class SoundCloudClient {
  constructor({ fetchImpl = globalThis.fetch, clientId = '', userAgent = DEFAULT_USER_AGENT } = {}) {
    this.fetchImpl = fetchImpl;
    this.staticClientId = clientId.trim();
    this.cachedClientId = this.staticClientId || null;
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

  async apiJson(pathOrUrl, params = {}, retried = false) {
    const clientId = await this.getClientId(retried);
    const url = new URL(pathOrUrl.startsWith('http') ? pathOrUrl : `${SOUNDCLOUD_API_BASE}${pathOrUrl}`);
    url.searchParams.set('client_id', clientId);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }

    const res = await this.fetchImpl(url.toString(), {
      headers: {
        'User-Agent': this.userAgent,
        Accept: 'application/json',
        Origin: SOUNDCLOUD_WEB_URL,
        Referer: `${SOUNDCLOUD_WEB_URL}/`,
      },
    });

    if ((res.status === 401 || res.status === 403) && !retried) {
      this.cachedClientId = null;
      this.clientIdExpiresAt = 0;
      return this.apiJson(pathOrUrl, params, true);
    }

    if (!res.ok) {
      const err = new Error(`SoundCloud API returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    return res.json();
  }

  async search(query, { type = 'tracks', limit = 20, cursor = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const offset = cursor ? Math.max(Number.parseInt(cursor, 10) || 0, 0) : 0;
    const normalizedType = String(type || 'tracks').toLowerCase();

    const endpoint =
      normalizedType === 'artists'
        ? '/search/users'
        : normalizedType === 'albums'
          ? '/search/albums'
          : normalizedType === 'all'
            ? '/search'
            : '/search/tracks';

    const data = await this.apiJson(endpoint, {
      q: query,
      limit: safeLimit,
      offset,
      linked_partitioning: 1,
    });

    const collection = Array.isArray(data?.collection) ? data.collection : [];
    const tracks = [];
    const artists = [];
    const albums = [];

    for (const item of collection) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind === 'track' || normalizedType === 'tracks') {
        if (isPublicPlayableTrack(item)) tracks.push(mapTrack(item));
      } else if (item.kind === 'user' || normalizedType === 'artists') {
        if (item.id && item.username) artists.push(mapArtist(item));
      } else if (item.kind === 'playlist' || normalizedType === 'albums') {
        if (item.id && item.title) albums.push(mapAlbum(item));
      }
    }

    const nextCursor = data?.next_href ? String(offset + safeLimit) : null;
    return { tracks, artists, albums, playlists: [], nextCursor };
  }

  async getTrack(id) {
    const raw = await this.apiJson(`/tracks/${encodeURIComponent(id)}`);
    if (!raw || !raw.id) {
      const err = new Error('Track not found');
      err.status = 404;
      throw err;
    }
    return { raw, track: mapTrack(raw) };
  }

  async getArtist(id, { limit = 20 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const [user, tracksRes, albumsRes] = await Promise.all([
      this.apiJson(`/users/${encodeURIComponent(id)}`),
      this.apiJson(`/users/${encodeURIComponent(id)}/tracks`, { limit: safeLimit }),
      this.apiJson(`/users/${encodeURIComponent(id)}/albums`, { limit: 20 }).catch(() => ({ collection: [] })),
    ]);

    const topTracks = (Array.isArray(tracksRes?.collection) ? tracksRes.collection : [])
      .filter(isPublicPlayableTrack)
      .map(mapTrack);
    const albums = (Array.isArray(albumsRes?.collection) ? albumsRes.collection : [])
      .filter((a) => a && a.id && a.title)
      .map(mapAlbum);

    return {
      artist: mapArtist(user),
      topTracks,
      albums,
    };
  }

  async getStream(id, { quality = 'HIGH' } = {}) {
    const { raw } = await this.getTrack(id);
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
    const resolved = await this.apiJson(transcoding.url, params);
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

  async getRelated(trackId, { limit = 20 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const data = await this.apiJson(`/tracks/${encodeURIComponent(trackId)}/related`, {
      limit: safeLimit,
    });
    const tracks = (Array.isArray(data?.collection) ? data.collection : [])
      .filter(isPublicPlayableTrack)
      .map(mapTrack);
    return { tracks };
  }

  getHomeShelves() {
    return HOME_SHELVES.map(({ id, title, personalized }) => ({ id, title, personalized }));
  }

  async getHomeShelf(shelfId, { limit = 20 } = {}) {
    const def = HOME_SHELVES.find((s) => s.id === shelfId);
    if (!def) {
      const err = new Error(`Unknown home shelf: ${shelfId}`);
      err.status = 404;
      throw err;
    }
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    let tracks = [];
    try {
      const data = await this.apiJson('/charts', {
        kind: def.kind,
        genre: def.genre,
        limit: Math.min(safeLimit * 2, 50),
        linked_partitioning: 1,
      });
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
      const searched = await this.search(def.fallbackQuery, { type: 'tracks', limit: safeLimit });
      tracks = searched.tracks;
    }
    return {
      shelf: { id: def.id, title: def.title, personalized: def.personalized },
      tracks,
    };
  }
}

export const HOME_SHELVES = Object.freeze([
  {
    id: 'trending',
    title: 'Trending on SoundCloud',
    personalized: false,
    kind: 'trending',
    genre: 'soundcloud:genres:all-music',
    fallbackQuery: 'trending remix',
  },
  {
    id: 'top_charts',
    title: 'SoundCloud Top 50',
    personalized: false,
    kind: 'top',
    genre: 'soundcloud:genres:all-music',
    fallbackQuery: 'top hits',
  },
  {
    id: 'electronic',
    title: 'SoundCloud Electronic & Dance',
    personalized: false,
    kind: 'trending',
    genre: 'soundcloud:genres:electronic',
    fallbackQuery: 'electronic house mix',
  },
  {
    id: 'hiphop',
    title: 'SoundCloud Hip-Hop & Rap',
    personalized: false,
    kind: 'trending',
    genre: 'soundcloud:genres:hiphoprap',
    fallbackQuery: 'hip hop beats',
  },
]);
