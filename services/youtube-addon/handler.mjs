import { createMediaSigner } from './mediaProxy.mjs';

// Exact Simple Icons YouTube Music path (nonzero winding with counter-clockwise cutouts):
// renders in brand red (#FF0033) for <img> and as a crisp monochrome silhouette for CSS mask-image.
const YOUTUBE_MUSIC_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" role="img">
  <path fill="#FF0033" d="M12 0C5.376 0 0 5.376 0 12s5.376 12 12 12 12-5.376 12-12S18.624 0 12 0zm0 19.104c-3.924 0-7.104-3.18-7.104-7.104S8.076 4.896 12 4.896s7.104 3.18 7.104 7.104-3.18 7.104-7.104 7.104zm0-13.332c-3.432 0-6.228 2.796-6.228 6.228S8.568 18.228 12 18.228s6.228-2.796 6.228-6.228S15.432 5.772 12 5.772zM9.684 15.54V8.46L15.816 12l-6.132 3.54z"/>
</svg>`;

const LOGIN_INSTRUCTIONS = [
  '1. Open https://music.youtube.com in your browser and sign in to your Google account.',
  '2. Open Developer Tools (F12) → Network tab → refresh the page.',
  '3. Click any request to music.youtube.com/youtubei/v1/... and copy the full "Cookie" request header value (must include SAPISID or __Secure-3PAPISID).',
  '4. Paste the Cookie string below and click Save.',
].join('\n');

export function buildManifest({ streamProxy = 'always' } = {}) {
  return {
    protocolVersion: 2,
    id: 'youtube',
    name: 'YouTube Music',
    version: '1.0.2',
    description: 'Stream songs, music videos, personalized home shelves, playlists, likes, and radio from YouTube Music',
    iconUrl: 'icon.svg?v=3',
    capabilities: [
      'audio_source',
      'video',
      'metadata',
      'related',
      'home',
      'playlists',
      'playlist_read',
      'playlist_add',
      'playlist_write',
      'library',
      'likes',
      'history',
      'search_suggestions',
    ],
    upgradeable: true,
    streamProxy,
    login: true,
    loginRequired: false,
    auth: {
      type: 'cookie',
      loginUrl: 'https://music.youtube.com',
      cookieDomains: ['youtube.com', '.youtube.com', 'music.youtube.com'],
      cookieName: 'SAPISID',
      refreshable: true,
      label: 'YouTube Music',
      instructions: LOGIN_INSTRUCTIONS,
    },
    allowDownloads: true,
    checkValidLossless: false,
    resources: ['search', 'stream'],
    settings: [
      {
        key: 'quality',
        label: 'Audio format',
        default: 'HIGH',
        options: [
          { label: 'High (Auto AAC / Opus)', value: 'HIGH' },
          { label: 'Opus (WebM)', value: 'OPUS' },
          { label: 'AAC (MP4)', value: 'AAC' },
          { label: 'Data Saver (Low)', value: 'LOW' },
        ],
      },
    ],
  };
}

function getBaseUrl(headers = {}) {
  const proto = String(headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(headers['x-forwarded-host'] || headers.host || '127.0.0.1:8791').split(',')[0].trim();
  return `${proto}://${host}`;
}

