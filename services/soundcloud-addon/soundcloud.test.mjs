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
  return async (url, init) => {
    const u = String(url);
    for (const [pattern, responder] of routes) {
      if (typeof pattern === 'string' ? u.includes(pattern) : pattern.test(u)) {
        const res = typeof responder === 'function' ? responder(u, init) : responder;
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

test('Protocol v2 manifest exposes capabilities, upgradeable=false, and login=true', async () => {
  const handler = createAddonHandler({ client: new SoundCloudClient({ clientId: 'test-id' }) });
  const res = await handler('GET', '/manifest.json');
  assert.equal(res.status, 200);
  const manifest = JSON.parse(res.body);
  assert.equal(manifest.protocolVersion, 2);
  assert.equal(manifest.id, 'soundcloud');
  assert.equal(manifest.upgradeable, false);
  assert.equal(manifest.login, true);
  assert.equal(manifest.loginRequired, false);
  assert.equal(manifest.auth?.cookieName, 'oauth_token');
  assert.deepEqual(manifest.capabilities, [
    'audio_source',
    'metadata',
    'related',
    'home',
    'playlists',
    'playlist_read',
    'library',
    'history',
  ]);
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

test('Handler serves /auth/me, personalized /home/shelves, /playlist/:id, and /library/playlists', async () => {
  const mockFetch = makeMockFetch([
    [
      'api-v2.soundcloud.com/me/play-history/tracks',
      { body: { collection: [{ track: SAMPLE_TRACK }] } },
    ],
    [
      'api-v2.soundcloud.com/me/library/all',
      { body: { collection: [] } },
    ],
    [
      'api-v2.soundcloud.com/me',
      { body: { id: 777, username: 'Jimbo94', avatar_url: 'https://i1.sndcdn.com/avatars-1-large.jpg' } },
    ],
    [
      'api-v2.soundcloud.com/mixed-selections',
      {
        body: {
          collection: [
            {
              urn: 'soundcloud:selections:personalized-mixes',
              title: 'Mixed for Jimbo94',
              items: {
                collection: [
                  {
                    kind: 'system-playlist',
                    urn: 'soundcloud:system-playlists:personalized-tracks::777:1',
                    title: 'Mix 1',
                    track_count: 10,
                    artwork_url: 'https://i1.sndcdn.com/artworks-mix1-large.jpg',
                  },
                ],
              },
            },
          ],
        },
      },
    ],
    [
      'api-v2.soundcloud.com/playlists/999',
      {
        body: {
          id: 999,
          title: 'Late Night Dub',
          user: { id: 777, username: 'Jimbo94' },
          track_count: 2,
          tracks: [SAMPLE_TRACK, { id: 888 }],
        },
      },
    ],
    [
      'api-v2.soundcloud.com/tracks?client_id=',
      { body: [{ ...SAMPLE_TRACK, id: 888, title: 'Hydrated Track' }] },
    ],
    [
      'api-v2.soundcloud.com/users/777/playlists_without_albums',
      { body: { collection: [{ id: 999, kind: 'playlist', title: 'Late Night Dub', user: { id: 777, username: 'Jimbo94' }, track_count: 2 }] } },
    ],
    [
      'api-v2.soundcloud.com/users/777/playlist_likes',
      { body: { collection: [] } },
    ],
  ]);

  const client = new SoundCloudClient({ fetchImpl: mockFetch, clientId: 'staticTestId1234567890' });
  const handler = createAddonHandler({ client, metadataCacheTtlMs: 0, streamCacheTtlMs: 0 });
  const authHeaders = { 'x-opentune-addon-auth': '2-99999-test-oauth-token' };

  const meRes = await handler('GET', '/auth/me', authHeaders);
  assert.equal(meRes.status, 200);
  const meJson = JSON.parse(meRes.body);
  assert.equal(meJson.authenticated, true);
  assert.equal(meJson.accountName, 'Jimbo94');

  const shelvesRes = await handler('GET', '/home/shelves', authHeaders);
  const shelvesJson = JSON.parse(shelvesRes.body);
  assert.equal(shelvesJson.shelves[0].id, 'more_of_what_you_like');
  assert.equal(shelvesJson.shelves[1].id, 'recently_played');
  assert.equal(shelvesJson.shelves[2].title, 'Mixed for Jimbo94');
  assert.equal(shelvesJson.shelves[3].id, 'made_for_you');

  const recentRes = await handler('GET', '/home/shelves/recently_played', authHeaders);
  assert.equal(recentRes.status, 200);
  assert.equal(JSON.parse(recentRes.body).tracks.length, 1);

  const mixedRes = await handler('GET', '/home/shelves/mixed_for_you', authHeaders);
  assert.equal(mixedRes.status, 200);
  const mixedJson = JSON.parse(mixedRes.body);
  assert.equal(mixedJson.playlists.length, 1);
  assert.equal(mixedJson.playlists[0].id, 'soundcloud:system-playlists:personalized-tracks::777:1');

  const plRes = await handler('GET', '/playlist/999', authHeaders);
  assert.equal(plRes.status, 200);
  const plJson = JSON.parse(plRes.body);
  assert.equal(plJson.playlist.title, 'Late Night Dub');
  assert.equal(plJson.tracks.length, 2);
  assert.equal(plJson.tracks[1].title, 'Hydrated Track');

  const libRes = await handler('GET', '/library/playlists', authHeaders);
  assert.equal(libRes.status, 200);
  const libPlaylists = JSON.parse(libRes.body).playlists;
  assert.equal(libPlaylists.length, 2);
  assert.equal(libPlaylists[0].id, 'likes');
  assert.equal(libPlaylists[0].title, 'Liked Songs');
});

test('Handler handles POST /history/played and POST/DELETE /library/likes/:id', async () => {
  const calls = [];
  const mockFetch = makeMockFetch([
    [
      'api-v2.soundcloud.com/me/play-history',
      (url, init) => {
        calls.push({ url, method: init?.method, body: init?.body, auth: init?.headers?.Authorization });
        return { status: 200, body: { ok: true } };
      },
    ],
    [
      'api-v2.soundcloud.com/me',
      { body: { id: 777, username: 'Jimbo94' } },
    ],
    [
      'api-v2.soundcloud.com/users/777/track_likes/123456',
      (url, init) => {
        calls.push({ url, method: init?.method, auth: init?.headers?.Authorization });
        return { status: 200, body: { ok: true } };
      },
    ],
  ]);

  const client = new SoundCloudClient({ fetchImpl: mockFetch, clientId: 'staticTestId1234567890' });
  const handler = createAddonHandler({ client, metadataCacheTtlMs: 0, streamCacheTtlMs: 0 });
  const authHeaders = { 'x-opentune-addon-auth': '2-99999-test-oauth-token' };

  const playedRes = await handler('POST', '/history/played', authHeaders, JSON.stringify({ trackId: '123456' }));
  assert.equal(playedRes.status, 200);
  assert.equal(calls[0].method, 'POST');
  assert.equal(
    calls[0].body,
    JSON.stringify({
      context_urn: 'soundcloud:system-playlists:personalized-tracks:777:123456',
      track_urn: 'soundcloud:tracks:123456',
    }),
  );
  assert.equal(calls[0].auth, 'OAuth 2-99999-test-oauth-token');

  const likeRes = await handler('POST', '/library/likes/123456', authHeaders);
  assert.equal(likeRes.status, 200);
  assert.equal(JSON.parse(likeRes.body).liked, true);
  assert.equal(calls[1].method, 'PUT');

  const unlikeRes = await handler('DELETE', '/library/likes/123456', authHeaders);
  assert.equal(unlikeRes.status, 200);
  assert.equal(JSON.parse(unlikeRes.body).liked, false);
  assert.equal(calls[2].method, 'DELETE');
});

test('Handler supports POST /playlists, POST /playlist/:id/tracks, and DELETE /playlist/:id/tracks/:trackId', async () => {
  let storedTracks = [1001];
  const mockFetch = makeMockFetch([
    [
      'api-v2.soundcloud.com/playlists/555',
      (_url, init) => {
        if (init?.method === 'PUT') {
          const body = JSON.parse(init.body);
          storedTracks = body.playlist.tracks;
          return { status: 200, body: { id: 555, title: 'My Mix', tracks: storedTracks.map((id) => ({ id })) } };
        }
        return { status: 200, body: { id: 555, title: 'My Mix', tracks: storedTracks.map((id) => ({ id })) } };
      },
    ],
    [
      'api-v2.soundcloud.com/playlists',
      (_url, init) => {
        const body = JSON.parse(init.body);
        return {
          status: 201,
          body: { id: 555, title: body.playlist.title, track_count: body.playlist.tracks.length, user: { username: 'Jimbo94' } },
        };
      },
    ],
  ]);

  const client = new SoundCloudClient({ fetchImpl: mockFetch, clientId: 'staticTestId1234567890' });
  const handler = createAddonHandler({ client, metadataCacheTtlMs: 0, streamCacheTtlMs: 0 });
  const authHeaders = { 'x-opentune-addon-auth': '2-99999-test-oauth-token' };

  const createRes = await handler('POST', '/playlists', authHeaders, JSON.stringify({ title: 'My Mix', trackIds: ['1001'] }));
  assert.equal(createRes.status, 201);
  assert.equal(JSON.parse(createRes.body).playlist.id, '555');

  const addRes = await handler('POST', '/playlist/555/tracks', authHeaders, JSON.stringify({ trackId: '2002' }));
  assert.equal(addRes.status, 200);
  assert.equal(JSON.parse(addRes.body).trackCount, 2);
  assert.deepEqual(storedTracks, [1001, 2002]);

  const delRes = await handler('DELETE', '/playlist/555/tracks/1001', authHeaders);
  assert.equal(delRes.status, 200);
  assert.equal(JSON.parse(delRes.body).trackCount, 1);
  assert.deepEqual(storedTracks, [2002]);
});

test('Official OAuth 2.1 unlocks playlist_write/likes, PKCE callback, api.soundcloud.com writes, and dual refresh', async () => {
  let officialTracks = [{ urn: 'soundcloud:tracks:1001' }];
  const mockFetch = makeMockFetch([
    [
      'secure.soundcloud.com/oauth/token',
      (_url, init) => {
        const params = new URLSearchParams(init.body);
        if (params.get('grant_type') === 'authorization_code') {
          return {
            status: 200,
            body: { access_token: 'sc-api-access-1', refresh_token: 'sc-api-refresh-1', expires_in: 3600 },
          };
        }
        return {
          status: 200,
          body: { access_token: 'sc-api-access-2', refresh_token: 'sc-api-refresh-2', expires_in: 3600 },
        };
      },
    ],
    [
      'api.soundcloud.com/me',
      { body: { id: 777, username: 'Jimbo94', avatar_url: 'https://i1.sndcdn.com/avatars-large.jpg' } },
    ],
    [
      'api.soundcloud.com/playlists/soundcloud:playlists:888',
      (_url, init) => {
        if (init?.method === 'PUT') {
          const body = JSON.parse(init.body);
          officialTracks = body.playlist.tracks;
        }
        return { status: 200, body: { id: 888, title: 'Official Mix', tracks: officialTracks } };
      },
    ],
    [
      'api.soundcloud.com/playlists',
      (_url, init) => {
        const body = JSON.parse(init.body);
        return {
          status: 201,
          body: { id: 888, title: body.playlist.title, track_count: body.playlist.tracks.length, user: { username: 'Jimbo94' } },
        };
      },
    ],
    [
      'api.soundcloud.com/likes/tracks/soundcloud:tracks:2002',
      () => ({ status: 201, body: {} }),
    ],
  ]);

  const client = new SoundCloudClient({
    fetchImpl: mockFetch,
    clientId: 'staticTestId1234567890',
    oauthClientId: 'pulse-client-id',
    oauthClientSecret: 'pulse-client-secret',
    oauthRedirectUri: 'https://soundcloud.lindberg.fun/auth/oauth/callback',
  });
  const handler = createAddonHandler({ client, metadataCacheTtlMs: 0, streamCacheTtlMs: 0 });

  const manifestRes = await handler('GET', '/manifest.json');
  const manifest = JSON.parse(manifestRes.body);
  assert.ok(manifest.capabilities.includes('playlist_write'));
  assert.ok(manifest.capabilities.includes('playlist_add'));
  assert.ok(manifest.capabilities.includes('likes'));
  assert.equal(manifest.auth.oauthStartUrl, 'auth/oauth/start');

  // PKCE start -> callback
  const startRes = await handler(
    'GET',
    '/auth/oauth/start?origin=https%3A%2F%2Fmusic.lindberg.fun&returnUrl=https%3A%2F%2Fmusic.lindberg.fun%2Fsettings',
  );
  assert.equal(startRes.status, 302);
  const authLoc = new URL(startRes.headers.Location);
  assert.equal(authLoc.origin, 'https://secure.soundcloud.com');
  assert.equal(authLoc.searchParams.get('client_id'), 'pulse-client-id');
  assert.equal(authLoc.searchParams.get('code_challenge_method'), 'S256');
  const state = authLoc.searchParams.get('state');
  assert.ok(state);

  const cbRes = await handler('GET', `/auth/oauth/callback?code=test-code-123&state=${encodeURIComponent(state)}`);
  assert.equal(cbRes.status, 200);
  assert.ok(cbRes.body.includes('opentune-addon-oauth'));
  assert.ok(cbRes.body.includes('sc-api-access-1'));
  assert.ok(cbRes.body.includes('Jimbo94'));

  // Official API playlist writes + likes via v2 hybrid token bundle
  const bundleHeader = {
    'x-opentune-addon-auth': JSON.stringify({ v: 2, web: 'web-jwt-token', api: 'sc-api-access-1' }),
  };
  const createRes = await handler('POST', '/playlists', bundleHeader, JSON.stringify({ title: 'Official Mix', trackIds: ['1001'] }));
  assert.equal(createRes.status, 201);
  assert.equal(JSON.parse(createRes.body).playlist.id, '888');

  const addRes = await handler('POST', '/playlist/888/tracks', bundleHeader, JSON.stringify({ trackId: '2002' }));
  assert.equal(addRes.status, 200);
  assert.deepEqual(officialTracks, [{ urn: 'soundcloud:tracks:1001' }, { urn: 'soundcloud:tracks:2002' }]);

  const likeRes = await handler('POST', '/library/likes/2002', bundleHeader);
  assert.equal(likeRes.status, 200);

  const deletePlRes = await handler('DELETE', '/playlist/888', bundleHeader);
  assert.equal(deletePlRes.status, 200);
  assert.equal(JSON.parse(deletePlRes.body).deleted, true);

  // Dual refresh refreshes official API token via secure.soundcloud.com/oauth/token
  const refreshRes = await handler(
    'POST',
    '/auth/refresh',
    bundleHeader,
    JSON.stringify({
      refreshToken: JSON.stringify({ v: 2, web: 'web-refresh-1', api: 'sc-api-refresh-1' }),
    }),
  );
  assert.equal(refreshRes.status, 200);
  const refreshed = JSON.parse(refreshRes.body);
  assert.equal(JSON.parse(refreshed.token).api, 'sc-api-access-2');
  assert.equal(JSON.parse(refreshed.refreshToken).api, 'sc-api-refresh-2');
});

