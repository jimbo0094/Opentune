// Spotify Web Player API client for OpenTune Add-on Protocol v2.
// Supports user playlists (including Liked Songs), personalized "Made for you" Home shelves,
// and Song Radio recommendations — using the user's own `sp_dc` cookie.
import crypto from 'node:crypto';

const WEB_PLAYER = 'https://open.spotify.com';
const CDN = 'https://open.spotifycdn.com/cdn/build/web-player/';
const PATHFINDER = 'https://api-partner.spotify.com/pathfinder/v2/query';
const CLIENT_TOKEN_URL = 'https://clienttoken.spotify.com/v1/clienttoken';
const SPCLIENT = 'https://spclient.wg.spotify.com';
const API_V1 = 'https://api.spotify.com/v1';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const LIKED_ID = 'liked';
const LIKED_COVER = 'https://misc.scdn.co/liked-songs/liked-songs-640.png';
const WEB_PLAYER_TTL_MS = 12 * 60 * 60_000;
const WEB_PLAYER_PARTIAL_TTL_MS = 30 * 60_000;
const HOME_CACHE_TTL_MS = 5 * 60_000;

export const KNOWN_HASHES = {
  searchTracks: 'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751',
  libraryV3: '390c78e5b951029bad359785e69b07b536a509c581cbcd0aded5e5067f187455',
  fetchPlaylist: '21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf',
  fetchLibraryTracks: '087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240',
  home: '5fb7da7a03ee2776c0670856609cb85a189a3cecc36cc160b91cde79063b9cf1',
  profileAttributes: '53bcb064f6cd18c23f752bc324a791194d20df612d8e1239c735144ab0399ced',
  addToLibrary: '896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148',
  removeFromLibrary: '896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148',
  addToPlaylist: 'b907ad6b088d5bf7680fa81198996d58398c2d55dfcdf59fcc959e0be98a418a',
  removeFromPlaylist: 'b907ad6b088d5bf7680fa81198996d58398c2d55dfcdf59fcc959e0be98a418a',
  canvas: '575138ab27cd5c1b3e54da54d0a7cc8d85485402de26340c2145f0f6bb5e7a9f',
};

export const KNOWN_SECRET = {
  version: 12,
  codes: [107, 81, 49, 57, 67, 93, 87, 81, 69, 67, 40, 93, 48, 50, 46, 91, 94, 113, 41, 47],
};

export const PERSONAL_FORMATS = new Set([
  'daily-mix',
  'discover-weekly',
  'release-radar',
  'on-repeat',
  'repeat-rewind',
  'daylist',
  'artist-mix-reader',
  'topic-mix',
]);

/** Extract the raw `sp_dc` value from a bare token, full Cookie header, or JSON wrapper. */
export function extractSpDc(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      text = String(parsed.sp_dc || parsed.cookie || parsed.token || '').trim();
    } catch {
      /* ignore */
    }
  }
  text = text.replace(/^cookie:\s*/i, '').trim();
  const match = text.match(/(?:^|;\s*)sp_dc=([^;\s]+)/i);
  if (match && match[1]) return match[1].trim();
  // If user pasted just the raw sp_dc value (no '=' or ';')
  if (!text.includes('=') && !text.includes(';') && text.length >= 20) return text;
  return '';
}

export function unescapeJs(body) {
  return String(body || '').replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g,
    (_, esc) => {
      if (esc.startsWith('u') && esc.length > 1) {
        return String.fromCodePoint(Number.parseInt(esc.slice(1).replace(/[{}]/g, ''), 16));
      }
      if (esc.startsWith('x') && esc.length === 3) {
        return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
      }
      switch (esc) {
        case 'n': return '\n';
        case 'r': return '\r';
        case 't': return '\t';
        case 'b': return '\b';
        case 'f': return '\f';
        case 'v': return '\v';
        case '0': return '\0';
        default: return esc;
      }
    },
  );
}