export function createAddonHandler({
  client,
  corsOrigin = '*',
  mediaSigner = createMediaSigner(),
  streamProxy = process.env.YT_STREAM_PROXY || 'always',
} = {}) {
  const manifest = buildManifest({ streamProxy });

  const baseHeaders = {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenTune-Addon-Auth',
    Vary: 'X-OpenTune-Addon-Auth',
  };

  const json = (status, data, cacheControl = 'no-store') => ({
    status,
    headers: {
      ...baseHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheControl,
    },
    body: JSON.stringify(data),
  });

  const wrapMediaUrl = (rawUrl, mimeType, headers, allowDirect = false) => {
    if (!rawUrl) return null;
    if (allowDirect || streamProxy === 'direct') return rawUrl;
    const token = mediaSigner.sign({ u: rawUrl, ct: mimeType || undefined });
    return `${getBaseUrl(headers)}/media/${token}`;
  };

  return async function handleRequest(method, rawUrl, headers = {}, rawBody = '') {
    const upper = String(method || 'GET').toUpperCase();
    if (upper === 'OPTIONS') {
      return { status: 204, headers: baseHeaders, body: '' };
    }

    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const authToken = String(headers['x-opentune-addon-auth'] || '').trim();
    const parseJsonBody = () => {
      if (!rawBody) return {};
      try {
        return JSON.parse(rawBody);
      } catch {
        return {};
      }
    };

    try {
      if (path === '/health' && upper === 'GET') {
        return json(200, { ok: true, service: 'youtube-addon', protocolVersion: 2 });
      }

      if (path === '/manifest.json' && upper === 'GET') {
        return json(200, manifest, 'public, max-age=300');
      }

      if (path === '/icon.svg' && upper === 'GET') {
        return {
          status: 200,
          headers: {
            ...baseHeaders,
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
          body: YOUTUBE_MUSIC_ICON_SVG,
        };
      }

      if (path === '/auth/me' && upper === 'GET') {
        if (!authToken) {
          return json(200, { authenticated: false }, 'no-store');
        }
        const user = await client.getMe(authToken);
        if (!user) {
          return json(200, { authenticated: false }, 'no-store');
        }
        return json(200, {
          authenticated: true,
          userId: user.id,
          accountName: user.name || user.username,
          avatarUrl: user.avatarUrl || null,
          expiresAt: Date.now() + 12 * 3600 * 1000,
          upgradeable: true,
          user,
        }, 'no-store');
      }

      if (path === '/auth/refresh' && upper === 'POST') {
        const body = parseJsonBody();
        const candidate = String(body.token || body.refreshToken || authToken || '').trim();
        if (!candidate) {
          return json(401, { error: 'Missing YouTube Music cookie to refresh' });
        }
        const refreshed = await client.refreshAuth(candidate);
        return json(200, refreshed, 'no-store');
      }

      if (path === '/search/suggestions' && upper === 'GET') {
        const q = url.searchParams.get('q') || '';
        const res = await client.getSearchSuggestions(q, authToken);
        return json(200, res, 'public, max-age=60');
      }

      if (path === '/search' && upper === 'GET') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return json(400, { error: 'Missing required query parameter: q' });
        const type = url.searchParams.get('type') || 'tracks';
        const limit = Number(url.searchParams.get('limit') || 20);
        const res = await client.search(q, { type, limit, authToken });
        return json(200, res, authToken ? 'private, no-store' : 'public, max-age=60');
      }

      if (path === '/match' && upper === 'GET') {
        const title = (url.searchParams.get('title') || '').trim();
        const artist = (url.searchParams.get('artist') || '').trim();
        const album = (url.searchParams.get('album') || '').trim();
        const duration = Number(url.searchParams.get('duration') || 0);
        const isrc = (url.searchParams.get('isrc') || '').trim();
        if (!title && !isrc) {
          return json(400, { error: 'Missing required query parameter: title or isrc' });
        }
        const matched = await client.matchTrack({ title, artist, album, duration, isrc, authToken });
        if (!matched?.track) {
          return json(404, { error: 'No matching track found' });
        }
        return json(200, matched, 'public, max-age=300');
      }

      const trackMatch = path.match(/^\/track\/([^/]+)$/);
      if (trackMatch && upper === 'GET') {
        const id = decodeURIComponent(trackMatch[1]);
        const track = await client.getTrack(id, authToken);
        if (!track) return json(404, { error: 'Track not found' });
        return json(200, { track }, 'public, max-age=300');
      }

      const artistMatch = path.match(/^\/artist\/([^/]+)$/);
      if (artistMatch && upper === 'GET') {
        const id = decodeURIComponent(artistMatch[1]);
        const limit = Number(url.searchParams.get('limit') || 20);
        const detail = await client.getArtist(id, limit, authToken);
        if (!detail) return json(404, { error: 'Artist not found' });
        return json(200, detail, 'public, max-age=300');
      }

      const albumMatch = path.match(/^\/album\/([^/]+)$/);
      if (albumMatch && upper === 'GET') {
        const id = decodeURIComponent(albumMatch[1]);
        const detail = await client.getAlbum(id, authToken);
        if (!detail) return json(404, { error: 'Album not found' });
        return json(200, detail, 'public, max-age=300');
      }

      const streamMatch = path.match(/^\/stream\/([^/]+)$/);
      if (streamMatch && upper === 'GET') {
        const id = decodeURIComponent(streamMatch[1]);
        const quality = url.searchParams.get('quality') || 'HIGH';
        const direct = url.searchParams.get('proxy') === '0';
        const stream = await client.getStream(id, { quality, authToken });
        return json(200, {
          ...stream,
          url: wrapMediaUrl(stream.url, stream.mimeType, headers, direct),
          proxied: !direct && streamProxy !== 'direct',
        });
      }

      const videoMatch = path.match(/^\/video\/([^/]+)$/);
      if (videoMatch && upper === 'GET') {
        const id = decodeURIComponent(videoMatch[1]);
        const maxHeight = Number(url.searchParams.get('maxHeight') || 2160);
        const codecs = url.searchParams.get('codecs') || '';
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const album = url.searchParams.get('album') || '';
        const duration = Number(url.searchParams.get('duration') || 0);
        const isrc = url.searchParams.get('isrc') || '';
        const direct = url.searchParams.get('proxy') === '0';
        const video = await client.getVideo(id, { maxHeight, codecs, authToken, title, artist, album, duration, isrc });
        if (!video) return json(404, { error: 'No music video available for this track' });
        return json(200, {
          ...video,
          url: wrapMediaUrl(video.url, video.videoMimeType, headers, direct),
          videoUrl: wrapMediaUrl(video.videoUrl, video.videoMimeType, headers, direct),
          audioUrl: wrapMediaUrl(video.audioUrl, video.audioMimeType, headers, direct),
          proxied: !direct && streamProxy !== 'direct',
        });
      }

      const relatedMatch = path.match(/^\/related\/([^/]+)$/);
      if (relatedMatch && upper === 'GET') {
        const id = decodeURIComponent(relatedMatch[1]);
        const limit = Number(url.searchParams.get('limit') || 20);
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const res = await client.getRelated(id, limit, authToken, { title, artist });
        return json(200, res, 'private, no-store');
      }

      if (path === '/home/shelves' && upper === 'GET') {
        const res = await client.getHomeShelves(authToken);
        return json(200, res, 'private, no-store');
      }

      const shelfMatch = path.match(/^\/home\/shelves\/([^/]+)$/);
      if (shelfMatch && upper === 'GET') {
        const shelfId = decodeURIComponent(shelfMatch[1]);
        const limit = Number(url.searchParams.get('limit') || 20);
        const res = await client.getHomeShelf(shelfId, limit, authToken);
        if (!res) return json(404, { error: 'Shelf not found' });
        return json(200, res, 'private, no-store');
      }

      if (path === '/library/playlists' && upper === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 30);
        const res = await client.getLibraryPlaylists(limit, authToken);
        return json(200, res, 'private, no-store');
      }

      if (path === '/library/likes' && upper === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 50);
        const res = await client.getLibraryLikes(limit, authToken);
        return json(200, res, 'private, no-store');
      }

      const likeMatch = path.match(/^\/library\/likes\/([^/]+)$/);
      if (likeMatch && (upper === 'POST' || upper === 'DELETE')) {
        const trackId = decodeURIComponent(likeMatch[1]);
        const res = await client.setTrackLiked(trackId, upper === 'POST', authToken);
        return json(200, res);
      }

      if (path === '/playlists' && upper === 'POST') {
        const body = parseJsonBody();
        const res = await client.createPlaylist({
          title: body.title,
          description: body.description,
          trackIds: body.trackIds || (body.trackId ? [body.trackId] : []),
          hint: {
            title: body.trackTitle || body.titleHint || '',
            artist: body.artist || '',
            duration: Number(body.duration || 0),
          },
          authToken,
        });
        return json(201, res);
      }

      const plMatch = path.match(/^\/playlist\/([^/]+)$/);
      if (plMatch && upper === 'GET') {
        const id = decodeURIComponent(plMatch[1]);
        const limit = Number(url.searchParams.get('limit') || 100);
        const res = await client.getPlaylist(id, limit, authToken);
        if (!res) return json(404, { error: 'Playlist not found' });
        return json(200, res, id === 'likes' ? 'private, no-store' : 'private, max-age=60');
      }
      if (plMatch && upper === 'DELETE') {
        const id = decodeURIComponent(plMatch[1]);
        const res = await client.deletePlaylist(id, authToken);
        return json(200, res);
      }

      const plTracksMatch = path.match(/^\/playlist\/([^/]+)\/tracks$/);
      if (plTracksMatch && upper === 'POST') {
        const id = decodeURIComponent(plTracksMatch[1]);
        const body = parseJsonBody();
        const ids = Array.isArray(body.trackIds) ? body.trackIds : body.trackId ? [body.trackId] : [];
        const res = await client.addTracksToPlaylist(id, ids, authToken, {
          title: body.title || '',
          artist: body.artist || '',
          duration: Number(body.duration || 0),
        });
        return json(200, res);
      }

      const plTrackDelMatch = path.match(/^\/playlist\/([^/]+)\/tracks\/([^/]+)$/);
      if (plTrackDelMatch && upper === 'DELETE') {
        const id = decodeURIComponent(plTrackDelMatch[1]);
        const trackId = decodeURIComponent(plTrackDelMatch[2]);
        const res = await client.removeTrackFromPlaylist(id, trackId, authToken);
        return json(200, res);
      }

      if (path === '/history/played' && upper === 'POST') {
        const body = parseJsonBody();
        const res = await client.reportPlayed(body.trackId, Number(body.playedSeconds) || 0, authToken);
        return json(200, res);
      }

      return json(404, { error: `Unknown endpoint: ${upper} ${path}` });
    } catch (err) {
      const status = Number(err?.status) || 500;
      const message = err instanceof Error ? err.message : String(err);
      if (status !== 404) {
        console.warn(`[youtube-addon] ${upper} ${path} -> HTTP ${status}: ${message}`);
      }
      return json(status, { error: message });
    }
  };
}
