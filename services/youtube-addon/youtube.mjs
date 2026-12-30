import crypto from 'node:crypto';
import vm from 'node:vm';
import { Innertube, Platform, YTMusic } from 'youtubei.js';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WEB_REMIX_VERSION = '1.20251006.03.00';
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
      let cookie = String(parsed.cookie || parsed.token || parsed.raw || '').trim();
      const pageId = String(parsed.pageId || '').trim();
      cookie = ensureSapisidInCookie(cookie.replace(/^cookie:\s*/i, '').trim());
      return { cookie, pageId };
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

/**
 * Merges `Set-Cookie` header values (e.g. from Google's RotateCookies endpoint)
 * into an existing `Cookie` header string, preserving all untouched cookies.
 */
export function mergeSetCookiesIntoCookieHeader(existingCookie, setCookieHeaders = []) {
  const map = parseCookieMap(existingCookie);
  const updatedNames = [];
  for (const raw of Array.isArray(setCookieHeaders) ? setCookieHeaders : []) {
    if (!raw || typeof raw !== 'string') continue;
    const segments = raw.split(';');
    const pair = segments[0]?.trim() || '';
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1).trim();
    if (!name || !val || /^deleted$/i.test(val)) continue;
    const hasZeroMaxAge = segments.slice(1).some((attr) => /^max-age\s*=\s*0$/i.test(attr.trim()));
    if (hasZeroMaxAge) continue;
    map.set(name, val);
    updatedNames.push(name);
  }
  const merged = ensureSapisidInCookie([...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
  return { cookie: merged, updatedNames };
}

export function isAuthFailureError(err) {
  const status = Number(err?.status || err?.status_code || err?.response?.status || 0);
  if (status === 401 || status === 403) return true;
  const msg = String(err?.message || err || '');
  return /\b(401|403|unauthenticated|login_required|sign in|invalid_grant|session expired)\b/i.test(msg);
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

const DEFAULT_VIDEO_CODEC_PREFERENCE = ['hevc', 'av01', 'vp9', 'avc1'];

/**
 * Normalize a video MIME / codecs string into a canonical Protocol v2 codec family:
 * 'hevc' (hev1/hvc1/hevc/h265), 'av01' (av01/av1), 'vp9' (vp9/vp09), or 'avc1' (avc1/avc3/h264).
 */
export function detectVideoCodecFamily(mimeType = '') {
  const lower = String(mimeType || '').toLowerCase();
  if (lower.includes('hev1') || lower.includes('hvc1') || lower.includes('hevc') || lower.includes('h265')) {
    return 'hevc';
  }
  if (lower.includes('av01') || /\bav1\b/.test(lower)) {
    return 'av01';
  }
  if (lower.includes('vp09') || lower.includes('vp9')) {
    return 'vp9';
  }
  if (lower.includes('avc1') || lower.includes('avc3') || lower.includes('h264')) {
    return 'avc1';
  }
  return 'other';
}

export function parsePreferredVideoCodecs(codecs = '') {
  const raw = Array.isArray(codecs) ? codecs.join(',') : String(codecs || '');
  if (!raw.trim()) return [];
  const out = [];
  for (const token of raw.split(',')) {
    const fam = detectVideoCodecFamily(token.trim());
    if (fam !== 'other' && !out.includes(fam)) {
      out.push(fam);
    }
  }
  return out;
}

/**
 * Pick the best non-DRM widescreen video format (<= maxHeight) plus paired audio format.
 * - Filters to codecs supported by the requesting device when `codecs` is provided.
 * - Always ranks highest resolution first (2160p 4K > 1440p > 1080p > 720p), then modern high-efficiency
 *   codecs (HEVC / AV1 / VP9 ahead of H.264, in the device's preference order), then FPS and bitrate.
 * Returns null if the video appears to be a square static art-track (aspect ratio < 1.2).
 */
export function pickBestVideoFormats(formats, maxHeight = 2160, codecs = '') {
  const opts = typeof maxHeight === 'object' && maxHeight !== null
    ? maxHeight
    : { maxHeight, codecs };
  const limit = Math.max(240, Math.min(2160, Number(opts.maxHeight) || 2160));
  const clientCodecs = parsePreferredVideoCodecs(opts.codecs);
  const codecOrder = clientCodecs.length > 0 ? clientCodecs : DEFAULT_VIDEO_CODEC_PREFERENCE;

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

  // Restrict to codecs the playing device explicitly supports; fall back to H.264 / all only if none match.
  let eligible = widescreen;
  if (clientCodecs.length > 0) {
    const allowed = new Set(clientCodecs);
    const matching = widescreen.filter((f) => allowed.has(detectVideoCodecFamily(f.mime_type)));
    if (matching.length > 0) {
      eligible = matching;
    } else {
      const h264Fallback = widescreen.filter((f) => detectVideoCodecFamily(f.mime_type) === 'avc1');
      if (h264Fallback.length > 0) eligible = h264Fallback;
    }
  }

  const videoScore = (f) => {
    const heightScore = (Number(f.height) || 0) * 10_000_000;
    const fam = detectVideoCodecFamily(f.mime_type);
    const idx = codecOrder.indexOf(fam);
    const codecBonus = idx >= 0 ? (codecOrder.length - idx) * 100_000 : 0;
    const fpsBonus = (Number(f.fps) || 0) >= 50 ? 20_000 : 0;
    const br = Math.min(19_999, Math.floor((Number(f.bitrate || f.average_bitrate) || 0) / 5_000));
    return heightScore + codecBonus + fpsBonus + br;
  };

  const bestVideo = [...eligible].sort((a, b) => videoScore(b) - videoScore(a))[0];
  if (!bestVideo) return null;

  if (bestVideo.has_audio) {
    return { video: bestVideo, audio: null };
  }

  const preferOpus = String(bestVideo.mime_type || '').toLowerCase().includes('webm');
  const bestAudio =
    pickBestAudioFormat(formats, preferOpus ? 'OPUS' : 'AAC') ||
    pickBestAudioFormat(formats, 'HIGH');
  if (!bestAudio) return null;
  return { video: bestVideo, audio: bestAudio };
}

const UNWANTED_VIDEO_VARIANT_TERMS = [
  'karaoke',
  'cover',
  'tribute',
  'lyric',
  'lyrics',
  'sped up',
  'slowed',
  'nightcore',
  '8d',
  'live',
  'acoustic',
  'remix',
  'instrumental',
  'mashup',
  'lofi',
  'lo fi',
  'reverb',
  'chopped',
  'pitched',
];

export function normalizeIsrc(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(clean) ? clean : null;
}

const EXTRA_VIDEO_MODE_REJECT_TERMS = [
  'official audio',
  'audio only',
  'audio',
  'visualizer',
  'reaction',
  'tutorial',
  'dance',
  'choreography',
  'parody',
  'amv',
  'fan made',
  'fanmade',
  'compilation',
  'teaser',
  'trailer',
  'behind the scenes',
];

const ARTIST_STOPWORDS = new Set(['and', 'the', 'feat', 'ft', 'with', 'x']);

function normalizeMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTrackDecorations(title, videoMode = false) {
  let out = String(title || '')
    .replace(/\s*[\(\[]\s*(?:feat\.?|ft\.?|with)\b[^\)\]]*[\)\]]/gi, ' ')
    .replace(/\s*[-–—]\s*(?:remaster(?:ed)?(?:\s+\d{4})?|radio edit|single version|album version|explicit|clean|bonus track).*$/i, ' ')
    .replace(/\s*[\(\[]\s*(?:remaster(?:ed)?(?:\s+\d{4})?|radio edit|single version|album version|explicit|clean|bonus track)\s*[\)\]]/gi, ' ')
    .replace(/\s+(?:feat\.?|ft\.?)\s+.+$/i, ' ');
  if (videoMode) {
    out = out
      .replace(/\s*[\(\[]\s*(?:official\s+)?(?:music\s+)?(?:video|mv|hd|4k|hq)\s*[\)\]]/gi, ' ')
      .replace(/\s*[-–—|]\s*official\s+(?:music\s+)?video\b.*$/i, ' ');
  }
  return out.trim();
}

