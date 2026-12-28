import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractSpDc,
  generateTotp,
  KNOWN_SECRET,
  normalizeIsrc,
  parseLibraryPlaylists,
  parseHomeMixes,
  parsePlaylistTracks,
  parseRadioPlaylistId,
  SpotifyAddonClient,
} from './spotify.mjs';
import { buildManifest, createAddonHandler } from './handler.mjs';

test('extractSpDc parses raw sp_dc, Cookie headers, and JSON payloads', () => {
  const token = 'AQA1234567890abcdefghij1234567890';
  assert.equal(extractSpDc(token), token);
  assert.equal(extractSpDc(`Cookie: foo=1; sp_dc=${token}; bar=2`), token);
  assert.equal(extractSpDc(JSON.stringify({ sp_dc: token })), token);
  assert.equal(extractSpDc('foo=1; bar=2'), '');
});

test('generateTotp produces 6-digit deterministic code', () => {
  const code = generateTotp(KNOWN_SECRET.codes, 1_700_000_000_000);
  assert.match(code, /^\d{6}$/);
  assert.equal(generateTotp(KNOWN_SECRET.codes, 1_700_000_000_000), code);
});

test('parseLibraryPlaylists extracts only Playlist items', () => {
  const root = {
    data: {
      me: {
        libraryV3: {
          totalCount: 2,
          items: [
            {
              item: {
                __typename: 'PlaylistResponseWrapper',
                _uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
                data: {
                  __typename: 'Playlist',
                  name: 'Today’s Top Hits',
                  ownerV2: { data: { name: 'Spotify' } },
                  images: { items: [{ sources: [{ url: 'https://i.scdn.co/a.jpg', width: 640 }] }] },
                },
              },
            },
            {
              item: {
                __typename: 'ArtistResponseWrapper',
                _uri: 'spotify:artist:123',
                data: { __typename: 'Artist', name: 'Not A Playlist' },
              },
            },
          ],
        },
      },
    },
  };
  const page = parseLibraryPlaylists(root);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(page.items[0].title, 'Today’s Top Hits');
  assert.equal(page.items[0].artworkURL, 'https://i.scdn.co/a.jpg');
});

test('parseHomeMixes keeps only personal formats', () => {
  const root = {
    data: {
      home: {
        sectionContainer: {
          sections: {
            items: [
              {
                sectionItems: {
                  items: [
                    {
                      content: {
                        data: {
                          __typename: 'Playlist',
                          format: 'daily-mix',
                          uri: 'spotify:playlist:37i9dQZF1E35abc1234567',
                          name: 'Daily Mix 1',
                          description: '<a href="x">Artist A</a>, Artist B',
                          images: { items: [{ sources: [{ url: 'https://i.scdn.co/dm1.jpg', width: 300 }] }] },
                        },
                      },
                    },
                    {
                      content: {
                        data: {
                          __typename: 'Playlist',
                          format: 'editorial',
                          uri: 'spotify:playlist:37i9dQZF1DX00000000000',
                          name: 'Editorial List',
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  const mixes = parseHomeMixes(root);
  assert.equal(mixes.length, 1);
  assert.equal(mixes[0].title, 'Daily Mix 1');
  assert.equal(mixes[0].description, 'Artist A , Artist B');
});

test('parsePlaylistTracks and parseRadioPlaylistId map tracks & radio IDs', () => {
  const plRoot = {
    data: {
      playlistV2: {
        uri: 'spotify:playlist:abc123',
        name: 'Roadtrip',
        content: {
          totalCount: 1,
          items: [
            {
              itemV2: {
                data: {
                  __typename: 'Track',
                  uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
                  name: 'Never Gonna Give You Up',
                  artists: { items: [{ profile: { name: 'Rick Astley' } }] },
                  albumOfTrack: { name: 'Whenever You Need Somebody', coverArt: { sources: [{ url: 'https://i.scdn.co/rick.jpg', width: 640 }] } },
                  trackDuration: { totalMilliseconds: 213000 },
                },
              },
            },
          ],
        },
      },
    },
  };
  const parsed = parsePlaylistTracks(plRoot, false);
  assert.equal(parsed.tracks.length, 1);
  assert.equal(parsed.tracks[0].id, '4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(parsed.tracks[0].artist, 'Rick Astley');
  assert.equal(parsed.tracks[0].duration, 213);

  assert.equal(
    parseRadioPlaylistId({ mediaItems: [{ uri: 'spotify:playlist:37i9dQZF1E8AbCdEfGhIjK' }] }),
    '37i9dQZF1E8AbCdEfGhIjK',
  );
});

test('manifest declares Protocol v2 without audio_source and with related/home/playlists', async () => {
  const m = buildManifest();
  assert.equal(m.protocolVersion, 2);
  assert.equal(m.id, 'spotify');
  assert.equal(m.upgradeable, true);
  assert.ok(!m.capabilities.includes('audio_source'));
  assert.ok(m.capabilities.includes('playlists'));
  assert.ok(m.capabilities.includes('playlist_read'));
  assert.ok(m.capabilities.includes('home'));
  assert.ok(m.capabilities.includes('related'));

  const handle = createAddonHandler({
    client: {
      async getHomeShelves() {
        return { shelves: [{ id: 'made_for_you', title: 'Made for you', personalized: true }] };
      },
    },
  });
  const iconRes = await handle('GET', '/icon.svg', {});
  assert.equal(iconRes.status, 200);
  assert.match(iconRes.body, /#1ED760/);
  const homeRes = await handle('GET', '/home/shelves', {});
  assert.equal(homeRes.status, 200);
  assert.equal(JSON.parse(homeRes.body).shelves[0].id, 'made_for_you');
});

test('normalizeIsrc and _enrichTracksWithIsrc batch-fetch and cache Spotify ISRCs', async () => {
  assert.equal(normalizeIsrc('se-bga-21-00123'), 'SEBGA2100123');
  assert.equal(normalizeIsrc('not-an-isrc'), null);

  let apiCalls = 0;
  const client = new SpotifyAddonClient();
  client._apiRequest = async (method, path) => {
    apiCalls += 1;
    assert.equal(method, 'GET');
    assert.match(path, /^\/tracks\?ids=/);
    return {
      tracks: [
        { id: '1111111111111111111111', external_ids: { isrc: 'SEBGA2100123' } },
        { id: '2222222222222222222222', external_ids: {} },
      ],
    };
  };

  const tracks = [
    { id: '1111111111111111111111', title: 'Track A', artist: 'Artist A' },
    { id: '2222222222222222222222', title: 'Track B', artist: 'Artist B' },
  ];
  await client._enrichTracksWithIsrc('fake-sp-dc', tracks);
  assert.equal(tracks[0].isrc, 'SEBGA2100123');
  assert.equal(tracks[1].isrc, undefined);
  assert.equal(apiCalls, 1);

  // Second call uses isrcCache without hitting Spotify API again
  const tracksAgain = [{ id: '1111111111111111111111', title: 'Track A', artist: 'Artist A' }];
  await client._enrichTracksWithIsrc('fake-sp-dc', tracksAgain);
  assert.equal(tracksAgain[0].isrc, 'SEBGA2100123');
  assert.equal(apiCalls, 1);
});

