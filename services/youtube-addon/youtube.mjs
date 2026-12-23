import crypto from 'node:crypto';
import vm from 'node:vm';
import { Innertube, Platform, YTMusic } from 'youtubei.js';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SESSION_TTL_MS = 20 * 60 * 1000;
const MAX_SESSIONS = 32;
const HOME_CACHE_TTL_MS = 5 * 60 * 1000;

let evalConfigured = false;
export function ensureSafeVmEval() {
  if (evalConfigured) return;
  evalConfigured = true;
  Platform.shim.eval = async (data) => {
    const ctx = vm.createContext(Object.create(null));
    return vm.runInContext(`(() => {\n${data.output}\n})()`, ctx, {
      timeout: 250,
      filename: 'yt-player.vm.js',
    });
  };
}

/**
 * Parse X-OpenTune-Addon-Auth into a normalized YouTube cookie string.
 * Accepts raw cookie header, "Cookie: ..." prefix, or JSON { cookie, pageId }.
 */
export function normalizeCookie(rawAuth) {
  if (!rawAuth || typeof rawAuth !== 'string') return { cookie: '', pageId: '' };
  const trimmed = rawAuth.trim();
  if (!trimmed) return { cookie: '', pageId: '' };

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const cookie = String(parsed.cookie || parsed.token || parsed.raw || '').trim();
      const pageId = String(parsed.pageId || '').trim();
      return { cookie: cookie.replace(/^cookie:\s*/i, '').trim(), pageId };
    } catch {
      /* fall through */
    }
  }
  let cookie = trimmed.replace(/^cookie:\s*/i, '').trim();
  cookie = ensureSapisidInCookie(cookie);
  return { cookie, pageId: '' };
}

export function parseCookieMap(cookie) {
  const map = new Map();
  for (const part of String(cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) map.set(k, v);
  }
  return map;
}

/**
 * youtubei.js looks specifically for SAPISID to compute SAPISIDHASH.
 * If a WebView capture only kept __Secure-3PAPISID or __Secure-1PAPISID,
 * mirror it as SAPISID so Innertube auth always succeeds.
 */
export function ensureSapisidInCookie(cookie) {
  if (!cookie) return '';
  const map = parseCookieMap(cookie);
  if (!map.has('SAPISID')) {
    const alt = map.get('__Secure-3PAPISID') || map.get('__Secure-1PAPISID');
    if (alt) return `SAPISID=${alt}; ${cookie}`;
  }
  return cookie;
}

export function buildSapisidAuthorization(cookie, origin = 'https://music.youtube.com') {
  const map = parseCookieMap(cookie);
  const ts = Math.floor(Date.now() / 1000);
  const hash = (val) => crypto.createHash('sha1').update(`${ts} ${val} ${origin}`).digest('hex');
  const parts = [];
  const sapisid = map.get('SAPISID') || map.get('__Secure-3PAPISID');
  const p1 = map.get('__Secure-1PAPISID');
  const p3 = map.get('__Secure-3PAPISID') || sapisid;
  if (sapisid) parts.push(`SAPISIDHASH ${ts}_${hash(sapisid)}`);
  if (p1) parts.push(`SAPISID1PHASH ${ts}_${hash(p1)}`);
  if (p3) parts.push(`SAPISID3PHASH ${ts}_${hash(p3)}`);
  return parts.join(' ');
}

export function hasYouTubeSessionCookie(cookie) {
  if (!cookie) return false;
  return /(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID|__Secure-1PAPISID)=[^;\s]+/.test(cookie);
}

export function upscaleYouTubeArtwork(url) {
  if (!url || typeof url !== 'string') return null;
  const clean = url.startsWith('//') ? `https:${url}` : url;
  if (clean.includes('lh3.googleusercontent.com') || clean.includes('yt3.ggpht.com')) {
    return clean.replace(/=w\d+-h\d+[^&?\s]*/i, '=w544-h544-l90-rj').replace(/=s\d+[^&?\s]*/i, '=s544-c-k-c0x00ffffff-no-rj');
  }
  return clean;
}

export function pickBestThumbnail(thumbs) {
  if (!thumbs) return null;
  if (typeof thumbs === 'string') return upscaleYouTubeArtwork(thumbs);
  const arr = Array.isArray(thumbs) ? thumbs : Array.isArray(thumbs?.contents) ? thumbs.contents : [];
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => (Number(b?.width) || 0) - (Number(a?.width) || 0));
  return upscaleYouTubeArtwork(sorted[0]?.url || null);
}

export function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.toString === 'function' && node.text !== undefined) return String(node.text || '');
  if (Array.isArray(node.runs)) return node.runs.map((r) => r?.text || '').join('');
  if (typeof node.text === 'string') return node.text;
  return '';
}

