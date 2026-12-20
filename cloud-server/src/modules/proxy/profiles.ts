import type { ProxyProfile } from './schemas.js';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Builds sanitized upstream request headers applying service-specific profiles
 * (replacing browser extension DNR rules for YTM, BotGuard, Spotify, Apple, Lyrics, Addons).
 * Sensitive credentials are kept only in RAM for the duration of the upstream request.
 */
export function buildUpstreamHeaders(
  url: URL,
  profile: ProxyProfile,
  callerHeaders: Record<string, string> = {}
): Record<string, string> {
  const out: Record<string, string> = {};
  const lowerKeys = new Set<string>();

  for (const [rawKey, val] of Object.entries(callerHeaders)) {
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || HOP_BY_HOP_HEADERS.has(lower)) continue;
    // Strip CRLF injection attempts
    if (/[\r\n]/.test(key) || /[\r\n]/.test(val)) continue;
    out[lower] = val;
    lowerKeys.add(lower);
  }

  const setIfMissing = (key: string, value: string) => {
    if (!lowerKeys.has(key)) {
      out[key] = value;
      lowerKeys.add(key);
    }
  };

  const isYoutubeStaticAsset =
    (url.hostname === 'www.youtube.com' || url.hostname === 'youtube.com') &&
    (url.pathname === '/iframe_api' ||
      url.pathname === '/sw.js_data' ||
      url.pathname.startsWith('/s/player/'));

  switch (profile) {
    case 'ytm':
      if (!isYoutubeStaticAsset) {
        const ytOrigin =
          url.hostname === 'www.youtube.com' && url.pathname.startsWith('/youtubei/')
            ? 'https://www.youtube.com'
            : 'https://music.youtube.com';
        setIfMissing('origin', ytOrigin);
        setIfMissing('referer', `${ytOrigin}/`);
        setIfMissing('x-origin', ytOrigin);
      }
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'yt_web':
      if (!isYoutubeStaticAsset) {
        setIfMissing('origin', 'https://www.youtube.com');
        setIfMissing('referer', 'https://www.youtube.com/');
        setIfMissing('x-origin', 'https://www.youtube.com');
      }
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'yt_botguard':
      setIfMissing('origin', 'https://www.youtube.com');
      setIfMissing('referer', 'https://www.youtube.com/');
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'yt_stream':
      // Native clients (VISIONOS, IOS, ANDROID*) fail with 403 when browser Origin/Referer
      // headers are present; WEB_REMIX expects music.youtube.com; other web streams expect www.youtube.com.
      if (isNativeYouTubeStream(url)) {
        delete out['origin'];
        delete out['referer'];
      } else if (
        url.hostname.endsWith('googlevideo.com') &&
        url.searchParams.get('c') === 'WEB_REMIX'
      ) {
        setIfMissing('origin', 'https://music.youtube.com');
        setIfMissing('referer', 'https://music.youtube.com/');
      } else {
        setIfMissing('origin', 'https://www.youtube.com');
        setIfMissing('referer', 'https://www.youtube.com/');
      }
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'spotify':
      setIfMissing('origin', 'https://open.spotify.com');
      setIfMissing('referer', 'https://open.spotify.com/');
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'apple':
      setIfMissing('origin', 'https://music.apple.com');
      setIfMissing('referer', 'https://music.apple.com/');
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'lyrics':
      if (url.hostname.endsWith('musixmatch.com')) {
        setIfMissing('cookie', 'mxm_bab=AB');
      }
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;

    case 'addon':
      setIfMissing('user-agent', 'BitChord/v1.8.1');
      break;

    case 'none':
    default:
      // Auto-apply native googlevideo fix even if caller used 'none'
      if (isNativeYouTubeStream(url)) {
        delete out['origin'];
        delete out['referer'];
      }
      setIfMissing('user-agent', DEFAULT_BROWSER_UA);
      break;
  }

  return out;
}

function isNativeYouTubeStream(url: URL): boolean {
  if (!url.hostname.endsWith('googlevideo.com')) return false;
  const client = (url.searchParams.get('c') ?? '').toUpperCase();
  return client === 'VISIONOS' || client === 'IOS' || client.startsWith('ANDROID');
}

export function stripCrossOriginAuthHeaders(headers: Record<string, string>): Record<string, string> {
  const next = { ...headers };
  delete next['authorization'];
  delete next['cookie'];
  return next;
}

export function extractSafeResponseHeaders(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const result: Record<string, string> = {};
  const allowed = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
    'cache-control',
    'retry-after',
    'x-opentune-paused',
  ];
  for (const key of allowed) {
    const val = headers[key];
    if (typeof val === 'string') {
      result[key] = val;
    } else if (Array.isArray(val) && val.length > 0) {
      result[key] = val.join(', ');
    }
  }
  return result;
}