function hasPhrase(haystack, phrase) {
  if (!haystack || !phrase) return false;
  return ` ${haystack} `.includes(` ${phrase} `);
}

function splitArtistNames(raw) {
  return String(raw || '')
    .replace(/\s*-\s*topic$/i, '')
    .split(/\s*(?:,|;|\/|\s+&\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+with\s+|\s+x\s+)\s*/i)
    .map((part) => normalizeMatchText(part))
    .filter((part) => part.length >= 2);
}

function scoreSongMatch(song, { title = '', artist = '', album = '', duration = 0, videoMode = false, strictArtist = false } = {}) {
  if (!song?.id) return -Infinity;
  const wantTitleRaw = String(title || '').trim();
  const wantTitleFull = normalizeMatchText(wantTitleRaw);
  const wantTitleClean = normalizeMatchText(stripTrackDecorations(wantTitleRaw, false)) || wantTitleFull;
  if (!wantTitleClean) return -Infinity;

  const candTitleRaw = String(song.title || '').trim();
  const candTitleFull = normalizeMatchText(candTitleRaw);
  const candTitleClean = normalizeMatchText(stripTrackDecorations(candTitleRaw, videoMode)) || candTitleFull;
  if (!candTitleClean) return -Infinity;

  // Reject unwanted variants (lyric videos, karaoke, covers, live/remix, and in videoMode also audio/visualizer/dance/etc.)
  const rejectTerms = videoMode
    ? [...UNWANTED_VIDEO_VARIANT_TERMS, ...EXTRA_VIDEO_MODE_REJECT_TERMS]
    : UNWANTED_VIDEO_VARIANT_TERMS;
  for (const term of rejectTerms) {
    if (hasPhrase(candTitleFull, term) && !hasPhrase(wantTitleFull, term)) {
      return -Infinity;
    }
  }

  // Title score & minimum overlap gate
  const wantTitleTokens = wantTitleClean.split(' ').filter(Boolean);
  const candTitleTokens = candTitleClean.split(' ').filter(Boolean);
  const candTitleTokenSet = new Set(candTitleTokens);
  const matchedWantTokens = wantTitleTokens.filter((t) => candTitleTokenSet.has(t)).length;
  const wantCoverage = matchedWantTokens / Math.max(1, wantTitleTokens.length);

  let score = 0;
  if (candTitleClean === wantTitleClean) {
    score += 100;
  } else if (candTitleFull === wantTitleFull) {
    score += 95;
  } else if (wantCoverage >= 0.7 && (hasPhrase(candTitleClean, wantTitleClean) || hasPhrase(wantTitleClean, candTitleClean))) {
    score += 70;
  } else if (wantCoverage >= 0.75) {
    score += 55;
  } else {
    return -Infinity;
  }

  const extraTitleWords = Math.max(0, candTitleTokens.length - matchedWantTokens);
  score -= Math.min(24, extraTitleWords * 4);

  if (videoMode && (hasPhrase(candTitleFull, 'official music video') || hasPhrase(candTitleFull, 'official video'))) {
    score += 25;
  }

  // Artist score & match gate (when artist hint is present)
  const wantArtistNorm = normalizeMatchText(String(artist || '').replace(/\s*-\s*topic$/i, ''));
  const wantArtists = splitArtistNames(artist);
  if (wantArtistNorm) {
    const candArtistClean = String(song.artist || '').replace(/\s*-\s*topic$/i, '');
    const candArtistNorm = normalizeMatchText(candArtistClean);
    const candArtists = splitArtistNames(candArtistClean);
    // In strictArtist mode (video search fallback), never trust artist names mentioned only inside the video title.
    const matchText = (a) => (strictArtist ? hasPhrase(candArtistNorm, a) : hasPhrase(candArtistNorm, a) || hasPhrase(candTitleFull, a));

    if (candArtistNorm && candArtistNorm === wantArtistNorm) {
      score += 60;
    } else {
      const matchedArtistCount = wantArtists.filter(matchText).length;
      const primaryMatched = wantArtists.length > 0 && matchText(wantArtists[0]);
      const reverseMatched = candArtists.length > 0 && candArtists.some((a) => hasPhrase(wantArtistNorm, a));

      if (wantArtists.length > 0 && matchedArtistCount === wantArtists.length) {
        score += 50;
      } else if (primaryMatched || reverseMatched) {
        score += 35;
      } else if (matchedArtistCount > 0) {
        score += 20;
      } else {
        const wantArtistTokens = wantArtistNorm
          .split(' ')
          .filter((t) => t.length >= 2 && !ARTIST_STOPWORDS.has(t));
        const candTokenSource = strictArtist ? candArtistNorm : `${candArtistNorm} ${candTitleFull}`;
        const candArtistTokenSet = new Set(
          candTokenSource.split(' ').filter((t) => t.length >= 2 && !ARTIST_STOPWORDS.has(t)),
        );
        const artistHits = wantArtistTokens.filter((t) => candArtistTokenSet.has(t)).length;
        if (wantArtistTokens.length > 0 && artistHits / wantArtistTokens.length >= 0.5) {
          score += 15;
        } else {
          return -Infinity;
        }
      }
    }
  }

  // Duration proximity bonus / mismatch penalty
  const targetDur = Number(duration) || 0;
  const candDur = Number(song.duration) || 0;
  if (targetDur > 0 && candDur > 0) {
    const diff = Math.abs(candDur - targetDur);
    if (diff <= 3) score += 30;
    else if (diff <= 6) score += 20;
    else if (diff <= 12) score += 5;
    else if (diff > 180) return -Infinity;
    else if (diff > 60) score -= 45;
    else if (diff > 25) score -= 25;
  }

  // Album proximity bonus when both sides have album metadata
  const wantAlbumNorm = normalizeMatchText(stripTrackDecorations(album, false));
  const candAlbumNorm = normalizeMatchText(stripTrackDecorations(song.album || '', false));
  if (wantAlbumNorm && candAlbumNorm) {
    if (candAlbumNorm === wantAlbumNorm) {
      score += 15;
    } else if (hasPhrase(candAlbumNorm, wantAlbumNorm) || hasPhrase(wantAlbumNorm, candAlbumNorm)) {
      score += 8;
    }
  }

  return score >= 50 ? score : -Infinity;
}

