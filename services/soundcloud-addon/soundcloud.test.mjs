import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SoundCloudClient,
  isPublicPlayableTrack,
  pickBestTranscoding,
  upscaleArtworkUrl,
} from './soundcloud.mjs';
import { createAddonHandler } from './handler.mjs';

function makeMockFetch(routes) {
  return async (url) => {
    const u = String(url);
    for (const [pattern, responder] of routes) {
      if (typeof pattern === 'string' ? u.includes(pattern) : pattern.test(u)) {
        const res = typeof responder === 'function' ? responder(u) : responder;
        const status = res.status ?? 200;
        const body = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () => body,
          json: async () => JSON.parse(body),
        };
      }
    }
    return { ok: false, status: 404, text: async () => 'Not found', json: async () => ({}) };
  };
}

const SAMPLE_TRACK = {
  kind: 'track',
  id: 123456,
  title: 'Midnight Warehouse (Dub Mix)',
  duration: 245000,
  streamable: true,
  policy: 'ALLOW',
  monetization_model: 'NOT_APPLICABLE',
  artwork_url: 'https://i1.sndcdn.com/artworks-abc123-large.jpg',
  permalink_url: 'https://soundcloud.com/djtest/midnight-warehouse',
  track_authorization: 'auth-token-xyz',
  user: { id: 99, username: 'DJ Test', avatar_url: 'https://i1.sndcdn.com/avatars-99-large.jpg' },
  media: {
    transcodings: [
      {
        url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:123456/hls-opus',
        snipped: false,
        format: { protocol: 'hls', mime_type: 'audio/ogg; codecs="opus"' },
      },
      {
        url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:123456/prog-mp3',
        snipped: false,
        format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
      },
    ],
  },
};

const GO_PLUS_SNIP_TRACK = {
  kind: 'track',
  id: 777777,
  title: 'Go+ Exclusive Track',
  duration: 30000,
  full_duration: 210000,
  streamable: true,
  policy: 'SNIP',
  monetization_model: 'SUB_HIGH_TIER',
  user: { id: 100, username: 'Major Label' },
  media: {
    transcodings: [
      {
        url: 'https://api-v2.soundcloud.com/media/soundcloud:tracks:777777/prog-mp3',
        snipped: true,
        format: { protocol: 'progressive', mime_type: 'audio/mpeg' },
      },
    ],
  },
};

test('upscaleArtworkUrl upgrades -large to -t500x500', () => {
  assert.equal(
    upscaleArtworkUrl('http://i1.sndcdn.com/artworks-abc-large.jpg'),
    'https://i1.sndcdn.com/artworks-abc-t500x500.jpg',
  );
  assert.equal(upscaleArtworkUrl(null), null);
});

test('isPublicPlayableTrack filters out Go+ SNIP and BLOCK tracks', () => {
  assert.equal(isPublicPlayableTrack(SAMPLE_TRACK), true);
  assert.equal(isPublicPlayableTrack(GO_PLUS_SNIP_TRACK), false);
  assert.equal(isPublicPlayableTrack({ ...SAMPLE_TRACK, policy: 'BLOCK' }), false);
  assert.equal(isPublicPlayableTrack({ ...SAMPLE_TRACK, streamable: false }), false);
});

test('pickBestTranscoding prefers progressive MP3 by default and HLS Opus when requested', () => {
  const bestDefault = pickBestTranscoding(SAMPLE_TRACK.media.transcodings, 'HIGH');
  assert.equal(bestDefault.format.protocol, 'progressive');

  const bestHls = pickBestTranscoding(SAMPLE_TRACK.media.transcodings, 'HLS');
  assert.equal(bestHls.format.protocol, 'hls');
  assert.match(bestHls.format.mime_type, /opus/);
});

test('Protocol v2 manifest exposes capabilities, upgradeable=false, and login=false', async () => {
  const handler = createAddonHandler({ client: new SoundCloudClient({ clientId: 'test-id' }) });
  const res = await handler('GET', '/manifest.json');
  assert.equal(res.status, 200);
  const manifest = JSON.parse(res.body);
  assert.equal(manifest.protocolVersion, 2);
  assert.equal(manifest.id, 'soundcloud');
  assert.equal(manifest.upgradeable, false);
  assert.equal(manifest.login, false);
  assert.deepEqual(manifest.capabilities, ['audio_source', 'metadata', 'related', 'home']);
});