export function secretsIn(script) {
  const out = [];
  const re = /\{secret:(['"])((?:\\.|(?!\1).)*)\1,version:(\d+)\}/g;
  let m;
  while ((m = re.exec(script)) !== null) {
    const raw = unescapeJs(m[2]);
    const codes = Array.from(raw, (ch) => ch.charCodeAt(0));
    out.push({ version: Number(m[3]), codes });
  }
  return out.sort((a, b) => b.version - a.version);
}

export function queryHashIn(script, operation) {
  const re = new RegExp(`["']${operation}["']\\s*,\\s*["'](?:query|mutation)["']\\s*,\\s*["']([0-9a-f]{64})["']`);
  return re.exec(script)?.[1] || null;
}

/** Six-digit SHA-1 TOTP in 30-second steps from Spotify's XOR-obfuscated secret codes. */
export function generateTotp(codes, epochMs = Date.now()) {
  const keyStr = codes.map((c, i) => String(c ^ ((i % 33) + 9))).join('');
  const counter = BigInt(Math.floor(epochMs / 1000 / 30));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter, 0);
  const hash = crypto.createHmac('sha1', Buffer.from(keyStr, 'utf8')).update(buf).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const binary =
    ((hash[offset] & 0x7f) << 24) |
    ((hash[offset + 1] & 0xff) << 16) |
    ((hash[offset + 2] & 0xff) << 8) |
    (hash[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

export function stripHtml(value) {
  if (!value || typeof value !== 'string') return '';
  return value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function largestImage(sources) {
  if (!Array.isArray(sources) || !sources.length) return null;
  const sorted = [...sources]
    .filter((s) => s && typeof s.url === 'string' && s.url)
    .sort((a, b) => (Number(b.width || b.maxWidth || 0) - Number(a.width || a.maxWidth || 0)));
  return sorted[0]?.url || null;
}

export function parseLibraryPlaylists(root) {
  const library = root?.data?.me?.libraryV3;
  const raw = Array.isArray(library?.items) ? library.items : [];
  const items = [];
  for (const entry of raw) {
    const wrapper = entry?.item;
    if (!String(wrapper?.__typename || '').toLowerCase().includes('playlist')) continue;
    const data = wrapper?.data;
    if (data?.__typename !== 'Playlist') continue;
    const uri = String(wrapper?._uri || '');
    const id = uri.includes(':') ? uri.split(':').pop() : '';
    const name = String(data?.name || '').trim();
    if (!id || !name) continue;
    const sources = data?.images?.items?.[0]?.sources;
    items.push({
      id,
      title: name,
      author: String(data?.ownerV2?.data?.name || 'Spotify').trim(),
      authorId: null,
      description: stripHtml(data?.description),
      artworkURL: largestImage(sources),
      trackCount: 0,
      permalinkUrl: `https://open.spotify.com/playlist/${encodeURIComponent(id)}`,
    });
  }
  return {
    items,
    total: Number(library?.totalCount ?? raw.length),
    rawCount: raw.length,
  };
}

export function slugifyShelfTitle(title, index = 0) {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || `shelf_${index + 1}`;
}

export function parseHomeMixes(root) {
  const sections = root?.data?.home?.sectionContainer?.sections?.items;
  if (!Array.isArray(sections)) return [];
  const seen = new Set();
  const out = [];
  for (const section of sections) {
    const entries = section?.sectionItems?.items;
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      const data = item?.content?.data;
      if (data?.__typename !== 'Playlist') continue;
      if (!PERSONAL_FORMATS.has(String(data?.format || ''))) continue;
      const uri = String(data?.uri || item?.uri || '');
      if (!uri.startsWith('spotify:playlist:')) continue;
      const id = uri.split(':').pop();
      const name = String(data?.name || '').trim();
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      const sources = data?.images?.items?.[0]?.sources;
      out.push({
        id,
        title: name,
        author: stripHtml(data?.description) || 'Spotify',
        authorId: null,
        description: stripHtml(data?.description),
        artworkURL: largestImage(sources),
        trackCount: 0,
        permalinkUrl: `https://open.spotify.com/playlist/${encodeURIComponent(id)}`,
      });
    }
  }
  return out;
}

function sortMadeForYouPlaylists(list) {
  const dailyNum = (title) => {
    const m = String(title || '').match(/^daily\s+mix\s+(\d+)$/i);
    return m ? Number(m[1]) : null;
  };
  const priority = (title) => {
    const t = String(title || '').toLowerCase();
    const d = dailyNum(title);
    if (d !== null) return 10 + d; // Daily Mix 1..6 in exact order
    if (t === 'discover weekly') return 1;
    if (t === 'release radar') return 2;
    if (t === 'daylist' || t.startsWith('daylist')) return 3;
    if (t === 'on repeat') return 30;
    if (t === 'repeat rewind') return 31;
    return 100;
  };
  return list
    .map((item, idx) => ({ item, idx, p: priority(item.title) }))
    .sort((a, b) => (a.p !== b.p ? a.p - b.p : a.idx - b.idx))
    .map((x) => x.item);
}

/** Parses all music playlist shelves from Spotify's Pathfinder `home` response. */
export function parseHomeShelves(root) {
  const sections = root?.data?.home?.sectionContainer?.sections?.items;
  if (!Array.isArray(sections)) return [];
  const allPersonalMixes = parseHomeMixes(root);
  const shelves = [];
  const usedIds = new Set();
  let mergedMadeForYou = false;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const title = String(
      section?.data?.title?.transformedLabel ||
        section?.data?.title?.text ||
        '',
    ).trim();
    if (!title) continue;
    // Skip podcast / audiobook / show shelves
    if (/\b(podcast|audiobook|episode|show)s?\b/i.test(title)) continue;

    const entries = section?.sectionItems?.items;
    if (!Array.isArray(entries) || !entries.length) continue;

    let playlists = [];
    const seenPl = new Set();
    for (const item of entries) {
      const data = item?.content?.data;
      if (data?.__typename !== 'Playlist') continue;
      const uri = String(data?.uri || item?.uri || '');
      if (!uri.startsWith('spotify:playlist:')) continue;
      const id = uri.split(':').pop();
      const name = String(data?.name || '').trim();
      if (!id || !name || seenPl.has(id)) continue;
      seenPl.add(id);
      const sources = data?.images?.items?.[0]?.sources;
      playlists.push({
        id,
        title: name,
        author: stripHtml(data?.description) || String(data?.ownerV2?.data?.name || 'Spotify').trim(),
        authorId: null,
        description: stripHtml(data?.description),
        artworkURL: largestImage(sources),
        trackCount: 0,
        permalinkUrl: `https://open.spotify.com/playlist/${encodeURIComponent(id)}`,
      });
    }

    const isMadeForYou = /^made\s+for\b/i.test(title);
    if (isMadeForYou) {
      if (mergedMadeForYou) {
        const existing = shelves.find((s) => s.id === 'made_for_you');
        if (existing && /^made\s+for\s+you$/i.test(existing.title) && !/^made\s+for\s+you$/i.test(title)) {
          existing.title = title;
        }
        continue;
      }
      for (const mix of allPersonalMixes) {
        if (!seenPl.has(mix.id)) {
          seenPl.add(mix.id);
          playlists.push(mix);
        }
      }
      playlists = sortMadeForYouPlaylists(playlists);
      mergedMadeForYou = true;
    }

    if (!playlists.length) continue;
    let id = isMadeForYou ? 'made_for_you' : slugifyShelfTitle(title, shelves.length);
    if (usedIds.has(id)) id = `${id}_${shelves.length + 1}`;
    usedIds.add(id);
    shelves.push({
      id,
      title,
      personalized: true,
      tracks: [],
      playlists,
    });
  }

  if (!mergedMadeForYou && allPersonalMixes.length) {
    shelves.unshift({
      id: 'made_for_you',
      title: 'Made for you',
      personalized: true,
      tracks: [],
      playlists: sortMadeForYouPlaylists(allPersonalMixes),
    });
  }

  return shelves;
}

export function normalizeIsrc(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(clean) ? clean : null;
}

function mapSpotifyTrackData(data) {
  if (!data) return null;
  const uri = String(data.uri || '');
  const id = uri.startsWith('spotify:track:') ? uri.split(':').pop() : String(data.id || '');
  const title = String(data.name || '').trim();
  if (!id || !title) return null;

  const artistsArr = Array.isArray(data.artists?.items)
    ? data.artists.items
    : Array.isArray(data.artists)
      ? data.artists
      : [];
  const artistNames = artistsArr
    .map((a) => String(a?.profile?.name || a?.name || '').trim())
    .filter(Boolean);
  const albumName = String(data.albumOfTrack?.name || data.album?.name || '').trim() || null;
  const coverSources = data.albumOfTrack?.coverArt?.sources || data.album?.images || [];
  const durationMs = Number(
    data.trackDuration?.totalMilliseconds ??
      data.duration?.totalMilliseconds ??
      data.duration_ms ??
      0,
  );
  const explicit =
    data.contentRating?.label === 'EXPLICIT' ||
    Boolean(data.explicit);
  const isrc = normalizeIsrc(data.external_ids?.isrc || data.isrc || null);

  return {
    id,
    title,
    artist: artistNames.join(', ') || 'Unknown Artist',
    artistId: null,
    album: albumName,
    albumId: null,
    duration: durationMs > 0 ? Math.round(durationMs / 1000) : 0,
    artworkURL: largestImage(coverSources),
    permalinkUrl: `https://open.spotify.com/track/${encodeURIComponent(id)}`,
    ...(isrc ? { isrc } : {}),
    explicit,
    playable: true,
    format: 'aac',
  };
}

export function parsePlaylistTracks(root, isLiked = false) {
  if (isLiked) {
    const container = root?.data?.me?.library?.tracks;
    const raw = Array.isArray(container?.items) ? container.items : [];
    const tracks = [];
    for (const entry of raw) {
      const t = mapSpotifyTrackData(entry?.track?.data);
      if (t) tracks.push(t);
    }
    return {
      playlist: {
        id: LIKED_ID,
        title: 'Liked Songs',
        author: 'Spotify',
        authorId: null,
        description: 'Your liked songs on Spotify',
        artworkURL: LIKED_COVER,
        trackCount: Number(container?.totalCount ?? tracks.length),
        permalinkUrl: 'https://open.spotify.com/collection/tracks',
        isSystem: true,
      },
      tracks,
      total: Number(container?.totalCount ?? raw.length),
      rawCount: raw.length,
    };
  }

  const pl = root?.data?.playlistV2;
  const content = pl?.content;
  const raw = Array.isArray(content?.items) ? content.items : [];
  const tracks = [];
  for (const entry of raw) {
    const data = entry?.itemV2?.data;
    if (data?.__typename && data.__typename !== 'Track') continue;
    const t = mapSpotifyTrackData(data);
    if (t) tracks.push(t);
  }
  const uri = String(pl?.uri || '');
  const id = uri.includes(':') ? uri.split(':').pop() : '';
  const sources = pl?.images?.items?.[0]?.sources;
  return {
    playlist: {
      id,
      title: String(pl?.name || 'Spotify Playlist').trim(),
      author: String(pl?.ownerV2?.data?.name || 'Spotify').trim(),
      authorId: null,
      description: stripHtml(pl?.description),
      artworkURL: largestImage(sources),
      trackCount: Number(content?.totalCount ?? tracks.length),
      permalinkUrl: id ? `https://open.spotify.com/playlist/${encodeURIComponent(id)}` : null,
    },
    tracks,
    total: Number(content?.totalCount ?? raw.length),
    rawCount: raw.length,
  };
}

export function parseRadioPlaylistId(root) {
  const items = Array.isArray(root?.mediaItems) ? root.mediaItems : [];
  for (const item of items) {
    const uri = String(item?.uri || '');
    if (uri.startsWith('spotify:playlist:')) {
      const id = uri.split(':').pop() || '';
      if (/^[A-Za-z0-9]{22}$/.test(id)) return id;
    }
  }
  return null;
}

export class SpotifyAddonClient {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || fetch;
    this.deviceId = crypto.randomBytes(16).toString('hex');
    this.webPlayer = null;
    this.accessCache = new Map(); // sp_dc hash -> { token, expiresAt, clientId }
    this.clientTokenCache = null; // { token, expiresAt }
    this.homeCache = new Map(); // sp_dc hash -> { ts, mixes }
    this.isrcCache = new Map(); // Spotify track ID -> ISRC string | null
  }

  _cookieKey(spDc) {
    return crypto.createHash('sha256').update(spDc).digest('hex').slice(0, 24);
  }

  async _fetchText(url) {
    try {
      const res = await this.fetchImpl(url, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) return '';
      return await res.text();
    } catch {
      return '';
    }
  }

  async _readWebPlayer(force = false) {
    const now = Date.now();
    if (!force && this.webPlayer) {
      const ttl = this.webPlayer.complete ? WEB_PLAYER_TTL_MS : WEB_PLAYER_PARTIAL_TTL_MS;
      if (now - this.webPlayer.at < ttl) return this.webPlayer;
    }

    const html = await this._fetchText(`${WEB_PLAYER}/`);
    let clientVersion = null;
    const cfgMatch = html.match(/<script id="appServerConfig" type="text\/plain">([^<]+)<\/script>/);
    if (cfgMatch?.[1]) {
      try {
        const cfg = JSON.parse(Buffer.from(cfgMatch[1], 'base64').toString('utf8'));
        if (typeof cfg?.clientVersion === 'string') clientVersion = cfg.clientVersion;
      } catch {
        /* ignore */
      }
    }

    const bundleUrl = html.match(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/)?.[0];
    const bundle = bundleUrl ? await this._fetchText(bundleUrl) : '';

    let searchChunk = '';
    const chunkId = bundle.match(/(\d+):"xpui-routes-search"/)?.[1];
    if (chunkId) {
      const re = new RegExp(`\\b${chunkId}:"([0-9a-f]{8})"`, 'g');
      let m;
      while ((m = re.exec(bundle)) !== null) {
        searchChunk = await this._fetchText(`${CDN}xpui-routes-search.${m[1]}.js`);
        if (searchChunk) break;
      }
    }

    const secret = secretsIn(bundle)[0] || null;
    const hashes = {};
    let allFound = true;
    for (const [op, fallback] of Object.entries(KNOWN_HASHES)) {
      const live = queryHashIn(bundle, op) || queryHashIn(searchChunk, op);
      if (!live) allFound = false;
      hashes[op] = live || fallback;
    }

    const complete = Boolean(secret && clientVersion && allFound);
    this.webPlayer = {
      clientVersion: clientVersion || '1.2.77.0',
      secret: secret || KNOWN_SECRET,
      hashes,
      complete,
      at: now,
    };
    return this.webPlayer;
  }

  async _accessToken(spDc) {
    const key = this._cookieKey(spDc);
    const cached = this.accessCache.get(key);
    if (cached && Date.now() < cached.expiresAt - 30_000) return cached;

    for (const force of [false, true]) {
      const player = await this._readWebPlayer(force);
      const code = generateTotp(player.secret.codes, Date.now());
      const url = new URL(`${WEB_PLAYER}/api/token`);
      url.searchParams.set('reason', 'init');
      url.searchParams.set('productType', 'web-player');
      url.searchParams.set('totp', code);
      url.searchParams.set('totpServer', code);
      url.searchParams.set('totpVer', String(player.secret.version));

      const res = await this.fetchImpl(url.toString(), {
        headers: {
          Cookie: `sp_dc=${spDc}`,
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          Referer: `${WEB_PLAYER}/`,
        },
      });
      const body = await res.json().catch(() => null);
      if (body?.totpVerExpired && !force) continue;
      if (res.status === 401 || body?.isAnonymous === true) {
        this.accessCache.delete(key);
        throw Object.assign(new Error('Spotify sign-in expired or invalid sp_dc cookie'), { status: 401 });
      }
      if (typeof body?.accessToken === 'string' && body.accessToken) {
        const entry = {
          token: body.accessToken,
          expiresAt: Number(body.accessTokenExpirationTimestampMs || Date.now() + 3_600_000),
          clientId: typeof body.clientId === 'string' ? body.clientId : null,
        };
        this.accessCache.set(key, entry);
        return entry;
      }
    }
    throw Object.assign(new Error('Spotify did not return an access token'), { status: 502 });
  }

  async _clientToken(bearer, player) {
    if (this.clientTokenCache && Date.now() < this.clientTokenCache.expiresAt - 30_000) {
      return this.clientTokenCache.token;
    }
    if (!bearer.clientId) return null;
    try {
      const res = await this.fetchImpl(CLIENT_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify({
          client_data: {
            client_version: player.clientVersion,
            client_id: bearer.clientId,
            js_sdk_data: {
              device_brand: 'unknown',
              device_model: 'unknown',
              os: 'windows',
              os_version: 'unknown',
              device_id: this.deviceId,
              device_type: 'computer',
            },
          },
        }),
      });
      const root = await res.json().catch(() => null);
      if (root?.response_type !== 'RESPONSE_GRANTED_TOKEN_RESPONSE') return null;
      const token = root?.granted_token?.token;
      const secs = Number(root?.granted_token?.expires_after_seconds || 3600);
      if (typeof token === 'string' && token) {
        this.clientTokenCache = { token, expiresAt: Date.now() + secs * 1000 };
        return token;
      }
    } catch {
      /* best effort */
    }
    return null;
  }

  async _query(operation, spDc, variables, retried = false) {
    const player = await this._readWebPlayer(false);
    const bearer = await this._accessToken(spDc);
    const clientToken = await this._clientToken(bearer, player);
    const hash = player.hashes[operation] || KNOWN_HASHES[operation];
    if (!hash) throw Object.assign(new Error(`Unknown Spotify operation: ${operation}`), { status: 500 });

    const headers = {
      Authorization: `Bearer ${bearer.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'App-Platform': 'WebPlayer',
      Origin: WEB_PLAYER,
      Referer: `${WEB_PLAYER}/`,
      'User-Agent': USER_AGENT,
    };
    if (clientToken) headers['Client-Token'] = clientToken;

    const res = await this.fetchImpl(PATHFINDER, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationName: operation,
        variables,
        extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
      }),
    });
    if (res.status === 401 && !retried) {
      this.accessCache.delete(this._cookieKey(spDc));
      this.clientTokenCache = null;
      return this._query(operation, spDc, variables, true);
    }
    const root = await res.json().catch(() => null);
    const errors = Array.isArray(root?.errors) ? root.errors.map((e) => String(e?.message || '')) : [];
    if (errors.some((m) => /PersistedQueryNotFound/i.test(m)) && !retried) {
      await this._readWebPlayer(true);
      return this._query(operation, spDc, variables, true);
    }
    if (!res.ok || !root) {
      throw Object.assign(new Error(`Spotify ${operation} returned HTTP ${res.status}`), {
        status: res.status === 401 || res.status === 403 ? res.status : 502,
      });
    }
    if (errors.length > 0 && !root.data) {
      throw Object.assign(new Error(`Spotify ${operation}: ${errors.join('; ')}`), { status: 502 });
    }
    return root;
  }

  async _spGet(url, spDc, retried = false) {
    const player = await this._readWebPlayer(false);
    const bearer = await this._accessToken(spDc);
    const clientToken = await this._clientToken(bearer, player);
    const headers = {
      Authorization: `Bearer ${bearer.token}`,
      Accept: 'application/json',
      'App-Platform': 'WebPlayer',
      Origin: WEB_PLAYER,
      Referer: `${WEB_PLAYER}/`,
      'User-Agent': USER_AGENT,
    };
    if (clientToken) headers['Client-Token'] = clientToken;

    const res = await this.fetchImpl(url, { headers });
    if (res.status === 401 && !retried) {
      this.accessCache.delete(this._cookieKey(spDc));
      this.clientTokenCache = null;
      return this._spGet(url, spDc, true);
    }
    if (!res.ok) {
      throw Object.assign(new Error(`Spotify API returned HTTP ${res.status}`), {
        status: res.status === 401 || res.status === 403 ? res.status : 502,
      });
    }
    return await res.json();
  }

  async _spPost(url, spDc, body, retried = false) {
    const player = await this._readWebPlayer(false);
    const bearer = await this._accessToken(spDc);
    const clientToken = await this._clientToken(bearer, player);
    const headers = {
      Authorization: `Bearer ${bearer.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'App-Platform': 'WebPlayer',
      Origin: WEB_PLAYER,
      Referer: `${WEB_PLAYER}/`,
      'User-Agent': USER_AGENT,
    };
    if (clientToken) headers['Client-Token'] = clientToken;

    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (res.status === 401 && !retried) {
      this.accessCache.delete(this._cookieKey(spDc));
      this.clientTokenCache = null;
      return this._spPost(url, spDc, body, true);
    }
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = parsed?.error?.message || parsed?.message || text.slice(0, 200).trim();
      const msg = detail ? `Spotify spclient HTTP ${res.status}: ${detail}` : `Spotify spclient returned HTTP ${res.status}`;
      throw Object.assign(new Error(msg), {
        status: res.status === 401 || res.status === 403 ? res.status : 502,
      });
    }
    return parsed;
  }

  _requireSpDc(authToken) {
    const spDc = extractSpDc(authToken);
    if (!spDc) {
      throw Object.assign(new Error('Spotify sign-in required (sp_dc cookie)'), { status: 401 });
    }
    return spDc;
  }

  async getMe(authToken) {
    const spDc = extractSpDc(authToken);
    if (!spDc) return null;
    try {
      const bearer = await this._accessToken(spDc);

      // 1. Pathfinder profileAttributes (uses the exact web-player token & client-token)
      try {
        const root = await this._query('profileAttributes', spDc, {});
        const profile = root?.data?.me?.profile;
        const name = String(profile?.name || profile?.username || '').trim();
        if (name) {
          return {
            id: String(profile?.username || profile?.uri?.split(':').pop() || name),
            name,
            avatarUrl: largestImage(profile?.avatar?.sources),
          };
        }
      } catch {
        /* fall through to /v1/me */
      }

      // 2. Web API /v1/me fallback
      const res = await this.fetchImpl(`${API_V1}/me`, {
        headers: {
          Authorization: `Bearer ${bearer.token}`,
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
        },
      });
      if (res.ok) {
        const me = await res.json();
        const name = String(me?.display_name || me?.id || '').trim();
        if (name) {
          return {
            id: String(me?.id || name),
            name,
            avatarUrl: largestImage(me?.images),
          };
        }
      }

      // Token succeeded even if profile endpoints were unavailable
      return { id: 'spotify-user', name: 'Spotify', avatarUrl: null };
    } catch {
      return null;
    }
  }

  async getLibraryPlaylists(limit = 50, authToken = '') {
    const spDc = this._requireSpDc(authToken);
    const max = Math.max(1, Math.min(200, Number(limit) || 50));
    const playlists = [
      {
        id: LIKED_ID,
        title: 'Liked Songs',
        author: 'Spotify',
        authorId: null,
        description: 'Your liked songs on Spotify',
        artworkURL: LIKED_COVER,
        trackCount: 0,
        permalinkUrl: 'https://open.spotify.com/collection/tracks',
        isSystem: true,
      },
    ];
    let offset = 0;
    while (playlists.length < max) {
      const root = await this._query('libraryV3', spDc, {
        filters: ['Playlists'],
        order: null,
        textFilter: '',
        features: ['LIKED_SONGS', 'YOUR_EPISODES_V2', 'PRERELEASES', 'EVENTS'],
        limit: 50,
        offset,
        flatten: true,
        expandedFolders: [],
        folderUri: null,
        includeFoldersWhenFlattening: false,
      });
      const page = parseLibraryPlaylists(root);
      for (const pl of page.items) {
        if (!playlists.some((p) => p.id === pl.id)) playlists.push(pl);
      }
      offset += page.rawCount;
      if (page.rawCount === 0 || offset >= page.total) break;
    }
    return { playlists: playlists.slice(0, max) };
  }

  async _enrichTracksWithIsrc(spDc, tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) return tracks;
    const missingIds = [];
    const seenMissing = new Set();
    for (const track of tracks) {
      if (!track || track.isrc) continue;
      const id = String(track.id || '').trim();
      if (!/^[A-Za-z0-9]{22}$/.test(id)) continue;
      if (this.isrcCache.has(id)) {
        const cached = this.isrcCache.get(id);
        if (cached) track.isrc = cached;
        continue;
      }
      if (!seenMissing.has(id)) {
        seenMissing.add(id);
        missingIds.push(id);
      }
    }

    if (missingIds.length > 0) {
      // Spotify Web API GET /v1/tracks accepts up to 50 IDs per call.
      const chunks = [];
      for (let i = 0; i < missingIds.length; i += 50) {
        chunks.push(missingIds.slice(i, i + 50));
      }
      const maxConcurrent = 3;
      for (let i = 0; i < chunks.length; i += maxConcurrent) {
        const batch = chunks.slice(i, i + maxConcurrent);
        await Promise.all(
          batch.map(async (ids) => {
            try {
              const data = await this._apiRequest('GET', `/tracks?ids=${encodeURIComponent(ids.join(','))}`, spDc);
              const items = Array.isArray(data?.tracks) ? data.tracks : [];
              for (let j = 0; j < ids.length; j++) {
                const reqId = ids[j];
                const item = items[j];
                const itemId = String(item?.id || reqId);
                const isrc = normalizeIsrc(item?.external_ids?.isrc || null);
                if (this.isrcCache.size >= 5000) {
                  const firstKey = this.isrcCache.keys().next().value;
                  if (firstKey !== undefined) this.isrcCache.delete(firstKey);
                }
                this.isrcCache.set(reqId, isrc);
                if (itemId && itemId !== reqId) this.isrcCache.set(itemId, isrc);
              }
            } catch {
              // Non-fatal: playlists and radio must still load even if /v1/tracks is rate-limited
            }
          }),
        );
      }
      for (const track of tracks) {
        if (!track || track.isrc) continue;
        const cached = this.isrcCache.get(String(track.id || '').trim());
        if (cached) track.isrc = cached;
      }
    }

    return tracks;
  }

  async getPlaylist(playlistId, limit = 100, authToken = '') {
    const spDc = this._requireSpDc(authToken);
    const isLiked = playlistId === LIKED_ID || playlistId === 'likes';
    const max = Math.max(1, Math.min(500, Number(limit) || 100));
    const allTracks = [];
    let playlistMeta = null;
    let offset = 0;

    while (allTracks.length < max) {
      const pageLimit = Math.min(100, max - allTracks.length);
      const root = isLiked
        ? await this._query('fetchLibraryTracks', spDc, { offset, limit: pageLimit })
        : await this._query('fetchPlaylist', spDc, {
            uri: `spotify:playlist:${playlistId}`,
            offset,
            limit: pageLimit,
            enableWatchFeedEntrypoint: false,
          });
      const parsed = parsePlaylistTracks(root, isLiked);
      if (!playlistMeta) playlistMeta = parsed.playlist;
      allTracks.push(...parsed.tracks);
      offset += parsed.rawCount;
      if (parsed.rawCount === 0 || offset >= parsed.total) break;
    }

    const tracks = allTracks.slice(0, max);
    await this._enrichTracksWithIsrc(spDc, tracks);

    return {
      playlist: playlistMeta || {
        id: playlistId,
        title: isLiked ? 'Liked Songs' : 'Spotify Playlist',
        author: 'Spotify',
        artworkURL: isLiked ? LIKED_COVER : null,
        trackCount: tracks.length,
      },
      tracks,
    };
  }

  async _loadHomeShelves(spDc) {
    const key = this._cookieKey(spDc);
    const now = Date.now();
    const cached = this.homeCache.get(key);
    if (cached && now - cached.ts < HOME_CACHE_TTL_MS) return cached.shelves;

    const root = await this._query('home', spDc, {
      homeEndUserIntegration: 'INTEGRATION_WEB_PLAYER',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      sp_t: '',
      facet: '',
      sectionItemsLimit: 30,
      includeHomeChapterVideoCards: false,
      includeEpisodeContentRatingsV2: false,
    });
    let shelves = parseHomeShelves(root);
    if (!shelves.length) {
      const mixes = parseHomeMixes(root);
      if (mixes.length) {
        shelves = [{ id: 'made_for_you', title: 'Made for you', personalized: true, tracks: [], playlists: mixes }];
      }
    }
    this.homeCache.set(key, { ts: now, shelves });
    return shelves;
  }

  async getHomeShelves(authToken = '') {
    const spDc = extractSpDc(authToken);
    if (!spDc) return { shelves: [] };
    try {
      const shelves = await this._loadHomeShelves(spDc);
      return {
        shelves: shelves.map(({ id, title, personalized }) => ({ id, title, personalized })),
      };
    } catch {
      return { shelves: [] };
    }
  }

  async getHomeShelf(shelfId, limit = 20, authToken = '') {
    const spDc = extractSpDc(authToken);
    if (!spDc) return null;
    const shelves = await this._loadHomeShelves(spDc);
    const found = shelves.find((s) => s.id === shelfId);
    if (!found) return null;
    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    return {
      shelf: { id: found.id, title: found.title, personalized: found.personalized },
      tracks: found.tracks.slice(0, max),
      playlists: found.playlists.slice(0, max),
    };
  }

  async _findTrackUri(spDc, title, artist, durationSec = 0) {
    const searchTerm = `${String(title || '').trim()} ${String(artist || '').trim()}`.trim();
    if (!searchTerm) return null;
    const root = await this._query('searchTracks', spDc, {
      searchTerm,
      offset: 0,
      limit: 10,
      numberOfTopResults: 5,
      includeAudiobooks: false,
      includePreReleases: false,
      includeAuthors: false,
    });
    const items = root?.data?.searchV2?.tracksV2?.items;
    if (!Array.isArray(items) || !items.length) return null;
    const candidates = items
      .map((entry) => {
        const d = entry?.item?.data;
        if (!d?.uri) return null;
        const dur = Math.round(Number(d?.duration?.totalMilliseconds || 0) / 1000);
        return { uri: String(d.uri), duration: dur };
      })
      .filter(Boolean);
    if (!candidates.length) return null;
    if (durationSec > 0) {
      const close = candidates.find((c) => c.duration > 0 && Math.abs(c.duration - durationSec) <= 5);
      if (close) return close.uri;
    }
    return candidates[0].uri;
  }

  async getRelated(trackId, { title = '', artist = '', duration = 0, limit = 20, authToken = '' } = {}) {
    const spDc = this._requireSpDc(authToken);
    let seedUri = null;
    if (trackId && /^[A-Za-z0-9]{22}$/.test(String(trackId))) {
      seedUri = `spotify:track:${trackId}`;
    } else if (title || artist) {
      seedUri = await this._findTrackUri(spDc, title, artist, Number(duration) || 0);
    }
    if (!seedUri) return { tracks: [] };

    const seedId = seedUri.split(':').pop();
    const radioRoot = await this._spGet(
      `${SPCLIENT}/inspiredby-mix/v2/seed_to_playlist/${encodeURIComponent(seedUri)}?response-format=json`,
      spDc,
    );
    const radioPlaylistId = parseRadioPlaylistId(radioRoot);
    if (!radioPlaylistId) return { tracks: [] };

    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    const { tracks } = await this.getPlaylist(radioPlaylistId, max + 2, authToken);
    return {
      tracks: tracks.filter((t) => t.id !== seedId).slice(0, max),
    };
  }

  async getCanvas(trackId, { title = '', artist = '', duration = 0, authToken = '' } = {}) {
    const spDc = this._requireSpDc(authToken);
    let trackUri = null;
    if (trackId && /^[A-Za-z0-9]{22}$/.test(String(trackId))) {
      trackUri = `spotify:track:${trackId}`;
    } else if (title || artist) {
      trackUri = await this._findTrackUri(spDc, title, artist, Number(duration) || 0);
    }
    if (!trackUri) return { url: null };
    try {
      const root = await this._query('canvas', spDc, { trackUri });
      const rawUrl = root?.data?.trackUnion?.canvas?.url;
      if (typeof rawUrl === 'string' && /^https:\/\//i.test(rawUrl)) {
        return { url: rawUrl };
      }
    } catch {
      /* track has no canvas or query failed */
    }
    return { url: null };
  }

  async _apiRequest(method, path, spDc, body = null, retried = false) {
    const bearer = await this._accessToken(spDc);
    const headers = {
      Authorization: `Bearer ${bearer.token}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (body !== null) headers['Content-Type'] = 'application/json';
    const res = await this.fetchImpl(`${API_V1}${path}`, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
    });
    if (res.status === 401 && !retried) {
      this.accessCache.delete(this._cookieKey(spDc));
      return this._apiRequest(method, path, spDc, body, true);
    }
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const msg = parsed?.error?.message || `Spotify API returned HTTP ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status === 401 || res.status === 403 ? res.status : 502 });
    }
    return parsed;
  }

  async _resolveTrackUris(spDc, trackIds = [], { title = '', artist = '', duration = 0 } = {}) {
    const uris = [];
    for (const raw of Array.isArray(trackIds) ? trackIds : [trackIds]) {
      const s = String(raw || '').trim();
      if (!s) continue;
      if (s.startsWith('spotify:track:')) {
        uris.push(s);
      } else if (/^[A-Za-z0-9]{22}$/.test(s)) {
        uris.push(`spotify:track:${s}`);
      } else if (title || artist) {
        const matched = await this._findTrackUri(spDc, title, artist, Number(duration) || 0);
        if (matched) uris.push(matched);
      }
    }
    return [...new Set(uris)];
  }

  async createPlaylist({ title, description = '', trackIds = [], hint = {}, authToken = '' }) {
    const spDc = this._requireSpDc(authToken);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw Object.assign(new Error('Playlist title is required'), { status: 400 });
    const me = await this.getMe(authToken);
    if (!me?.id || me.id === 'spotify-user') {
      throw Object.assign(new Error('Could not determine Spotify user ID'), { status: 502 });
    }

    const uris = await this._resolveTrackUris(spDc, trackIds, hint);
    const ts = String(Date.now());
    const ops = [
      {
        kind: 'UPDATE_LIST_ATTRIBUTES',
        updateListAttributes: {
          newAttributes: {
            values: {
              name: cleanTitle,
              ...(description ? { description: String(description) } : {}),
            },
          },
        },
      },
    ];
    if (uris.length > 0) {
      ops.push({
        kind: 'ADD',
        add: {
          addLast: true,
          items: uris.map((uri) => ({
            uri,
            attributes: { timestamp: ts },
          })),
        },
      });
    }

    const created = await this._spPost(`${SPCLIENT}/playlist/v2/playlist`, spDc, { ops });
    const playlistUri = String(created?.uri || '').trim();
    const playlistId = playlistUri.includes(':') ? playlistUri.split(':').pop() || '' : playlistUri;
    if (!playlistId) throw Object.assign(new Error('Spotify did not return a playlist URI'), { status: 502 });

    // Add the new playlist to the user's rootlist so it appears in Your Library
    await this._spPost(
      `${SPCLIENT}/playlist/v2/user/${encodeURIComponent(me.id)}/rootlist/changes`,
      spDc,
      {
        deltas: [
          {
            ops: [
              {
                kind: 'ADD',
                add: {
                  addFirst: true,
                  items: [
                    {
                      uri: `spotify:playlist:${playlistId}`,
                      attributes: { timestamp: ts, formatAttributes: [], availableSignals: [] },
                    },
                  ],
                },
              },
            ],
            info: { source: { client: 'WEBPLAYER' } },
          },
        ],
        wantResultingRevisions: false,
        wantSyncResult: false,
        nonces: [],
      },
    );

    return {
      playlist: {
        id: playlistId,
        title: cleanTitle,
        author: me.name || 'Spotify',
        authorId: me.id,
        description: String(description || ''),
        artworkURL: null,
        trackCount: uris.length,
        permalinkUrl: `https://open.spotify.com/playlist/${encodeURIComponent(playlistId)}`,
      },
    };
  }

  async addTracksToPlaylist(playlistId, trackIds, authToken = '', hint = {}) {
    const spDc = this._requireSpDc(authToken);
    const cleanId = String(playlistId || '').trim();
    if (!cleanId) throw Object.assign(new Error('playlistId required'), { status: 400 });
    const uris = await this._resolveTrackUris(spDc, trackIds, hint);
    if (!uris.length) throw Object.assign(new Error('Could not find matching Spotify track'), { status: 404 });

    if (cleanId === LIKED_ID || cleanId === 'likes') {
      await this._query('addToLibrary', spDc, { libraryItemUris: uris, interactionId: null });
      return { ok: true, added: uris.length };
    }

    try {
      await this._query('addToPlaylist', spDc, {
        playlistUri: `spotify:playlist:${cleanId}`,
        playlistItemUris: uris,
        newPosition: { moveType: 'BOTTOM_OF_PLAYLIST', fromUid: null },
        interactionId: null,
      });
    } catch {
      const ts = String(Date.now());
      await this._spPost(`${SPCLIENT}/playlist/v2/playlist/${encodeURIComponent(cleanId)}/changes`, spDc, {
        deltas: [
          {
            ops: [
              {
                kind: 'ADD',
                add: {
                  addLast: true,
                  items: uris.map((uri) => ({
                    uri,
                    attributes: { timestamp: ts, formatAttributes: [], availableSignals: [] },
                  })),
                },
              },
            ],
            info: { source: { client: 'WEBPLAYER' } },
          },
        ],
        wantResultingRevisions: false,
        wantSyncResult: false,
        nonces: [],
      });
    }
    return { ok: true, added: uris.length };
  }

  async removeTrackFromPlaylist(playlistId, trackId, authToken = '') {
    const spDc = this._requireSpDc(authToken);
    const cleanId = String(playlistId || '').trim();
    const uris = await this._resolveTrackUris(spDc, [trackId]);
    if (!cleanId || !uris.length) throw Object.assign(new Error('playlistId and trackId required'), { status: 400 });

    if (cleanId === LIKED_ID || cleanId === 'likes') {
      await this._query('removeFromLibrary', spDc, { libraryItemUris: uris, interactionId: null });
      return { ok: true, removed: true };
    }
    await this._spPost(`${SPCLIENT}/playlist/v2/playlist/${encodeURIComponent(cleanId)}/changes`, spDc, {
      deltas: [
        {
          ops: [
            {
              kind: 'REM',
              rem: {
                itemsAsKey: true,
                items: uris.map((uri) => ({ uri })),
              },
            },
          ],
          info: { source: { client: 'WEBPLAYER' } },
        },
      ],
      wantResultingRevisions: false,
      wantSyncResult: false,
      nonces: [],
    });
    return { ok: true, removed: true };
  }

  async deletePlaylist(playlistId, authToken = '') {
    const spDc = this._requireSpDc(authToken);
    const cleanId = String(playlistId || '').trim();
    if (!cleanId || cleanId === LIKED_ID || cleanId === 'likes') {
      throw Object.assign(new Error('Cannot delete this playlist'), { status: 400 });
    }
    const me = await this.getMe(authToken);
    if (!me?.id || me.id === 'spotify-user') {
      throw Object.assign(new Error('Could not determine Spotify user ID'), { status: 502 });
    }
    await this._spPost(
      `${SPCLIENT}/playlist/v2/user/${encodeURIComponent(me.id)}/rootlist/changes`,
      spDc,
      {
        deltas: [
          {
            ops: [
              {
                kind: 'REM',
                rem: {
                  itemsAsKey: true,
                  items: [{ uri: `spotify:playlist:${cleanId}` }],
                },
              },
            ],
            info: { source: { client: 'WEBPLAYER' } },
          },
        ],
        wantResultingRevisions: false,
        wantSyncResult: false,
        nonces: [],
      },
    );
    return { ok: true, deleted: true };
  }

  async setTrackLiked(trackId, liked, authToken = '') {
    const spDc = this._requireSpDc(authToken);
    const uris = await this._resolveTrackUris(spDc, [trackId]);
    if (!uris.length) throw Object.assign(new Error('Valid Spotify trackId required'), { status: 400 });
    await this._query(liked ? 'addToLibrary' : 'removeFromLibrary', spDc, {
      libraryItemUris: uris,
      interactionId: null,
    });
    return { ok: true, liked: Boolean(liked) };
  }
}