/**
 * Pick the best YouTube Music song match for a cross-addon track lookup.
 * Rejects unrelated songs, artist mismatches, and unwanted variants (lyrics, karaoke, cover, live, remix, etc.).
 */
export function pickBestSongMatch(songs, opts = {}) {
  let best = null;
  let bestScore = -Infinity;
  for (const song of Array.isArray(songs) ? songs : []) {
    const score = scoreSongMatch(song, opts);
    if (score > bestScore) {
      bestScore = score;
      best = song;
    }
  }
  return best;
}

/**
 * Rank strict official-music-video candidates when YouTube Music's `next` response lacks a counterpart
 * (for example, unauthenticated or non-Premium sessions).
 */
export function rankVideoMatches(videos, opts = {}) {
  return (Array.isArray(videos) ? videos : [])
    .map((video) => ({ video, score: scoreSongMatch(video, { ...opts, videoMode: true, strictArtist: true }) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.video);
}

/**
 * Extract YouTube Music's official Song <-> Video counterpart videoId from a WEB_REMIX `next` response.
 * Mirrors OpenTune's SongComments.counterpart logic.
 */
export function extractCounterpartVideoId(nextRoot, songId) {
  const target = String(songId || '').trim();
  if (!nextRoot || typeof nextRoot !== 'object' || !target) return null;

  const stack = [nextRoot];
  const seen = new Set();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
      }
      continue;
    }

    const wrapper = node.playlistPanelVideoWrapperRenderer;
    if (wrapper && typeof wrapper === 'object') {
      const primary = wrapper.primaryRenderer?.playlistPanelVideoRenderer?.videoId;
      if (primary === target && Array.isArray(wrapper.counterpart)) {
        for (const entry of wrapper.counterpart) {
          const other = entry?.counterpartRenderer?.playlistPanelVideoRenderer?.videoId;
          if (typeof other === 'string' && other && other !== target) {
            return other;
          }
        }
      }
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }

  return null;
}

/**
 * Extract official label-linked music videos (`MUSIC_VIDEO_TYPE_OMV`) from a YouTube Music
 * `WEB_REMIX` `/youtubei/v1/search` response, strictly excluding `MUSIC_VIDEO_TYPE_UGC`
 * (lyric videos, fan uploads, covers, live clips) and `MUSIC_VIDEO_TYPE_ATV` (square art tracks).
 */
