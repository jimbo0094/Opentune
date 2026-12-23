// Exact Simple Icons Spotify path (nonzero winding with counter-clockwise cutouts):
// renders in brand green (#1ED760) for <img> and as a crisp monochrome silhouette for CSS mask-image.
const SPOTIFY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" role="img">
  <path fill="#1ED760" d="M12 0C5.4 0 0 5.4 0 12s5.4 12 12 12 12-5.4 12-12S18.66 0 12 0zm5.521 17.34c-.24.359-.66.48-1.021.24-2.82-1.74-6.36-2.101-10.561-1.141-.418.122-.779-.179-.899-.539-.12-.421.18-.78.54-.9 4.56-1.021 8.52-.6 11.64 1.32.42.18.479.659.301 1.02zm1.44-3.3c-.301.42-.841.6-1.262.3-3.239-1.98-8.159-2.58-11.939-1.38-.479.12-1.02-.12-1.14-.6-.12-.48.12-1.021.6-1.141C9.6 9.9 15 10.561 18.72 12.84c.361.181.54.78.241 1.2zm.12-3.36C15.24 8.4 8.82 8.16 5.16 9.301c-.6.179-1.2-.181-1.38-.721-.18-.601.18-1.2.72-1.381 4.26-1.26 11.28-1.02 15.721 1.621.539.3.719 1.02.419 1.56-.299.421-1.02.599-1.559.3z"/>
</svg>`;

const LOGIN_INSTRUCTIONS = [
  '1. Open https://open.spotify.com in your browser and sign in to your Spotify account.',
  '2. Open Developer Tools (F12 or Cmd+Option+I) → Application (or Storage in Firefox) → Cookies → https://open.spotify.com.',
  '3. Copy the Value of the "sp_dc" cookie and paste it below.',
  '4. Your cookie is encrypted locally in your Zero-Knowledge Vault and synced to all your devices.',
].join('\n');

export function buildManifest() {
  return {
    protocolVersion: 2,
    id: 'spotify',
    name: 'Spotify',
    version: '1.0.0',
    description: 'Your Spotify playlists, Liked Songs, personalized Made for you mixes, and Song Radio recommendations',
    iconUrl: 'icon.svg',
    capabilities: [
      'playlists',
      'playlist_read',
      'playlist_add',
      'playlist_write',
      'home',
      'library',
      'likes',
      'related',
      'canvas',
    ],
    upgradeable: true,
    login: true,
    loginRequired: true,
    auth: {
      type: 'cookie',
      loginUrl: 'https://open.spotify.com',
      cookieDomains: ['open.spotify.com', '.spotify.com'],
      cookieName: 'sp_dc',
      refreshable: false,
      label: 'Spotify',
      instructions: LOGIN_INSTRUCTIONS,
    },
    allowDownloads: true,
    checkValidLossless: false,
    resources: [],
  };
}

export function createAddonHandler({ client, corsOrigin = '*' }) {
  const manifest = buildManifest();
  const baseHeaders = {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenTune-Addon-Auth',
    'Referrer-Policy': 'no-referrer',
  };

  function json(status, body, cacheControl = 'no-store') {
    return {
      status,
      headers: {
        ...baseHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': cacheControl,
      },
      body: JSON.stringify(body),
    };
  }

  return async function handleRequest(method, urlStr, headers = {}, rawBody = '') {
    const upper = String(method || 'GET').toUpperCase();
    if (upper === 'OPTIONS') {
      return { status: 204, headers: baseHeaders, body: '' };
    }

    const url = new URL(urlStr, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const authToken = String(headers['x-opentune-addon-auth'] || '').trim();
    const parseJsonBody = () => {
      if (!rawBody) return {};
      try {
        return JSON.parse(rawBody);
      } catch {
        throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
      }
    };

    try {
      if (path === '/health' && upper === 'GET') {
        return json(200, { ok: true, service: 'spotify-addon', protocolVersion: 2 });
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
          body: SPOTIFY_ICON_SVG,
        };
      }

      if (path === '/auth/me' && upper === 'GET') {
        if (!authToken) return json(200, { authenticated: false }, 'no-store');
        const user = await client.getMe(authToken);
        if (!user) return json(200, { authenticated: false }, 'no-store');
        return json(
          200,
          {
            authenticated: true,
            userId: user.id,
            accountName: user.name,
            avatarUrl: user.avatarUrl || null,
          },
          'private, no-store',
        );
      }

      if (path === '/home/shelves' && upper === 'GET') {
        const res = await client.getHomeShelves(authToken);
        return json(200, res, 'private, max-age=120');
      }

      const shelfMatch = path.match(/^\/home\/shelves\/([^/]+)$/);
      if (shelfMatch && upper === 'GET') {
        const shelfId = decodeURIComponent(shelfMatch[1]);
        const limit = Number(url.searchParams.get('limit') || 20);
        const res = await client.getHomeShelf(shelfId, limit, authToken);
        if (!res) return json(404, { error: 'Home shelf not found' });
        return json(200, res, 'private, max-age=120');
      }

      if (path === '/library/playlists' && upper === 'GET') {
        const limit = Number(url.searchParams.get('limit') || 50);
        const res = await client.getLibraryPlaylists(limit, authToken);
        return json(200, res, 'private, max-age=60');
      }

      if (path === '/playlists' && upper === 'POST') {
        const body = parseJsonBody();
        const res = await client.createPlaylist({
          title: body.title,
          description: body.description || '',
          trackIds: Array.isArray(body.trackIds) ? body.trackIds : [],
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
        return json(200, res, id === 'liked' ? 'private, no-store' : 'private, max-age=60');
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
        const plId = decodeURIComponent(plTrackDelMatch[1]);
        const trackId = decodeURIComponent(plTrackDelMatch[2]);
        const res = await client.removeTrackFromPlaylist(plId, trackId, authToken);
        return json(200, res);
      }

      const likeMatch = path.match(/^\/library\/likes\/([^/]+)$/);
      if (likeMatch && (upper === 'POST' || upper === 'DELETE')) {
        const trackId = decodeURIComponent(likeMatch[1]);
        const res = await client.setTrackLiked(trackId, upper === 'POST', authToken);
        return json(200, res);
      }

      const relatedMatch = path.match(/^\/related\/([^/]+)$/);
      if (relatedMatch && upper === 'GET') {
        const id = decodeURIComponent(relatedMatch[1]);
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const duration = Number(url.searchParams.get('duration') || 0);
        const limit = Number(url.searchParams.get('limit') || 20);
        const res = await client.getRelated(id, { title, artist, duration, limit, authToken });
        return json(200, res, 'private, max-age=120');
      }

      const canvasMatch = path.match(/^\/canvas\/([^/]+)$/);
      if (canvasMatch && upper === 'GET') {
        const id = decodeURIComponent(canvasMatch[1]);
        const title = url.searchParams.get('title') || '';
        const artist = url.searchParams.get('artist') || '';
        const duration = Number(url.searchParams.get('duration') || 0);
        const res = await client.getCanvas(id, { title, artist, duration, authToken });
        return json(200, res, 'private, max-age=3600');
      }

      return json(404, { error: `Not found: ${upper} ${path}` });
    } catch (err) {
      const status = Number(err?.status) || 500;
      const message = err instanceof Error ? err.message : String(err);
      if (status >= 500) console.error('[spotify-addon] error:', message);
      return json(status, { error: message });
    }
  };
}
