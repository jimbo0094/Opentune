// OpenTune Add-on Protocol v2 HTTP handler for SoundCloud.
import { SoundCloudClient } from './soundcloud.mjs';

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#FF5500"><path d="M11.56 8.87V17h8.76c1.46 0 2.68-1.17 2.68-2.64 0-1.41-1.11-2.56-2.51-2.63-.21-2.4-2.22-4.29-4.68-4.29-1.08 0-2.08.37-2.88.99-.42-.31-.94-.49-1.37-.49v.93zM9.67 9.95v7.05h1.07V9.46a4.8 4.8 0 0 0-1.07.49zm-1.85 1.38V17h1.07v-6.38a4.7 4.7 0 0 0-1.07.71zm-1.86 1.24V17h1.07v-4.96c-.39.14-.75.32-1.07.53zm-1.86.99V17h1.07v-3.77c-.38.08-.74.19-1.07.33zM2.24 14.5V17h1.07v-2.97a2.4 2.4 0 0 0-1.07.47zM1 15.65c0 .75.46 1.35 1.07 1.35v-2.7C1.46 14.3 1 14.9 1 15.65z"/></svg>`;

const MANIFEST = Object.freeze({
  protocolVersion: 2,
  id: 'soundcloud',
  name: 'SoundCloud',
  version: '1.0.0',
  description: 'Stream public tracks, mixes, and radio from SoundCloud',
  iconUrl: 'icon.svg',
  capabilities: ['audio_source', 'metadata', 'related', 'home'],
  upgradeable: false,
  login: false,
  loginRequired: false,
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
});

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
}

export function createAddonHandler({
  client = new SoundCloudClient(),
  corsOrigin = '*',
  metadataCacheTtlMs = 5 * 60 * 1000,
  streamCacheTtlMs = 2 * 60 * 1000,
} = {}) {
  const cache = new TtlCache();

  const json = (status, body, extraHeaders = {}) => ({
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenTune-Addon-Auth',
      'Cache-Control': status === 200 ? 'public, max-age=60' : 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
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

  return async function handleRequest(method, rawUrl) {
    if (method === 'OPTIONS') {
      return {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': corsOrigin,
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-OpenTune-Addon-Auth',
        },
        body: '',
      };
    }

    if (method !== 'GET' && method !== 'HEAD') {
      return json(405, { error: 'Method not allowed' });
    }

    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (path === '/' || path === '/health') {
        return json(200, { ok: true, service: 'soundcloud-addon', protocolVersion: 2 });
      }

      if (path === '/manifest.json') {
        return json(200, MANIFEST, { 'Cache-Control': 'public, max-age=300' });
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

      if (path === '/search') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) return json(400, { error: 'Missing required query parameter: q' });
        const type = url.searchParams.get('type') || 'tracks';
        const limit = url.searchParams.get('limit') || '20';
        const cursor = url.searchParams.get('cursor') || '';
        const cacheKey = `search:${type}:${limit}:${cursor}:${q.toLowerCase()}`;
        const result = await cached(cacheKey, metadataCacheTtlMs, () =>
          client.search(q, { type, limit: Number(limit), cursor: cursor || null }),
        );
        return json(200, result);
      }

      const trackMatch = path.match(/^\/track\/([^/]+)$/);
      if (trackMatch) {
        const id = decodeURIComponent(trackMatch[1]);
        const result = await cached(`track:${id}`, metadataCacheTtlMs, async () => {
          const { track } = await client.getTrack(id);
          return { track };
        });
        return json(200, result);
      }

      const artistMatch = path.match(/^\/artist\/([^/]+)$/);
      if (artistMatch) {
        const id = decodeURIComponent(artistMatch[1]);
        const limit = Number(url.searchParams.get('limit') || '20');
        const result = await cached(`artist:${id}:${limit}`, metadataCacheTtlMs, () =>
          client.getArtist(id, { limit }),
        );
        return json(200, result);
      }

      const streamMatch = path.match(/^\/stream\/([^/]+)$/);
      if (streamMatch) {
        const id = decodeURIComponent(streamMatch[1]);
        const quality = url.searchParams.get('quality') || 'HIGH';
        const result = await cached(`stream:${id}:${quality}`, streamCacheTtlMs, () =>
          client.getStream(id, { quality }),
        );
        return json(200, result, { 'Cache-Control': 'no-store' });
      }

      if (path === '/home/shelves') {
        return json(200, { shelves: client.getHomeShelves() }, { 'Cache-Control': 'public, max-age=300' });
      }

      const shelfMatch = path.match(/^\/home\/shelves\/([^/]+)$/);
      if (shelfMatch) {
        const shelfId = decodeURIComponent(shelfMatch[1]);
        const limit = Number(url.searchParams.get('limit') || '20');
        const result = await cached(`shelf:${shelfId}:${limit}`, metadataCacheTtlMs, () =>
          client.getHomeShelf(shelfId, { limit }),
        );
        return json(200, result);
      }

      const relatedMatch = path.match(/^\/related\/([^/]+)$/);
      if (relatedMatch) {
        const id = decodeURIComponent(relatedMatch[1]);
        const limit = Number(url.searchParams.get('limit') || '20');
        const result = await cached(`related:${id}:${limit}`, metadataCacheTtlMs, () =>
          client.getRelated(id, { limit }),
        );
        return json(200, result);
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