export function extractOfficialMusicVideosFromSearch(searchRoot, excludeId = '') {
  if (!searchRoot || typeof searchRoot !== 'object') return [];
  const skipId = String(excludeId || '').trim();
  const out = [];
  const seenIds = new Set();
  const stack = [searchRoot];
  const visited = new Set();

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
      }
      continue;
    }

    const r = node.musicResponsiveListItemRenderer;
    if (r && typeof r === 'object') {
      const playEp =
        r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint;
      const vid =
        r.playlistItemData?.videoId ||
        playEp?.watchEndpoint?.videoId ||
        r.navigationEndpoint?.watchEndpoint?.videoId;
      const rawJson = JSON.stringify(r);
      const mvt =
        playEp?.watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType ||
        rawJson.match(/"musicVideoType"\s*:\s*"(MUSIC_VIDEO_TYPE_[A-Z_]+)"/)?.[1] ||
        '';

      if (
        typeof vid === 'string' &&
        vid &&
        vid !== skipId &&
        !seenIds.has(vid) &&
        mvt === 'MUSIC_VIDEO_TYPE_OMV'
      ) {
        const cols = (r.flexColumns || []).map((c) =>
          (c?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [])
            .map((run) => run?.text || '')
            .join(''),
        );
        const title = String(cols[0] || '').trim();
        const subtitleParts = String(cols[1] || '')
          .split('•')
          .map((p) => p.trim())
          .filter(Boolean);
        let duration = 0;
        const artistParts = [];
        for (const part of subtitleParts) {
          if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(part)) {
            duration = parseDurationSeconds({ duration: part });
          } else if (!/\bviews?\b|\bplays?\b|\bvisningar\b/i.test(part)) {
            artistParts.push(part);
          }
        }
        if (title) {
          seenIds.add(vid);
          out.push({
            id: vid,
            title,
            artist: artistParts.join(', '),
            duration,
            musicVideoType: mvt,
          });
        }
      }
      continue;
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }

  return out;
}

export function mapTrackNode(item) {
  if (!item) return null;
  const id = item.id || item.video_id || item.videoId || item.endpoint?.payload?.videoId;
  if (!id || typeof id !== 'string') return null;

  const artistsArr = Array.isArray(item.artists) && item.artists.length
    ? item.artists
    : Array.isArray(item.authors) && item.authors.length
      ? item.authors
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

export function findFirstKey(root, targetKey) {
  if (!root || typeof root !== 'object') return null;
  const stack = [root];
  const seen = new Set();
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
      }
      continue;
    }
    if (targetKey in node && node[targetKey] && typeof node[targetKey] === 'object') {
      return node[targetKey];
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return null;
}

export function isLoggedInResponse(data) {
  const services = data?.responseContext?.serviceTrackingParams;
  if (!Array.isArray(services)) return null;
  for (const svc of services) {
    for (const p of svc?.params || []) {
      if (p?.key === 'logged_in') return p.value === '1';
    }
  }
  return null;
}

/**
 * Extracts library playlists from a raw WEB_REMIX `browse` response (`FEmusic_liked_playlists`),
 * avoiding youtubei.js parser crashes on newer ItemSection / viewModel layouts.
 */
export function extractPlaylistsFromBrowseJson(root) {
  const playlists = [];
  let likesMeta = null;
  const seenIds = new Set();
  const stack = [root];
  const visited = new Set();

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || visited.has(node)) continue;
    visited.add(node);

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
      }
      continue;
    }

    const twoRow = node.musicTwoRowItemRenderer;
    const listRow = node.musicResponsiveListItemRenderer;
    const item = twoRow || listRow;
    if (item && typeof item === 'object') {
      const nav = item.navigationEndpoint || {};
      const browseId = String(nav?.browseEndpoint?.browseId || '').trim();
      const playlistId = String(
        nav?.watchPlaylistEndpoint?.playlistId ||
          item.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchPlaylistEndpoint?.playlistId ||
          '',
      ).trim();
      const pageType = String(
        nav?.browseEndpoint?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType || '',
      );
      const rawId = browseId || playlistId;
      if (rawId && !/^(UC|MPRE|MPLA|FE|@)/.test(rawId) && pageType !== 'MUSIC_PAGE_TYPE_ARTIST' && pageType !== 'MUSIC_PAGE_TYPE_ALBUM') {
        const cleanId = rawId.replace(/^VL/, '');
        const title =
          textOf(item.title) ||
          textOf(item.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text) ||
          '';
        const subtitle =
          textOf(item.subtitle) ||
          textOf(item.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text) ||
          '';
        const thumbs =
          item.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
          item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ||
          [];
        const artworkURL = pickBestThumbnail(thumbs);
        const countMatch = subtitle.match(/(\d[\d,\s]*)\s*(?:songs?|tracks?|låtar|videos?)/i);
        const trackCount = countMatch ? Number.parseInt(countMatch[1].replace(/[^\d]/g, ''), 10) || 0 : 0;

        if (cleanId === 'LM') {
          likesMeta = { artworkURL, trackCount };
        } else if (
          cleanId &&
          cleanId !== 'SE' &&
          title &&
          !/^(profile|artist|channel)\b/i.test(subtitle.trim()) &&
          (pageType === 'MUSIC_PAGE_TYPE_PLAYLIST' || /^(VL|PL|OLAK|RD)/.test(rawId) || /^playlist\b/i.test(subtitle.trim())) &&
          !seenIds.has(cleanId)
        ) {
          seenIds.add(cleanId);
          playlists.push({
            id: cleanId,
            title,
            author: subtitle.replace(/^playlist\s*[•·-]\s*/i, '').trim() || 'YouTube Music',
            authorId: null,
            description: '',
            artworkURL,
            trackCount,
            permalinkUrl: `https://music.youtube.com/playlist?list=${encodeURIComponent(cleanId)}`,
          });
        }
      }
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }

  return { playlists, likesMeta };
}