export function slugifyShelfTitle(title, index = 0) {
  const base = String(title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return base || `shelf_${index + 1}`;
}

export function parseDurationSeconds(item) {
  if (typeof item?.duration?.seconds === 'number') return item.duration.seconds;
  if (typeof item?.duration_seconds === 'number') return item.duration_seconds;
  if (typeof item?.length_seconds === 'number') return item.length_seconds;
  const text = textOf(item?.duration) || (typeof item?.duration === 'string' ? item.duration : '');
  if (!text) return 0;
  const parts = text.split(':').map((n) => Number.parseInt(n, 10)).filter((n) => Number.isFinite(n));
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

export function codecFromMime(mimeType = '') {
  const lower = String(mimeType).toLowerCase();
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('mp4a') || lower.includes('aac')) return 'aac';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  if (lower.includes('flac')) return 'flac';
  if (lower.includes('webm')) return 'opus';
  return 'aac';
}

/**
 * Pick the best non-DRM audio format from YouTube streaming_data formats.
 */
export function pickBestAudioFormat(formats, quality = 'HIGH') {
  const audioOnly = (formats || []).filter(
    (f) => f && f.has_audio && !f.has_video && !f.is_drm && (f.url || f.signature_cipher || f.cipher),
  );
  const muxedFallback = (formats || []).filter(
    (f) => f && f.has_audio && !f.is_drm && (f.url || f.signature_cipher || f.cipher),
  );
  const pool = audioOnly.length ? audioOnly : muxedFallback;
  if (!pool.length) return null;

  const q = String(quality || 'HIGH').toUpperCase();
  const score = (f) => {
    const mime = String(f.mime_type || '').toLowerCase();
    const isOpus = mime.includes('opus') || mime.includes('webm');
    const isAac = mime.includes('mp4a') || mime.includes('mp4');
    const br = Number(f.bitrate || f.average_bitrate || 0);
    if (q === 'LOW') return -br;
    if (q === 'OPUS') return (isOpus ? 10_000_000 : 0) + br;
    if (q === 'AAC') return (isAac ? 10_000_000 : 0) + br;
    // HIGH: prefer MP4/AAC slightly for universal iOS Safari + Android compatibility, else highest bitrate
    return (isAac ? 500_000 : isOpus ? 400_000 : 0) + br;
  };
  return [...pool].sort((a, b) => score(b) - score(a))[0] || null;
}

/**
 * Pick the best non-DRM widescreen video format (<= maxHeight) plus paired audio format.
 * Returns null if the video appears to be a square static art-track (aspect ratio < 1.2).
 */
export function pickBestVideoFormats(formats, maxHeight = 1080) {
  const limit = Math.max(240, Math.min(2160, Number(maxHeight) || 1080));
  const videoCandidates = (formats || []).filter(
    (f) =>
      f &&
      f.has_video &&
      !f.is_drm &&
      (f.url || f.signature_cipher || f.cipher) &&
      (Number(f.height) || 0) > 0 &&
      (Number(f.height) || 0) <= limit,
  );
  if (!videoCandidates.length) return null;

  // Reject square art-tracks (YouTube Music auto-generated topic videos are 1:1)
  const widescreen = videoCandidates.filter((f) => {
    const w = Number(f.width) || 0;
    const h = Number(f.height) || 0;
    return h > 0 && w / h >= 1.2;
  });
  if (!widescreen.length) return null;

  // Prefer H.264 (avc1) for hardware decoding on Android TV, then VP9; highest height then bitrate
  const videoScore = (f) => {
    const mime = String(f.mime_type || '').toLowerCase();
    const codecBonus = mime.includes('avc1') ? 2_000_000 : mime.includes('vp9') ? 1_000_000 : 0;
    const heightScore = (Number(f.height) || 0) * 1000;
    const br = Math.min(999, Math.floor((Number(f.bitrate) || 0) / 10_000));
    return heightScore + codecBonus + br;
  };

  const bestVideo = [...widescreen].sort((a, b) => videoScore(b) - videoScore(a))[0];
  if (!bestVideo) return null;

  if (bestVideo.has_audio) {
    return { video: bestVideo, audio: null };
  }

  const bestAudio = pickBestAudioFormat(formats, 'AAC') || pickBestAudioFormat(formats, 'HIGH');
  if (!bestAudio) return null;
  return { video: bestVideo, audio: bestAudio };
}

export function mapTrackNode(item) {
  if (!item) return null;
  const id = item.id || item.video_id || item.videoId || item.endpoint?.payload?.videoId;
  if (!id || typeof id !== 'string') return null;

  const artistsArr = Array.isArray(item.artists)
    ? item.artists
    : Array.isArray(item.author)
      ? item.author
      : item.author
        ? [item.author]
        : [];
  const artistNames = artistsArr
    .map((a) => (typeof a === 'string' ? a : a?.name || textOf(a)))
    .filter(Boolean);
  const firstArtistId = artistsArr.find((a) => a && typeof a === 'object' && (a.channel_id || a.id))?.channel_id
    || artistsArr.find((a) => a && typeof a === 'object' && a.id)?.id
    || null;

  const albumName = typeof item.album === 'string' ? item.album : item.album?.name || textOf(item.album) || null;
  const albumId = typeof item.album === 'object' ? item.album?.id || null : null;

  return {
    id,
    title: textOf(item.title) || item.name || 'Untitled',
    artist: artistNames.join(', ') || textOf(item.subtitle) || 'Unknown Artist',
    artistId: firstArtistId,
    album: albumName,
    albumId,
    duration: parseDurationSeconds(item),
    artworkURL: pickBestThumbnail(item.thumbnails || item.thumbnail),
    permalinkUrl: `https://music.youtube.com/watch?v=${encodeURIComponent(id)}`,
    explicit: Boolean(item.is_explicit || item.badges?.some?.((b) => /explicit/i.test(String(b?.label || b?.tooltip || '')))),
    playable: true,
    format: 'aac',
  };
}

export function mapArtistNode(item) {
  if (!item) return null;
  const id = item.id || item.channel_id || item.browse_id;
  if (!id || typeof id !== 'string') return null;
  return {
    id,
    name: textOf(item.name) || textOf(item.title) || 'Unknown Artist',
    artworkURL: pickBestThumbnail(item.thumbnails || item.thumbnail),
    followers: 0,
    trackCount: 0,
    permalinkUrl: `https://music.youtube.com/channel/${encodeURIComponent(id)}`,
  };
}

export function mapAlbumNode(item) {
  if (!item) return null;
  const id = item.id || item.browse_id || item.endpoint?.payload?.browseId;
  if (!id || typeof id !== 'string') return null;
  const artistName = Array.isArray(item.artists)
    ? item.artists.map((a) => a?.name || textOf(a)).filter(Boolean).join(', ')
    : textOf(item.author) || textOf(item.subtitle) || '';
  return {
    id,
    title: textOf(item.title) || item.name || 'Untitled Album',
    artist: artistName,
    year: item.year ? String(item.year) : '',
    artworkURL: pickBestThumbnail(item.thumbnails || item.thumbnail),
    permalinkUrl: `https://music.youtube.com/browse/${encodeURIComponent(id)}`,
  };
}

export function mapPlaylistNode(item) {
  if (!item) return null;
  const rawId =
    item.id ||
    item.playlist_id ||
    item.browse_id ||
    item.endpoint?.payload?.playlistId ||
    item.endpoint?.payload?.browseId;
  if (!rawId || typeof rawId !== 'string') return null;
  const id = rawId.replace(/^VL/, '');
  const count = Number(item.item_count || item.song_count || item.total_items || 0) || 0;
  return {
    id,
    title: textOf(item.title) || item.name || 'Untitled Playlist',
    author: textOf(item.author) || textOf(item.subtitle) || '',
    authorId: item.author?.channel_id || item.author?.id || null,
    description: textOf(item.description) || '',
    artworkURL: pickBestThumbnail(item.thumbnails || item.thumbnail),
    trackCount: count,
    permalinkUrl: `https://music.youtube.com/playlist?list=${encodeURIComponent(id)}`,
  };
}

const KNOWN_HOME_SHELVES = new Set(['musicCarouselShelfRenderer', 'musicTastebuilderShelfRenderer']);
const HOME_ITEM_KINDS = ['musicTwoRowItemRenderer', 'musicResponsiveListItemRenderer'];
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function findHomeItems(node, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(node)) {
    if (node.length && node.every((entry) => isPlainObject(entry) && HOME_ITEM_KINDS.some((k) => k in entry))) {
      return node;
    }
    for (const entry of node) {
      const found = findHomeItems(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(node)) return null;
  for (const value of Object.values(node)) {
    const found = findHomeItems(value, depth + 1);
    if (found) return found;
  }
  return null;
}

function findHomeTitle(node, depth = 0, underTitle = false) {
  if (depth > 6 || node === null || typeof node !== 'object' || Array.isArray(node)) return null;
  if (underTitle) {
    if (Array.isArray(node.runs) && isPlainObject(node.runs[0]) && typeof node.runs[0].text === 'string') {
      return node.runs.map((r) => (isPlainObject(r) ? String(r.text ?? '') : '')).join('');
    }
    if (typeof node.content === 'string') return node.content;
    if (typeof node.text === 'string') return node.text;
  }
  for (const [key, value] of Object.entries(node)) {
    const found = findHomeTitle(value, depth + 1, underTitle || /title|header/i.test(key));
    if (found?.trim()) return found.trim();
  }
  return null;
}

function readableHomeSection(section) {
  if (!isPlainObject(section)) return null;
  const kind = Object.keys(section)[0];
  if (kind && KNOWN_HOME_SHELVES.has(kind)) return section;
  const items = findHomeItems(section);
  if (!items) return null;
  const title = findHomeTitle(section);
  return {
    musicCarouselShelfRenderer: {
      ...(title ? { header: { musicCarouselShelfBasicHeaderRenderer: { title: { runs: [{ text: title }] } } } } : {}),
      contents: items,
    },
  };
}

function tidyHomeList(holder) {
  if (!isPlainObject(holder) || !Array.isArray(holder.contents)) return;
  holder.contents = holder.contents.map(readableHomeSection).filter(Boolean);
}

/**
 * Tidies a YouTube Music Home browse response (page 1 or continuation) in place so
 * youtubei.js doesn't throw on newer shelf viewModels (e.g. musicGridCarouselShelfViewModel).
 */
export function tidyHomeResponse(response) {
  const data = response?.data;
  if (!isPlainObject(data)) return response;
  const tabs = data.contents?.singleColumnBrowseResultsRenderer?.tabs;
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    const content = isPlainObject(tab) && isPlainObject(tab.tabRenderer) ? tab.tabRenderer.content : undefined;
    tidyHomeList(content?.sectionListRenderer);
  }
  tidyHomeList(data.continuationContents?.sectionListContinuation);
  return response;
}

export class YouTubeAddonClient {
  constructor(options = {}) {
    ensureSafeVmEval();
    this.innertubeFactory = options.innertubeFactory || ((opts) => Innertube.create(opts));
    this.fetchImpl = options.fetchImpl || fetch;
    this.streamProxyMode = (options.streamProxyMode || process.env.YT_STREAM_PROXY || 'always').toLowerCase();
    this.sessions = new Map();
    this.homeCache = new Map();
  }

  _authKey(authToken) {
    const { cookie, pageId } = normalizeCookie(authToken);
    if (!cookie) return 'anon';
    return crypto.createHash('sha256').update(`${cookie}|${pageId}`).digest('hex').slice(0, 24);
  }

  async getSession(authToken = '') {
    const { cookie } = normalizeCookie(authToken);
    const key = this._authKey(authToken);
    const now = Date.now();
    const cached = this.sessions.get(key);
    if (cached && now - cached.createdAt < SESSION_TTL_MS) {
      return cached.yt;
    }

    const yt = await this.innertubeFactory({
      cookie: cookie || undefined,
      generate_session_locally: true,
      retrieve_player: true,
    });

    if (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey && oldestKey !== 'anon') this.sessions.delete(oldestKey);
    }
    this.sessions.set(key, { yt, createdAt: now });
    return yt;
  }

  async getMe(authToken) {
    const { cookie, pageId } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) return null;

    // 1. Direct YTMUSIC account_menu call with SAPISIDHASH (fast & reliable, works with all Google cookies)
    try {
      const authHeader = buildSapisidAuthorization(cookie, 'https://music.youtube.com');
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_UA,
        Cookie: cookie,
        Authorization: authHeader,
        Origin: 'https://music.youtube.com',
        Referer: 'https://music.youtube.com/',
        'X-Origin': 'https://music.youtube.com',
        'X-Goog-AuthUser': '0',
      };
      if (pageId) headers['X-Goog-PageId'] = pageId;
      const res = await this.fetchImpl('https://music.youtube.com/youtubei/v1/account/account_menu?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: '1.20250101.01.00',
              hl: 'en',
              gl: 'US',
            },
          },
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const renderer = data?.actions?.[0]?.openPopupAction?.popup?.multiPageMenuRenderer?.header?.activeAccountHeaderRenderer;
        if (renderer) {
          const name = textOf(renderer.accountName) || 'YouTube Music';
          const handle = textOf(renderer.channelHandle) || textOf(renderer.email) || '';
          const avatarUrl = pickBestThumbnail(renderer.accountPhoto?.thumbnails);
          return {
            id: handle || name,
            name,
            username: handle || name,
            avatarUrl,
          };
        }
      }
    } catch (err) {
      console.warn('[youtube-addon] direct account_menu failed:', err instanceof Error ? err.message : String(err));
    }

    // 2. Fallback via youtubei.js
    const yt = await this.getSession(authToken);
    try {
      const info = await yt.account.getInfo();
      const contents = info?.contents?.contents || [];
      const first = contents[0] || info;
      const name = textOf(first?.account_name || first?.title) || 'YouTube Music';
      const handle = textOf(first?.channel_handle || first?.email) || '';
      const avatarUrl = pickBestThumbnail(first?.account_photo || first?.thumbnails);
      return {
        id: handle || name,
        name,
        username: handle || name,
        avatarUrl,
      };
    } catch (err) {
      console.warn('[youtube-addon] yt.account.getInfo failed:', err instanceof Error ? err.message : String(err));
      try {
        const lib = await yt.music.getLibrary();
        if (lib) {
          return { id: 'ytm-user', name: 'YouTube Music', username: 'YouTube Music', avatarUrl: null };
        }
      } catch {
        /* ignore */
      }
      return null;
    }
  }

  async search(query, { type = 'tracks', limit = 20, authToken = '' } = {}) {
    const yt = await this.getSession(authToken);
    const cleanType = String(type || 'tracks').toLowerCase();
    const ytType =
      cleanType === 'tracks' || cleanType === 'songs'
        ? 'song'
        : cleanType === 'artists'
          ? 'artist'
          : cleanType === 'albums'
            ? 'album'
            : cleanType === 'playlists'
              ? 'playlist'
              : 'all';

    const res = await yt.music.search(query, ytType === 'all' ? undefined : { type: ytType });
    const tracks = [];
    const artists = [];
    const albums = [];
    const playlists = [];
    const seenTrack = new Set();
    const seenArtist = new Set();
    const seenAlbum = new Set();
    const seenPlaylist = new Set();

    const collectItem = (item) => {
      if (!item) return;
      const itemType = String(item.item_type || '').toLowerCase();
      if (itemType === 'song' || itemType === 'video' || (!itemType && item.video_id)) {
        const mapped = mapTrackNode(item);
        if (mapped && !seenTrack.has(mapped.id)) {
          seenTrack.add(mapped.id);
          tracks.push(mapped);
        }
      } else if (itemType === 'artist') {
        const mapped = mapArtistNode(item);
        if (mapped && !seenArtist.has(mapped.id)) {
          seenArtist.add(mapped.id);
          artists.push(mapped);
        }
      } else if (itemType === 'album') {
        const mapped = mapAlbumNode(item);
        if (mapped && !seenAlbum.has(mapped.id)) {
          seenAlbum.add(mapped.id);
          albums.push(mapped);
        }
      } else if (itemType === 'playlist') {
        const mapped = mapPlaylistNode(item);
        if (mapped && !seenPlaylist.has(mapped.id)) {
          seenPlaylist.add(mapped.id);
          playlists.push(mapped);
        }
      }
    };

    const shelves = res?.contents || [];
    for (const shelf of shelves) {
      for (const item of shelf?.contents || []) {
        collectItem(item);
      }
    }
    if (res?.songs?.contents) res.songs.contents.forEach(collectItem);
    if (res?.videos?.contents) res.videos.contents.forEach(collectItem);
    if (res?.artists?.contents) res.artists.contents.forEach(collectItem);
    if (res?.albums?.contents) res.albums.contents.forEach(collectItem);
    if (res?.playlists?.contents) res.playlists.contents.forEach(collectItem);

    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    return {
      tracks: tracks.slice(0, max),
      artists: artists.slice(0, max),
      albums: albums.slice(0, max),
      playlists: playlists.slice(0, max),
      nextCursor: null,
    };
  }

  async getSearchSuggestions(query, authToken = '') {
    if (!query || !String(query).trim()) return { queries: [], items: [] };
    const yt = await this.getSession(authToken);
    const res = await yt.music.getSearchSuggestions(String(query).trim());
    const queries = [];
    const items = [];
    const sections = Array.isArray(res) ? res : res?.contents || [];
    for (const sec of sections) {
      for (const entry of sec?.contents || [sec]) {
        const q = textOf(entry?.suggestion || entry?.query);
        if (q) {
          queries.push(q);
          continue;
        }
        const track = mapTrackNode(entry);
        if (track) items.push({ kind: 'track', ...track });
      }
    }
    return { queries: [...new Set(queries)].slice(0, 8), items: items.slice(0, 6) };
  }

  async getTrack(trackId, authToken = '') {
    const yt = await this.getSession(authToken);
    const info = await yt.music.getInfo(trackId);
    const basic = info?.basic_info || {};
    return {
      id: basic.id || trackId,
      title: basic.title || 'Untitled',
      artist: basic.author || 'Unknown Artist',
      artistId: basic.channel_id || null,
      album: null,
      albumId: null,
      duration: Number(basic.duration) || 0,
      artworkURL: pickBestThumbnail(basic.thumbnail),
      permalinkUrl: `https://music.youtube.com/watch?v=${encodeURIComponent(basic.id || trackId)}`,
      explicit: false,
      playable: true,
      format: 'aac',
    };
  }

  async getArtist(artistId, limit = 20, authToken = '') {
    const yt = await this.getSession(authToken);
    const artist = await yt.music.getArtist(artistId);
    const header = artist?.header || {};
    const topTracks = [];
    const albums = [];
    const playlists = [];

    for (const section of artist?.sections || []) {
      const contents = section?.contents || [];
      for (const item of contents) {
        const kind = String(item?.item_type || '').toLowerCase();
        if (kind === 'song' || kind === 'video' || (!kind && item?.video_id)) {
          const t = mapTrackNode(item);
          if (t) topTracks.push(t);
        } else if (kind === 'album') {
          const a = mapAlbumNode(item);
          if (a) albums.push(a);
        } else if (kind === 'playlist') {
          const p = mapPlaylistNode(item);
          if (p) playlists.push(p);
        }
      }
    }

    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    return {
      artist: {
        id: artistId,
        name: textOf(header.title) || 'Unknown Artist',
        description: textOf(header.description) || '',
        artworkURL: pickBestThumbnail(header.thumbnail || header.thumbnails),
        followers: 0,
        trackCount: topTracks.length,
        permalinkUrl: `https://music.youtube.com/channel/${encodeURIComponent(artistId)}`,
      },
      spotlight: { tracks: [], playlists: [] },
      topTracks: topTracks.slice(0, max),
      albums: albums.slice(0, max),
      playlists: playlists.slice(0, max),
    };
  }

  async getAlbum(albumId, authToken = '') {
    const yt = await this.getSession(authToken);
    const album = await yt.music.getAlbum(albumId);
    const header = album?.header || {};
    const tracks = (album?.contents || []).map(mapTrackNode).filter(Boolean);
    const artworkURL = pickBestThumbnail(header.thumbnail || header.thumbnails);
    const albumTitle = textOf(header.title) || 'Untitled Album';
    const artistName = textOf(header.author) || textOf(header.subtitle) || tracks[0]?.artist || '';

    for (const t of tracks) {
      if (!t.artworkURL) t.artworkURL = artworkURL;
      if (!t.album) t.album = albumTitle;
      if (!t.albumId) t.albumId = albumId;
      if (!t.artist || t.artist === 'Unknown Artist') t.artist = artistName;
    }

    return {
      album: {
        id: albumId,
        title: albumTitle,
        artist: artistName,
        description: textOf(header.description) || '',
        year: textOf(header.subtitle) || '',
        artworkURL,
        trackCount: tracks.length,
        permalinkUrl: `https://music.youtube.com/browse/${encodeURIComponent(albumId)}`,
      },
      tracks,
    };
  }

  async getRelated(trackId, limit = 20, authToken = '', { title = '', artist = '' } = {}) {
    const yt = await this.getSession(authToken);
    let seedId = String(trackId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(seedId) && (title || artist)) {
      const q = `${String(title || '').trim()} ${String(artist || '').trim()}`.trim();
      if (q) {
        const found = await this.search(q, { type: 'tracks', limit: 3, authToken }).catch(() => null);
        seedId = found?.tracks?.[0]?.id || '';
      }
    }
    if (!seedId) return { tracks: [] };
    const upNext = await yt.music.getUpNext(seedId, true);
    const tracks = (upNext?.contents || [])
      .map(mapTrackNode)
      .filter((t) => t && t.id !== seedId);
    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    return { tracks: tracks.slice(0, max) };
  }

  async _loadHomeFeed(authToken = '') {
    const key = this._authKey(authToken);
    const now = Date.now();
    const cached = this.homeCache.get(key);
    if (cached && now - cached.ts < HOME_CACHE_TTL_MS) return cached.shelves;

    const yt = await this.getSession(authToken);
    const signedIn = key !== 'anon';
    const shelves = [];
    const usedIds = new Set();

    const appendSections = (sections, personalized) => {
      for (const sec of sections || []) {
        const title = textOf(sec?.header?.title || sec?.title);
        if (!title) continue;

        const tracks = [];
        const playlists = [];
        for (const item of sec?.contents || []) {
          const kind = String(item?.item_type || '').toLowerCase();
          const videoId = item?.video_id || item?.videoId || item?.endpoint?.payload?.videoId;
          const playlistLikeId =
            item?.playlist_id ||
            item?.endpoint?.payload?.playlistId ||
            item?.endpoint?.payload?.browseId ||
            item?.browse_id ||
            item?.id;
          if (kind === 'song' || kind === 'video' || (!kind && videoId)) {
            const t = mapTrackNode(item);
            if (t) tracks.push(t);
          } else if (
            kind === 'playlist' ||
            kind === 'album' ||
            (typeof playlistLikeId === 'string' && /^(VL|RD|PL|OLAK|MPRE)/.test(playlistLikeId))
          ) {
            const p = mapPlaylistNode(item);
            if (p) playlists.push(p);
          } else if (videoId) {
            const t = mapTrackNode(item);
            if (t) tracks.push(t);
          } else if (playlistLikeId) {
            const p = mapPlaylistNode(item);
            if (p) playlists.push(p);
          }
        }
        if (!tracks.length && !playlists.length) continue;

        let id = slugifyShelfTitle(title, shelves.length);
        if (usedIds.has(id)) id = `${id}_${shelves.length + 1}`;
        usedIds.add(id);
        shelves.push({
          id,
          title,
          personalized,
          tracks,
          playlists,
        });
      }
    };

    try {
      let feed;
      if (yt?.actions && typeof yt.actions.execute === 'function') {
        const actions = yt.actions;
        const tidied = new Proxy(actions, {
          get(target, prop, receiver) {
            if (prop === 'execute') {
              return async (...args) => tidyHomeResponse(await target.execute(...args));
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const response = await tidied.execute('/browse', { browseId: 'FEmusic_home', client: 'YTMUSIC' });
        feed = new YTMusic.HomeFeed(response, tidied);
      } else {
        feed = await yt.music.getHomeFeed();
      }

      appendSections(feed?.sections, signedIn);

      // Follow up to 3 continuation pages so personalized shelves like "Made for you",
      // "Mixed for you", and "Forgotten favorites" are always included.
      let page = feed;
      for (let cont = 0; cont < 3 && page?.has_continuation && typeof page.getContinuation === 'function'; cont++) {
        try {
          page = await page.getContinuation();
          appendSections(page?.sections, signedIn);
        } catch (contErr) {
          console.warn('[youtube-addon] home continuation failed:', contErr instanceof Error ? contErr.message : String(contErr));
          break;
        }
      }
    } catch (err) {
      console.warn('[youtube-addon] home feed failed, falling back to explore:', err instanceof Error ? err.message : String(err));
    }

    if (!shelves.length) {
      try {
        const explore = await yt.music.getExplore();
        const sections = explore?.sections || [];
        for (let i = 0; i < sections.length; i++) {
          const sec = sections[i];
          const title = textOf(sec?.header?.title || sec?.title);
          if (!title) continue;
          const id = slugifyShelfTitle(title, i);
          const tracks = [];
          const playlists = [];
          for (const item of sec?.contents || []) {
            const t = mapTrackNode(item);
            if (t) tracks.push(t);
            else {
              const p = mapPlaylistNode(item);
              if (p) playlists.push(p);
            }
          }
          if (tracks.length || playlists.length) {
            shelves.push({ id, title, personalized: false, tracks, playlists });
          }
        }
      } catch {
        /* ignore */
      }
    }

    this.homeCache.set(key, { ts: now, shelves });
    return shelves;
  }

  async getHomeShelves(authToken = '') {
    const shelves = await this._loadHomeFeed(authToken);
    return {
      shelves: shelves.map(({ id, title, personalized }) => ({ id, title, personalized })),
    };
  }

  async getHomeShelf(shelfId, limit = 20, authToken = '') {
    const shelves = await this._loadHomeFeed(authToken);
    const found = shelves.find((s) => s.id === shelfId);
    if (!found) return null;
    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    return {
      shelf: { id: found.id, title: found.title, personalized: found.personalized },
      tracks: found.tracks.slice(0, max),
      playlists: found.playlists.slice(0, max),
    };
  }

  async getLibraryPlaylists(limit = 30, authToken = '') {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const yt = await this.getSession(authToken);
    const likesEntry = {
      id: 'likes',
      title: 'Liked Songs',
      author: 'YouTube Music',
      authorId: null,
      description: 'Your liked songs on YouTube Music',
      artworkURL: 'https://www.gstatic.com/youtube/media/ytm/images/pbg/liked-music-@576.png',
      trackCount: 0,
      permalinkUrl: 'https://music.youtube.com/playlist?list=LM',
      isSystem: true,
    };
    const playlists = [likesEntry];

    try {
      const lib = await yt.music.getLibrary();
      const contents = lib?.contents || [];
      for (const sec of contents) {
        for (const item of sec?.contents || [sec]) {
          const itemType = String(item?.item_type || '').toLowerCase();
          if (
            itemType === 'artist' ||
            itemType === 'profile' ||
            itemType === 'channel' ||
            itemType === 'album' ||
            itemType === 'song' ||
            itemType === 'video'
          ) {
            continue;
          }
          const rawId = String(
            item?.id ||
              item?.playlist_id ||
              item?.browse_id ||
              item?.endpoint?.payload?.playlistId ||
              item?.endpoint?.payload?.browseId ||
              '',
          );
          if (!rawId || /^(UC|MPRE|MPLA|FE|@)/.test(rawId)) continue;
          const subtitle = textOf(item?.subtitle) || textOf(item?.author) || '';
          if (/^(profile|artist|channel)\b/i.test(subtitle.trim())) continue;
          const isPlaylistLike =
            itemType === 'playlist' ||
            rawId === 'LM' ||
            /^(VL|PL|OLAK|RD)/.test(rawId) ||
            /^playlist\b/i.test(subtitle.trim());
          if (!isPlaylistLike) continue;

          const mapped = mapPlaylistNode(item);
          if (!mapped) continue;
          if (mapped.id === 'LM') {
            if (mapped.artworkURL) likesEntry.artworkURL = mapped.artworkURL;
            if (mapped.trackCount > 0) likesEntry.trackCount = mapped.trackCount;
            continue;
          }
          if (mapped.id !== 'SE' && !playlists.some((p) => p.id === mapped.id)) {
            playlists.push(mapped);
          }
        }
      }
    } catch {
      /* ignore */
    }

    return { playlists: playlists.slice(0, Math.max(1, Math.min(100, Number(limit) || 30))) };
  }

  async getPlaylist(playlistId, limit = 100, authToken = '') {
    const yt = await this.getSession(authToken);
    const isLikes = playlistId === 'likes' || playlistId === 'LM';
    const targetId = isLikes ? 'LM' : String(playlistId).replace(/^VL/, '');
    const pl = await yt.music.getPlaylist(targetId);
    const header = pl?.header || {};
    const tracks = (pl?.items || pl?.contents || []).map(mapTrackNode).filter(Boolean);
    const max = Math.max(1, Math.min(200, Number(limit) || 100));

    return {
      playlist: {
        id: isLikes ? 'likes' : targetId,
        title: isLikes ? 'Liked Songs' : textOf(header.title) || 'Playlist',
        author: textOf(header.author) || textOf(header.subtitle) || 'YouTube Music',
        authorId: null,
        description: textOf(header.description) || '',
        artworkURL: pickBestThumbnail(header.thumbnail || header.thumbnails),
        trackCount: tracks.length,
        permalinkUrl: `https://music.youtube.com/playlist?list=${encodeURIComponent(targetId)}`,
        isSystem: isLikes,
      },
      tracks: tracks.slice(0, max),
    };
  }

  async getLibraryLikes(limit = 50, authToken = '') {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const res = await this.getPlaylist('likes', limit, authToken);
    return { tracks: res.tracks };
  }

  async _resolveVideoIds(trackIds, authToken = '', hint = {}) {
    const out = [];
    for (const raw of Array.isArray(trackIds) ? trackIds : [trackIds]) {
      const s = String(raw || '').trim();
      if (!s) continue;
      if (/^[A-Za-z0-9_-]{11}$/.test(s)) {
        out.push(s);
      } else if (hint?.title || hint?.artist) {
        const q = `${String(hint.title || '').trim()} ${String(hint.artist || '').trim()}`.trim();
        if (q) {
          const found = await this.search(q, { type: 'tracks', limit: 3, authToken }).catch(() => null);
          const matchedId = found?.tracks?.[0]?.id;
          if (matchedId) out.push(matchedId);
        }
      }
    }
    return [...new Set(out)];
  }

  async createPlaylist({ title, description = '', trackIds = [], hint = {}, authToken = '' }) {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const yt = await this.getSession(authToken);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw Object.assign(new Error('Playlist title is required'), { status: 400 });
    const ids = await this._resolveVideoIds(trackIds, authToken, hint);
    const created = await yt.playlist.create(cleanTitle, ids);
    const playlistId = created?.playlist_id || created?.data?.playlistId || '';
    if (!playlistId) throw Object.assign(new Error('YouTube did not return a playlist ID'), { status: 502 });
    return {
      playlist: {
        id: playlistId,
        title: cleanTitle,
        author: 'YouTube Music',
        authorId: null,
        description: String(description || ''),
        artworkURL: null,
        trackCount: ids.length,
        permalinkUrl: `https://music.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
      },
    };
  }

  async addTracksToPlaylist(playlistId, trackIds, authToken = '', hint = {}) {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const yt = await this.getSession(authToken);
    const cleanId = String(playlistId).replace(/^VL/, '');
    const ids = await this._resolveVideoIds(trackIds, authToken, hint);
    if (!ids.length) throw Object.assign(new Error('trackIds required'), { status: 400 });
    await yt.playlist.addVideos(cleanId, ids);
    return { ok: true, added: ids.length };
  }

  async removeTrackFromPlaylist(playlistId, trackId, authToken = '') {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const yt = await this.getSession(authToken);
    const cleanId = String(playlistId).replace(/^VL/, '');
    await yt.playlist.removeVideos(cleanId, [String(trackId)]);
    return { ok: true };
  }

  async deletePlaylist(playlistId, authToken = '') {
    const { cookie, pageId } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const cleanId = String(playlistId).replace(/^VL/, '').trim();
    if (!cleanId) throw Object.assign(new Error('playlistId required'), { status: 400 });

    const authHeader = buildSapisidAuthorization(cookie, 'https://music.youtube.com');
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': DEFAULT_UA,
      Cookie: cookie,
      Authorization: authHeader,
      Origin: 'https://music.youtube.com',
      Referer: 'https://music.youtube.com/',
      'X-Origin': 'https://music.youtube.com',
      'X-Goog-AuthUser': '0',
    };
    if (pageId) headers['X-Goog-PageId'] = pageId;

    const res = await this.fetchImpl('https://music.youtube.com/youtubei/v1/playlist/delete?prettyPrint=false', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: '1.20250101.01.00',
            hl: 'en',
            gl: 'US',
          },
        },
        playlistId: cleanId,
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.warn('[youtube-addon] playlist/delete failed:', res.status, text.slice(0, 200));
      throw Object.assign(new Error(`YouTube Music refused playlist delete (HTTP ${res.status})`), {
        status: res.status === 401 || res.status === 403 ? res.status : 502,
      });
    }
    return { ok: true, deleted: true };
  }

  async setTrackLiked(trackId, liked, authToken = '') {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }
    const yt = await this.getSession(authToken);
    if (liked) {
      await yt.interact.like(String(trackId));
    } else {
      await yt.interact.removeRating(String(trackId));
    }
    return { ok: true, liked: Boolean(liked) };
  }

  async reportPlayed(trackId, playedSeconds = 0, authToken = '') {
    const { cookie, pageId } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) return { ok: true, skipped: true };
    const cleanId = String(trackId || '').trim();
    if (!cleanId) return { ok: true, skipped: true };

    try {
      const authHeader = buildSapisidAuthorization(cookie, 'https://music.youtube.com');
      const baseHeaders = {
        'User-Agent': DEFAULT_UA,
        Cookie: cookie,
        Authorization: authHeader,
        Origin: 'https://music.youtube.com',
        Referer: `https://music.youtube.com/watch?v=${encodeURIComponent(cleanId)}`,
        'X-Origin': 'https://music.youtube.com',
        'X-Goog-AuthUser': '0',
      };
      if (pageId) baseHeaders['X-Goog-PageId'] = pageId;

      const playerRes = await this.fetchImpl('https://music.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          ...baseHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: '1.20250101.01.00',
              hl: 'en',
              gl: 'US',
            },
          },
          videoId: cleanId,
        }),
      });
      if (!playerRes.ok) {
        console.warn('[youtube-addon] reportPlayed player lookup failed:', playerRes.status);
        return { ok: true, skipped: true };
      }

      const data = await playerRes.json();
      const tracking = data?.playbackTracking;
      const playbackBase = tracking?.videostatsPlaybackUrl?.baseUrl;
      const watchtimeBase = tracking?.videostatsWatchtimeUrl?.baseUrl;
      if (!playbackBase) {
        console.warn('[youtube-addon] reportPlayed missing playbackTracking for', cleanId);
        return { ok: true, skipped: true };
      }

      const cpn = crypto.randomBytes(12).toString('base64url').slice(0, 16);
      const buildStatsUrl = (rawBase, extra = {}) => {
        const u = new URL(rawBase);
        u.searchParams.set('ver', '2');
        u.searchParams.set('c', 'WEB_REMIX');
        u.searchParams.set('cver', '1.20250101.01.00');
        u.searchParams.set('cplayer', 'UNIPLAYER');
        u.searchParams.set('hl', 'en');
        u.searchParams.set('cr', 'US');
        u.searchParams.set('cpn', cpn);
        for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
        return u.toString();
      };

      // 1. Register play start (videostatsPlaybackUrl)
      const playRes = await this.fetchImpl(buildStatsUrl(playbackBase), {
        method: 'GET',
        headers: baseHeaders,
      });

      // 2. Register watchtime (videostatsWatchtimeUrl) so YouTube Music counts it as listened, not skipped
      const sec = Math.max(5, Math.round(Number(playedSeconds) || 30));
      if (watchtimeBase) {
        await this.fetchImpl(
          buildStatsUrl(watchtimeBase, {
            st: '0',
            et: String(sec),
            cmt: String(sec),
            state: 'paused',
            final: '1',
          }),
          {
            method: 'GET',
            headers: baseHeaders,
          },
        );
      }

      return { ok: playRes.ok, status: playRes.status };
    } catch (err) {
      console.warn('[youtube-addon] reportPlayed error:', err instanceof Error ? err.message : String(err));
      return { ok: true, skipped: true };
    }
  }

  async _fetchPlayerInfo(yt, videoId) {
    const clients = ['ANDROID_VR', 'IOS', 'WEB', 'YTMUSIC'];
    let lastError = null;
    for (const client of clients) {
      try {
        const info = await yt.getBasicInfo(videoId, { client });
        const formats = [
          ...(info?.streaming_data?.adaptive_formats || []),
          ...(info?.streaming_data?.formats || []),
        ];
        if (formats.length > 0) {
          return { info, formats };
        }
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || Object.assign(new Error('No playable streams returned by YouTube'), { status: 502 });
  }

  async _decipherFormatUrl(yt, format) {
    if (!format) return null;
    if (typeof format.decipher === 'function') {
      const url = await format.decipher(yt.session.player);
      if (url) return url;
    }
    return format.url || null;
  }

  async getStream(trackId, { quality = 'HIGH', authToken = '' } = {}) {
    const yt = await this.getSession(authToken);
    const { info, formats } = await this._fetchPlayerInfo(yt, String(trackId));
    const chosen = pickBestAudioFormat(formats, quality);
    if (!chosen) {
      throw Object.assign(new Error('No non-DRM audio stream found'), { status: 404 });
    }
    const url = await this._decipherFormatUrl(yt, chosen);
    if (!url) {
      throw Object.assign(new Error('Failed to decipher audio stream URL'), { status: 502 });
    }
    const bitrate = Math.round((Number(chosen.bitrate || chosen.average_bitrate) || 128000) / 1000);
    const mimeType = String(chosen.mime_type || 'audio/mp4').split(';')[0].trim();
    return {
      url,
      codec: codecFromMime(chosen.mime_type),
      bitrate,
      mimeType,
      duration: Number(info?.basic_info?.duration) || 0,
      encrypted: false,
      expiresAt: new Date(Date.now() + 5 * 3600 * 1000).toISOString(),
    };
  }

  async getVideo(trackId, { maxHeight = 1080, authToken = '', title = '', artist = '', duration = 0 } = {}) {
    const yt = await this.getSession(authToken);
    const tryResolve = async (candidateId) => {
      const { formats } = await this._fetchPlayerInfo(yt, String(candidateId));
      const picked = pickBestVideoFormats(formats, maxHeight);
      if (!picked) return null;
      const videoUrl = await this._decipherFormatUrl(yt, picked.video);
      if (!videoUrl) return null;
      const audioUrl = picked.audio ? await this._decipherFormatUrl(yt, picked.audio) : null;
      const videoMimeType = String(picked.video.mime_type || 'video/mp4').split(';')[0].trim();
      const audioMimeType = picked.audio ? String(picked.audio.mime_type || 'audio/mp4').split(';')[0].trim() : null;
      return {
        videoId: String(candidateId),
        url: audioUrl ? null : videoUrl,
        videoUrl,
        videoMimeType,
        audioUrl,
        audioMimeType,
        width: Number(picked.video.width) || 0,
        height: Number(picked.video.height) || 0,
        expiresAt: new Date(Date.now() + 5 * 3600 * 1000).toISOString(),
      };
    };

    const isLookup = !trackId || trackId === 'lookup';
    // 1. Try the track ID directly (works immediately for official music videos)
    if (!isLookup) {
      const direct = await tryResolve(trackId).catch(() => null);
      if (direct) return direct;
    }

    // 2. If it's a square art-track or cross-addon lookup, search for the official music video
    try {
      let searchTitle = String(title || '').trim();
      let searchArtist = String(artist || '').trim();
      let targetDur = Number(duration) || 0;
      if (!searchTitle && !isLookup) {
        const track = await this.getTrack(trackId, authToken);
        searchTitle = String(track?.title || '').trim();
        searchArtist = searchArtist || String(track?.artist || '').trim();
        targetDur = targetDur || Number(track?.duration) || 0;
      }
      if (searchTitle) {
        const searchRes = await yt.music.search(`${searchTitle} ${searchArtist}`.trim(), { type: 'video' });
        const candidates = (searchRes?.contents || [])
          .flatMap((s) => s?.contents || [])
          .filter((item) => item?.id && item.id !== trackId);
        let ordered = candidates;
        if (targetDur > 0 && candidates.length > 1) {
          const close = candidates.filter((c) => {
            const d = Number(c?.duration?.seconds || 0);
            return d > 0 && Math.abs(d - targetDur) <= 15;
          });
          if (close.length) {
            const closeIds = new Set(close.map((c) => c.id));
            ordered = [...close, ...candidates.filter((c) => !closeIds.has(c.id))];
          }
        }
        for (const candidate of ordered.slice(0, 3)) {
          const mv = await tryResolve(candidate.id).catch(() => null);
          if (mv) return mv;
        }
      }
    } catch {
      /* ignore */
    }
    return null;
  }
}