test('Handler serves /home/shelves and /home/shelves/:shelfId', async () => {
  const mockFetch = makeMockFetch([
    [
      'api-v2.soundcloud.com/charts',
      { body: { collection: [{ track: SAMPLE_TRACK }, { track: GO_PLUS_SNIP_TRACK }] } },
    ],
  ]);
  const client = new SoundCloudClient({ fetchImpl: mockFetch, clientId: 'staticTestId1234567890' });
  const handler = createAddonHandler({ client, metadataCacheTtlMs: 0, streamCacheTtlMs: 0 });

  const listRes = await handler('GET', '/home/shelves');
  assert.equal(listRes.status, 200);
  const listJson = JSON.parse(listRes.body);
  assert.ok(listJson.shelves.length >= 3);
  assert.equal(listJson.shelves[0].id, 'trending');

  const shelfRes = await handler('GET', '/home/shelves/trending');
  assert.equal(shelfRes.status, 200);
  const shelfJson = JSON.parse(shelfRes.body);
  assert.equal(shelfJson.shelf.id, 'trending');
  assert.equal(shelfJson.tracks.length, 1);
  assert.equal(shelfJson.tracks[0].id, '123456');
});

test('SoundCloudClient discovers client_id and refreshes on 401', async () => {
  let apiCalls = 0;
  const mockFetch = makeMockFetch([
    [
      /^https:\/\/soundcloud\.com$/,
      { body: '<script src="https://a-v2.sndcdn.com/assets/app-123.js"></script>' },
    ],
    [
      'a-v2.sndcdn.com/assets/app-123.js',
      () => ({ body: `const cfg={client_id:"discoveredClientId${apiCalls === 0 ? '00001' : '00002'}"};` }),
    ],
    [
      'api-v2.soundcloud.com/search/tracks',
      (url) => {
        apiCalls += 1;
        if (apiCalls === 1) return { status: 401, body: { error: 'unauthorized' } };
        assert.match(url, /client_id=discoveredClientId00002/);
        return { body: { collection: [SAMPLE_TRACK, GO_PLUS_SNIP_TRACK], next_href: 'https://next' } };
      },
    ],
  ]);

  const client = new SoundCloudClient({ fetchImpl: mockFetch });
  const result = await client.search('warehouse');
  assert.equal(result.tracks.length, 1);
  assert.equal(result.tracks[0].id, '123456');
  assert.equal(result.tracks[0].duration, 245);
  assert.equal(result.tracks[0].artworkURL, 'https://i1.sndcdn.com/artworks-abc123-t500x500.jpg');
  assert.equal(result.nextCursor, '20');
});

test('Handler serves /search, /track/:id, /stream/:id, and /related/:id', async () => {
  const mockFetch = makeMockFetch([
    [
      'api-v2.soundcloud.com/search/tracks',
      { body: { collection: [SAMPLE_TRACK, GO_PLUS_SNIP_TRACK] } },
    ],
    [
      'api-v2.soundcloud.com/tracks/123456/related',
      { body: { collection: [{ ...SAMPLE_TRACK, id: 654321, title: 'Next Track' }, GO_PLUS_SNIP_TRACK] } },
    ],
    [
      'api-v2.soundcloud.com/tracks/123456',
      { body: SAMPLE_TRACK },
    ],
    [
      'media/soundcloud:tracks:123456/prog-mp3',
      (url) => {
        assert.match(url, /track_authorization=auth-token-xyz/);
        return { body: { url: 'https://cf-media.sndcdn.com/track-123456.mp3?sig=1' } };
      },
    ],
  ]);

  const client = new SoundCloudClient({ fetchImpl: mockFetch, clientId: 'staticTestId1234567890' });
  const handler = createAddonHandler({ client, metadataCacheTtlMs: 0, streamCacheTtlMs: 0 });

  const searchRes = await handler('GET', '/search?q=midnight');
  assert.equal(searchRes.status, 200);
  const searchJson = JSON.parse(searchRes.body);
  assert.equal(searchJson.tracks.length, 1);

  const trackRes = await handler('GET', '/track/123456');
  assert.equal(trackRes.status, 200);
  assert.equal(JSON.parse(trackRes.body).track.title, 'Midnight Warehouse (Dub Mix)');

  const streamRes = await handler('GET', '/stream/123456');
  assert.equal(streamRes.status, 200);
  const streamJson = JSON.parse(streamRes.body);
  assert.equal(streamJson.url, 'https://cf-media.sndcdn.com/track-123456.mp3?sig=1');
  assert.equal(streamJson.codec, 'mp3');
  assert.equal(streamJson.encrypted, false);

  const relatedRes = await handler('GET', '/related/123456');
  assert.equal(relatedRes.status, 200);
  const relatedJson = JSON.parse(relatedRes.body);
  assert.equal(relatedJson.tracks.length, 1);
  assert.equal(relatedJson.tracks[0].id, '654321');
});