export class YouTubeAddonClient {
  constructor(options = {}) {
    ensureSafeVmEval();
    this.innertubeFactory = options.innertubeFactory || ((opts) => Innertube.create(opts));
    this.fetchImpl = options.fetchImpl || fetch;
    this.streamProxyMode = (options.streamProxyMode || process.env.YT_STREAM_PROXY || 'always').toLowerCase();
    this.sessions = new Map();
    this.homeCache = new Map();
    this.matchCache = new Map();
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

  async _postMusicWebRemix(endpoint, extraBody = {}, authToken = '', authUser = '0') {
    const { cookie, pageId } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) return null;
    const authHeader = buildSapisidAuthorization(cookie, 'https://music.youtube.com');
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': DEFAULT_UA,
      Cookie: cookie,
      Authorization: authHeader,
      Origin: 'https://music.youtube.com',
      Referer: 'https://music.youtube.com/',
      'X-Origin': 'https://music.youtube.com',
      'X-YouTube-Client-Name': '67',
      'X-YouTube-Client-Version': WEB_REMIX_VERSION,
      'X-Goog-AuthUser': String(authUser),
    };
    if (pageId) headers['X-Goog-PageId'] = pageId;
    return this.fetchImpl(`https://music.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        context: {
          client: {
            clientName: 'WEB_REMIX',
            clientVersion: WEB_REMIX_VERSION,
            hl: 'en',
            gl: 'US',
          },
        },
        ...extraBody,
      }),
    });
  }

  async getMe(authToken) {
    const { cookie } = normalizeCookie(authToken);
    if (!hasYouTubeSessionCookie(cookie)) return null;

    // 1. Direct YTMUSIC account_menu call with SAPISIDHASH (try AuthUser 0, then 1 & 2 for multi-login jars)
    for (const authUser of ['0', '1', '2']) {
      try {
        const res = await this._postMusicWebRemix('account/account_menu', {}, authToken, authUser);
        if (!res) break;
        if (res.ok) {
          const data = await res.json();
          const renderer = findFirstKey(data, 'activeAccountHeaderRenderer');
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
          if (authUser === '0') {
            console.warn(
              '[youtube-addon] account_menu had no activeAccountHeaderRenderer (logged_in=',
              isLoggedInResponse(data),
              ')',
            );
          }
        } else if (authUser === '0') {
          console.warn('[youtube-addon] direct account_menu HTTP', res.status);
        }
      } catch (err) {
        if (authUser === '0') {
          console.warn('[youtube-addon] direct account_menu failed:', err instanceof Error ? err.message : String(err));
        }
        break;
      }
    }

    // 2. Fallback via raw browse logged_in check (avoids youtubei.js ItemSection parser crashes)
    try {
      const browseRes = await this._postMusicWebRemix('browse', { browseId: 'FEmusic_liked_playlists' }, authToken, '0');
      if (browseRes?.ok) {
        const data = await browseRes.json();
        if (isLoggedInResponse(data) === true) {
          return { id: 'ytm-user', name: 'YouTube Music', username: 'YouTube Music', avatarUrl: null };
        }
      }
    } catch {
      /* ignore */
    }

    // 3. Last-resort fallback via youtubei.js
    try {
      const yt = await this.getSession(authToken);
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
      return null;
    }
  }

  _evictSession(authToken) {
    const key = this._authKey(authToken);
    if (key && key !== 'anon') {
      this.sessions.delete(key);
      this.homeCache.delete(key);
    }
  }

  /**
   * Refreshes Google's rotating short-lived session cookies (__Secure-1PSIDTS / __Secure-3PSIDTS / SIDCC)
   * via `POST https://accounts.google.com/RotateCookies` and returns the updated cookie string + next refresh time.
   */
  async refreshAuth(authToken) {
    const raw = String(authToken || '').trim();
    const { cookie, pageId } = normalizeCookie(raw);
    if (!hasYouTubeSessionCookie(cookie)) {
      throw Object.assign(new Error('YouTube Music sign-in required'), { status: 401 });
    }

    let nextCookie = cookie;
    try {
      const res = await this.fetchImpl('https://accounts.google.com/RotateCookies', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': DEFAULT_UA,
          Cookie: cookie,
          Origin: 'https://music.youtube.com',
          Referer: 'https://music.youtube.com/',
        },
        body: '[000,"-0"]',
      });
      const setCookies =
        typeof res.headers?.getSetCookie === 'function'
          ? res.headers.getSetCookie()
          : res.headers?.get?.('set-cookie')
            ? [res.headers.get('set-cookie')]
            : [];
      if (setCookies.length > 0) {
        const { cookie: merged, updatedNames } = mergeSetCookiesIntoCookieHeader(cookie, setCookies);
        if (updatedNames.length > 0) {
          nextCookie = merged;
          console.info('[youtube-addon] rotated cookies:', updatedNames.join(', '));
        }
      } else if (!res.ok) {
        console.warn('[youtube-addon] RotateCookies returned HTTP', res.status);
      }
    } catch (err) {
      console.warn('[youtube-addon] RotateCookies failed:', err instanceof Error ? err.message : String(err));
    }

    const nextToken = raw.startsWith('{') && pageId ? JSON.stringify({ cookie: nextCookie, pageId }) : nextCookie;
    this._evictSession(raw);
    this._evictSession(nextToken);

    const user = await this.getMe(nextToken);
    if (!user) {
      throw Object.assign(new Error('YouTube Music session has expired — please update your cookie'), { status: 401 });
    }

    return {
      token: nextToken,
      refreshToken: nextToken,
      expiresAt: Date.now() + 12 * 3600 * 1000,
      accountName: user.name || user.username,
      avatarUrl: user.avatarUrl || null,
    };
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
    const max = Math.max(1, Math.min(100, Number(limit) || 30));

    // 1. Direct WEB_REMIX browse of FEmusic_liked_playlists (immune to youtubei.js ItemSection / viewModel crashes)
    try {
      const res = await this._postMusicWebRemix('browse', { browseId: 'FEmusic_liked_playlists' }, authToken, '0');
      if (res) {
        if (res.status === 401 || res.status === 403) {
          this._evictSession(authToken);
          throw Object.assign(new Error('YouTube Music session expired — please update your cookie'), { status: 401 });
        }
        if (res.ok) {
          const data = await res.json();
          if (isLoggedInResponse(data) === false) {
            this._evictSession(authToken);
            throw Object.assign(new Error('YouTube Music session expired — please update your cookie'), { status: 401 });
          }
          const extracted = extractPlaylistsFromBrowseJson(data);
          if (extracted.likesMeta?.artworkURL) likesEntry.artworkURL = extracted.likesMeta.artworkURL;
          if (extracted.likesMeta?.trackCount > 0) likesEntry.trackCount = extracted.likesMeta.trackCount;
          for (const pl of extracted.playlists) {
            if (!playlists.some((p) => p.id === pl.id)) playlists.push(pl);
          }
          if (playlists.length > 1 || extracted.likesMeta) {
            return { playlists: playlists.slice(0, max) };
          }
        }
      }
    } catch (err) {
      if (Number(err?.status) === 401) throw err;
      console.warn('[youtube-addon] direct FEmusic_liked_playlists failed:', err instanceof Error ? err.message : String(err));
    }

    // 2. Fallback via youtubei.js
    try {
      const yt = await this.getSession(authToken);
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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn('[youtube-addon] getLibraryPlaylists fallback failed:', msg);
      if (isAuthFailureError(err)) {
        this._evictSession(authToken);
        throw Object.assign(new Error('YouTube Music session expired — please update your cookie'), { status: 401 });
      }
    }

    return { playlists: playlists.slice(0, max) };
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

  async _fetchPlayerInfo(yt, videoId, { forVideo = false } = {}) {
    const clients = ['IOS', 'YTMUSIC', 'ANDROID_VR', 'WEB'];
    let lastError = null;
    let bestFallback = null;
    let bestFallbackHeight = -1;

    for (const client of clients) {
      try {
        const info = await yt.getBasicInfo(videoId, { client });
        const formats = [
          ...(info?.streaming_data?.adaptive_formats || []),
          ...(info?.streaming_data?.formats || []),
        ];
        const playable = formats.filter(
          (f) => f && !f.is_drm && (f.url || f.signature_cipher || f.cipher),
        );
        if (playable.length === 0) continue;

        if (!forVideo) {
          return { info, formats: playable, client };
        }

        const widescreenHeights = playable
          .filter(
            (f) =>
              f.has_video &&
              (Number(f.height) || 0) > 0 &&
              (Number(f.width) || 0) / (Number(f.height) || 1) >= 1.2,
          )
          .map((f) => Number(f.height) || 0);
        const maxH = widescreenHeights.length ? Math.max(...widescreenHeights) : 0;

        // Square 1:1 art-tracks have no widescreen formats on any client; exit immediately without 4 roundtrips.
        const hasSquareHd = playable.some(
          (f) =>
            f.has_video &&
            (Number(f.height) || 0) >= 720 &&
            (Number(f.width) || 0) / (Number(f.height) || 1) < 1.2,
        );
        if (maxH === 0 && hasSquareHd) {
          return { info, formats: playable, client };
        }

        if (maxH >= 1080 && widescreenHeights.length >= 2) {
          return { info, formats: playable, client };
        }

        if (maxH > bestFallbackHeight || !bestFallback) {
          bestFallback = { info, formats: playable, client };
          bestFallbackHeight = maxH;
        }
      } catch (err) {
        lastError = err;
      }
    }

    if (bestFallback) return bestFallback;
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
    let yt = await this.getSession(authToken);
    let playerData;
    try {
      playerData = await this._fetchPlayerInfo(yt, String(trackId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (authToken) {
        console.warn('[youtube-addon] getStream failed, retrying after cookie rotation:', trackId, msg);
        const refreshed = await this.refreshAuth(authToken).catch(() => null);
        if (refreshed?.token) {
          yt = await this.getSession(refreshed.token);
          playerData = await this._fetchPlayerInfo(yt, String(trackId));
        } else {
          this._evictSession(authToken);
          throw Object.assign(new Error('YouTube Music session expired or stream unavailable'), {
            status: isAuthFailureError(err) ? 401 : Number(err?.status) || 502,
          });
        }
      } else {
        throw err;
      }
    }
    const { info, formats } = playerData;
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

  async _fetchCounterpartVideoId(songId, authToken = '') {
    const cleanId = String(songId || '').trim();
    if (!cleanId) return null;
    try {
      const { cookie, pageId } = normalizeCookie(authToken);
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_UA,
        Origin: 'https://music.youtube.com',
        Referer: `https://music.youtube.com/watch?v=${encodeURIComponent(cleanId)}`,
        'X-Origin': 'https://music.youtube.com',
        'X-YouTube-Client-Name': '67',
        'X-YouTube-Client-Version': WEB_REMIX_VERSION,
      };
      if (hasYouTubeSessionCookie(cookie)) {
        const authHeader = buildSapisidAuthorization(cookie, 'https://music.youtube.com');
        headers.Cookie = cookie;
        if (authHeader) headers.Authorization = authHeader;
        headers['X-Goog-AuthUser'] = '0';
        if (pageId) headers['X-Goog-PageId'] = pageId;
      }

      const res = await this.fetchImpl('https://music.youtube.com/youtubei/v1/next?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: WEB_REMIX_VERSION,
              hl: 'en',
              gl: 'US',
            },
          },
          videoId: cleanId,
          playlistId: `RDAMVM${cleanId}`,
          isAudioOnly: true,
        }),
      });
      if (!res.ok) {
        console.warn('[youtube-addon] counterpart lookup failed:', res.status, cleanId);
        return null;
      }
      const data = await res.json();
      return extractCounterpartVideoId(data, cleanId);
    } catch (err) {
      console.warn('[youtube-addon] counterpart lookup error:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /**
   * Matches an external track (e.g. from a metadata-only add-on) to the exact official YouTube Music song.
   * 1. ISRC search first (if valid ISRC is provided) — verified against title/artist/duration when present.
   * 2. Strict metadata search (`title + artist`, then optional `album` / stripped title fallback) using `pickBestSongMatch`.
   */
  async matchTrack({ title = '', artist = '', album = '', duration = 0, isrc = '', authToken = '' } = {}) {
    const cleanIsrc = normalizeIsrc(isrc);
    const searchTitle = String(title || '').trim();
    const searchArtist = String(artist || '').trim();
    const searchAlbum = String(album || '').trim();
    const targetDur = Number(duration) || 0;
    if (!cleanIsrc && !searchTitle) return null;

    const cacheKey = cleanIsrc
      ? `isrc:${cleanIsrc}`
      : `meta:${normalizeMatchText(searchTitle)}|${normalizeMatchText(searchArtist)}|${normalizeMatchText(searchAlbum)}|${Math.round(targetDur)}`;
    const now = Date.now();
    const cached = this.matchCache.get(cacheKey);
    if (cached && now - cached.ts < 6 * 3600 * 1000) {
      return cached.result;
    }

    const remember = (result) => {
      if (this.matchCache.size >= 1000) {
        const firstKey = this.matchCache.keys().next().value;
        if (firstKey !== undefined) this.matchCache.delete(firstKey);
      }
      this.matchCache.set(cacheKey, { ts: now, result });
      return result;
    };

    const matchOpts = { title: searchTitle, artist: searchArtist, album: searchAlbum, duration: targetDur };

    // 1. ISRC search first (YouTube Music indexes official label releases by ISRC)
    if (cleanIsrc) {
      try {
        const isrcRes = await this.search(cleanIsrc, { type: 'tracks', limit: 5, authToken });
        const candidates = (isrcRes?.tracks || []).filter((t) => t && t.id && t.playable !== false);
        if (candidates.length > 0) {
          if (!searchTitle) {
            return remember({ track: candidates[0], matchedBy: 'isrc' });
          }
          const verified = pickBestSongMatch(candidates, matchOpts);
          if (verified) {
            return remember({ track: verified, matchedBy: 'isrc' });
          }
        }
      } catch (err) {
        console.warn('[youtube-addon] matchTrack ISRC search failed:', cleanIsrc, err instanceof Error ? err.message : String(err));
      }
    }

    // 2. Strict metadata matching: title + artist (+ optional album / clean title fallback)
    if (!searchTitle) return null;
    try {
      const primaryQuery = `${searchTitle} ${searchArtist}`.trim();
      const found = await this.search(primaryQuery, { type: 'tracks', limit: 10, authToken });
      let matched = pickBestSongMatch(found?.tracks || [], matchOpts);

      if (!matched && searchAlbum) {
        const albumQuery = `${searchTitle} ${searchArtist} ${searchAlbum}`.trim();
        const albumFound = await this.search(albumQuery, { type: 'tracks', limit: 6, authToken });
        matched = pickBestSongMatch(albumFound?.tracks || [], matchOpts);
      }

      if (!matched) {
        const cleanTitle = stripTrackDecorations(searchTitle, false);
        const primaryArtist = splitArtistNames(searchArtist)[0] || searchArtist;
        const cleanQuery = `${cleanTitle} ${primaryArtist}`.trim();
        if (cleanQuery && cleanQuery.toLowerCase() !== primaryQuery.toLowerCase()) {
          const cleanFound = await this.search(cleanQuery, { type: 'tracks', limit: 8, authToken });
          matched = pickBestSongMatch(cleanFound?.tracks || [], matchOpts);
        }
      }

      if (matched) {
        return remember({ track: matched, matchedBy: 'metadata' });
      }
    } catch (err) {
      console.warn('[youtube-addon] matchTrack metadata search failed:', err instanceof Error ? err.message : String(err));
    }

    return null;
  }

  async _fetchOfficialMusicVideoId(songId, meta = {}, authToken = '') {
    let targetTitle = String(meta.title || '').trim();
    let targetArtist = String(meta.artist || '').trim();
    let targetDuration = Number(meta.duration) || 0;
    if (!targetTitle || !targetArtist) {
      const track = await this.getTrack(songId, authToken).catch(() => null);
      targetTitle = targetTitle || String(track?.title || '').trim();
      targetArtist = targetArtist || String(track?.artist || '').trim();
      targetDuration = targetDuration || Number(track?.duration) || 0;
    }
    if (!targetTitle || !targetArtist) return null;

    try {
      const { cookie, pageId } = normalizeCookie(authToken);
      const headers = {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_UA,
        Origin: 'https://music.youtube.com',
        Referer: 'https://music.youtube.com/',
        'X-Origin': 'https://music.youtube.com',
        'X-YouTube-Client-Name': '67',
        'X-YouTube-Client-Version': WEB_REMIX_VERSION,
      };
      if (hasYouTubeSessionCookie(cookie)) {
        const authHeader = buildSapisidAuthorization(cookie, 'https://music.youtube.com');
        headers.Cookie = cookie;
        if (authHeader) headers.Authorization = authHeader;
        headers['X-Goog-AuthUser'] = '0';
        if (pageId) headers['X-Goog-PageId'] = pageId;
      }

      const res = await this.fetchImpl('https://music.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB_REMIX',
              clientVersion: WEB_REMIX_VERSION,
              hl: 'en',
              gl: 'US',
            },
          },
          query: `${targetTitle} ${targetArtist}`.trim(),
          // YouTube Music catalog Videos filter; only items tagged MUSIC_VIDEO_TYPE_OMV by Google/label are accepted.
          params: 'EgWKAQIQAWoKEAMQBBAJEAoQBQ==',
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const omvCandidates = extractOfficialMusicVideosFromSearch(data, songId);
      if (!omvCandidates.length) return null;
      const ranked = rankVideoMatches(omvCandidates, {
        title: targetTitle,
        artist: targetArtist,
        duration: targetDuration,
      });
      return ranked[0]?.id || null;
    } catch (err) {
      console.warn('[youtube-addon] OMV catalog lookup error:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async getVideo(
    trackId,
    { maxHeight = 2160, codecs = '', authToken = '', title = '', artist = '', album = '', duration = 0, isrc = '' } = {},
  ) {
    const yt = await this.getSession(authToken);
    const tryResolve = async (candidateId) => {
      const { formats, client } = await this._fetchPlayerInfo(yt, String(candidateId), { forVideo: true });
      const picked = pickBestVideoFormats(formats, { maxHeight, codecs });
      if (!picked) return null;
      const videoUrl = await this._decipherFormatUrl(yt, picked.video);
      if (!videoUrl) return null;
      const audioUrl = picked.audio ? await this._decipherFormatUrl(yt, picked.audio) : null;
      const videoMimeType = String(picked.video.mime_type || 'video/mp4').split(';')[0].trim();
      const audioMimeType = picked.audio ? String(picked.audio.mime_type || 'audio/mp4').split(';')[0].trim() : null;
      const width = Number(picked.video.width) || 0;
      const height = Number(picked.video.height) || 0;
      const videoCodec = detectVideoCodecFamily(picked.video.mime_type);
      const videoBitrate = Math.round((Number(picked.video.bitrate || picked.video.average_bitrate) || 0) / 1000);
      console.info(
        `[youtube-addon] resolved video ${candidateId}: ${width}x${height} ${videoCodec} (${videoBitrate}kbps via ${client || 'innertube'})`,
      );
      return {
        videoId: String(candidateId),
        url: audioUrl ? null : videoUrl,
        videoUrl,
        videoMimeType,
        videoCodec,
        videoBitrate,
        audioUrl,
        audioMimeType,
        width,
        height,
        expiresAt: new Date(Date.now() + 5 * 3600 * 1000).toISOString(),
      };
    };

    const resolveFromSongId = async (songId, meta = {}) => {
      const direct = await tryResolve(songId).catch(() => null);
      if (direct) return direct;

      // 1. Authoritative Song <-> Video counterpart link from YouTube Music `/next` (signed-in Premium sessions).
      const counterpartId = await this._fetchCounterpartVideoId(songId, authToken);
      if (counterpartId) {
        const counterpartVideo = await tryResolve(counterpartId).catch(() => null);
        if (counterpartVideo) return counterpartVideo;
      }

      // 2. Non-Premium / signed-out sessions where `/next` omits counterparts:
      // query YouTube Music's catalog and accept ONLY Google/label-tagged `MUSIC_VIDEO_TYPE_OMV` (never UGC/lyric videos).
      const omvId = await this._fetchOfficialMusicVideoId(songId, meta, authToken);
      if (omvId) {
        const omvVideo = await tryResolve(omvId).catch(() => null);
        if (omvVideo) return omvVideo;
      }
      return null;
    };

    const isLookup = !trackId || trackId === 'lookup';
    if (!isLookup) {
      return resolveFromSongId(String(trackId), { title, artist, duration });
    }

    // Cross-addon track: first match the official song (ISRC-first + strict metadata), then resolve its official MV.
    const searchTitle = String(title || '').trim();
    const searchArtist = String(artist || '').trim();
    if (!searchTitle && !normalizeIsrc(isrc)) return null;
    try {
      const matchedResult = await this.matchTrack({
        title: searchTitle,
        artist: searchArtist,
        album,
        duration,
        isrc,
        authToken,
      });
      const matched = matchedResult?.track || null;
      if (!matched?.id) {
        console.info('[youtube-addon] getVideo lookup: no matching song for', JSON.stringify({ title: searchTitle, artist: searchArtist, isrc: isrc || undefined }));
        return null;
      }
      const video = await resolveFromSongId(matched.id, {
        title: matched.title,
        artist: matched.artist,
        duration: matched.duration || duration,
      });
      if (!video) {
        console.info('[youtube-addon] getVideo lookup: no official music video found for song', matched.id, JSON.stringify(matched.title));
      }
      return video;
    } catch (err) {
      console.warn('[youtube-addon] getVideo lookup error:', err instanceof Error ? err.message : String(err));
      return null;
    }
  }
}
