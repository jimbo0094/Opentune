import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCookie,
  hasYouTubeSessionCookie,
  mergeSetCookiesIntoCookieHeader,
  extractPlaylistsFromBrowseJson,
  upscaleYouTubeArtwork,
  pickBestAudioFormat,
  pickBestVideoFormats,
  pickBestSongMatch,
  rankVideoMatches,
  extractCounterpartVideoId,
  extractOfficialMusicVideosFromSearch,
  slugifyShelfTitle,
  tidyHomeResponse,
  YouTubeAddonClient,
} from './youtube.mjs';
import { createMediaSigner, isAllowedMediaUrl } from './mediaProxy.mjs';
import { buildManifest, createAddonHandler } from './handler.mjs';

test('normalizeCookie extracts raw cookies and JSON payloads', () => {
  assert.deepEqual(normalizeCookie('Cookie: SAPISID=abc; SID=123'), {
    cookie: 'SAPISID=abc; SID=123',
    pageId: '',
  });
  assert.deepEqual(normalizeCookie(JSON.stringify({ cookie: '__Secure-3PAPISID=xyz', pageId: '101' })), {
    cookie: 'SAPISID=xyz; __Secure-3PAPISID=xyz',
    pageId: '101',
  });
  assert.equal(hasYouTubeSessionCookie('SAPISID=abc; SID=1'), true);
  assert.equal(hasYouTubeSessionCookie('VISITOR_INFO1_LIVE=abc'), false);
});

test('upscaleYouTubeArtwork upgrades Google artwork dimensions', () => {
  assert.equal(
    upscaleYouTubeArtwork('https://lh3.googleusercontent.com/abc=w120-h120-l90-rj'),
    'https://lh3.googleusercontent.com/abc=w544-h544-l90-rj',
  );
  assert.equal(slugifyShelfTitle('Quick picks!'), 'quick_picks');
});

test('pickBestAudioFormat prefers AAC for HIGH and Opus for OPUS and filters DRM', () => {
  const formats = [
    { has_audio: true, has_video: false, is_drm: true, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 256000, url: 'https://rr1.googlevideo.com/drm' },
    { has_audio: true, has_video: false, is_drm: false, mime_type: 'audio/webm; codecs="opus"', bitrate: 160000, url: 'https://rr1.googlevideo.com/opus' },
    { has_audio: true, has_video: false, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, url: 'https://rr1.googlevideo.com/aac' },
  ];
  assert.equal(pickBestAudioFormat(formats, 'HIGH').url, 'https://rr1.googlevideo.com/aac');
  assert.equal(pickBestAudioFormat(formats, 'OPUS').url, 'https://rr1.googlevideo.com/opus');
  assert.equal(pickBestAudioFormat(formats, 'LOW').url, 'https://rr1.googlevideo.com/aac');
});

test('pickBestVideoFormats prioritizes resolution first, then modern codecs (HEVC/AV1/VP9+VP09 > H.264) and device codecs', () => {
  const squareOnly = [
    { has_video: true, has_audio: false, is_drm: false, width: 1080, height: 1080, mime_type: 'video/mp4; codecs="avc1.640028"', bitrate: 2_000_000, url: 'https://rr1.googlevideo.com/sq' },
    { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/aud' },
  ];
  assert.equal(pickBestVideoFormats(squareOnly, 1080), null);

  const widescreen = [
    { has_video: true, has_audio: false, is_drm: false, width: 1920, height: 1080, mime_type: 'video/mp4; codecs="avc1.640028"', bitrate: 2_500_000, url: 'https://rr1.googlevideo.com/v1080' },
    { has_video: true, has_audio: false, is_drm: false, width: 3840, height: 2160, mime_type: 'video/webm; codecs="vp9"', bitrate: 8_000_000, url: 'https://rr1.googlevideo.com/v2160' },
    { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/aud' },
  ];
  const picked = pickBestVideoFormats(widescreen, 1080);
  assert.equal(picked.video.url, 'https://rr1.googlevideo.com/v1080');
  assert.equal(picked.audio.url, 'https://rr1.googlevideo.com/aud');

  // Higher resolution VP9/VP09/AV1/HEVC must ALWAYS beat lower resolution H.264, and modern codecs win at equal height
  const sameAndMixedRes = [
    { has_video: true, has_audio: false, is_drm: false, width: 854, height: 480, mime_type: 'video/mp4; codecs="avc1.4d401f"', bitrate: 1_000_000, url: 'https://rr1.googlevideo.com/v480-h264' },
    { has_video: true, has_audio: false, is_drm: false, width: 1920, height: 1080, mime_type: 'video/mp4; codecs="avc1.640028"', bitrate: 3_500_000, url: 'https://rr1.googlevideo.com/v1080-h264' },
    { has_video: true, has_audio: false, is_drm: false, width: 1920, height: 1080, mime_type: 'video/webm; codecs="vp09.00.40.08"', bitrate: 2_000_000, url: 'https://rr1.googlevideo.com/v1080-vp09' },
    { has_video: true, has_audio: false, is_drm: false, width: 3840, height: 2160, mime_type: 'video/webm; codecs="vp09.00.50.08"', bitrate: 16_900_000, url: 'https://rr1.googlevideo.com/v2160-vp09' },
    { has_video: true, has_audio: false, is_drm: false, width: 3840, height: 2160, mime_type: 'video/mp4; codecs="av01.0.12M.08"', bitrate: 10_700_000, url: 'https://rr1.googlevideo.com/v2160-av01' },
    { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/webm; codecs="opus"', bitrate: 160_000, url: 'https://rr1.googlevideo.com/aud-opus' },
    { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/aud-aac' },
  ];
  // Default prefers AV1 > VP9 > H.264 at 4K, and VP09 > H.264 at 1080p
  assert.equal(pickBestVideoFormats(sameAndMixedRes, 2160)?.video.url, 'https://rr1.googlevideo.com/v2160-av01');
  assert.equal(pickBestVideoFormats(sameAndMixedRes, 1080)?.video.url, 'https://rr1.googlevideo.com/v1080-vp09');

  // Device without hardware AV1 sends codecs="hevc,vp9,avc1" -> picks 4K VP09 + Opus audio!
  const tvNoAv1 = pickBestVideoFormats(sameAndMixedRes, { maxHeight: 2160, codecs: 'hevc,vp9,avc1' });
  assert.equal(tvNoAv1?.video.url, 'https://rr1.googlevideo.com/v2160-vp09');
  assert.equal(tvNoAv1?.audio.url, 'https://rr1.googlevideo.com/aud-opus');

  // When HEVC (hvc1) is available and requested first, HEVC wins
  const withHevc = [
    ...sameAndMixedRes,
    { has_video: true, has_audio: false, is_drm: false, width: 3840, height: 2160, mime_type: 'video/mp4; codecs="hvc1.1.6.L150.90"', bitrate: 12_000_000, url: 'https://rr1.googlevideo.com/v2160-hevc' },
  ];
  assert.equal(pickBestVideoFormats(withHevc, { maxHeight: 2160, codecs: 'hevc,av01,vp9,avc1' })?.video.url, 'https://rr1.googlevideo.com/v2160-hevc');
});

test('mediaProxy signer validates googlevideo.com host allowlist and HMAC signatures', () => {
  assert.equal(isAllowedMediaUrl('https://rr3---sn-4g5e6nsz.googlevideo.com/videoplayback?id=1'), true);
  assert.equal(isAllowedMediaUrl('https://evil.example.com/videoplayback'), false);
  assert.equal(isAllowedMediaUrl('http://127.0.0.1:3000/secret'), false);

  const signer = createMediaSigner('test-secret');
  const token = signer.sign({ u: 'https://rr1.googlevideo.com/videoplayback?id=1', ct: 'audio/mp4' }, 60);
  const verified = signer.verify(token);
  assert.equal(verified.u, 'https://rr1.googlevideo.com/videoplayback?id=1');
  assert.equal(signer.verify(`${token}tampered`), null);
});

test('manifest declares Protocol v2, video capability, and upgradeable=true', () => {
  const m = buildManifest();
  assert.equal(m.protocolVersion, 2);
  assert.equal(m.id, 'youtube');
  assert.equal(m.upgradeable, true);
  assert.equal(m.login, true);
  assert.ok(m.capabilities.includes('video'));
  assert.ok(m.capabilities.includes('audio_source'));
  assert.ok(m.capabilities.includes('playlist_write'));
  assert.ok(m.capabilities.includes('search_suggestions'));
});

test('handler serves /manifest.json, /stream/:id, /video/:id, /album/:id, and wraps googlevideo URLs', async () => {
  const fakeClient = {
    async getStream(id) {
      return {
        url: `https://rr1.googlevideo.com/audio/${id}`,
        codec: 'aac',
        bitrate: 128,
        mimeType: 'audio/mp4',
        duration: 210,
        encrypted: false,
        expiresAt: '2026-12-23T00:00:00.000Z',
      };
    },
    async getVideo(id, opts) {
      if (id === 'no-video') return null;
      return {
        videoId: id === 'lookup' ? `matched:${opts?.title}:${opts?.artist}:${opts?.duration}` : id,
        url: null,
        videoUrl: `https://rr1.googlevideo.com/video/${id}`,
        videoMimeType: 'video/mp4',
        audioUrl: `https://rr1.googlevideo.com/audio/${id}`,
        audioMimeType: 'audio/mp4',
        width: 1920,
        height: 1080,
        expiresAt: '2026-12-23T00:00:00.000Z',
      };
    },
    async getAlbum(id) {
      return {
        album: { id, title: 'Test Album', artist: 'Test Artist', year: '2026', artworkURL: null, trackCount: 1 },
        tracks: [{ id: 't1', title: 'Song 1', artist: 'Test Artist', duration: 180 }],
      };
    },
  };

  const signer = createMediaSigner('unit-secret');
  const handle = createAddonHandler({ client: fakeClient, mediaSigner: signer, streamProxy: 'always' });

  const streamRes = await handle('GET', '/stream/dQw4w9WgXcQ', { host: 'youtube.lindberg.fun', 'x-forwarded-proto': 'https' });
  assert.equal(streamRes.status, 200);
  const streamJson = JSON.parse(streamRes.body);
  assert.equal(streamJson.proxied, true);
  assert.match(streamJson.url, /^https:\/\/youtube\.lindberg\.fun\/media\//);

  const videoRes = await handle('GET', '/video/dQw4w9WgXcQ?maxHeight=1080', { host: 'youtube.lindberg.fun', 'x-forwarded-proto': 'https' });
  assert.equal(videoRes.status, 200);
  const videoJson = JSON.parse(videoRes.body);
  assert.equal(videoJson.width, 1920);
  assert.equal(videoJson.height, 1080);
  assert.match(videoJson.videoUrl, /^https:\/\/youtube\.lindberg\.fun\/media\//);
  assert.match(videoJson.audioUrl, /^https:\/\/youtube\.lindberg\.fun\/media\//);

  const lookupRes = await handle('GET', '/video/lookup?maxHeight=1080&title=Test&artist=Singer&duration=205', { host: 'youtube.lindberg.fun', 'x-forwarded-proto': 'https' });
  assert.equal(lookupRes.status, 200);
  assert.equal(JSON.parse(lookupRes.body).videoId, 'matched:Test:Singer:205');

  const noVideoRes = await handle('GET', '/video/no-video', {});
  assert.equal(noVideoRes.status, 404);

  const albumRes = await handle('GET', '/album/MPREb_test', {});
  assert.equal(albumRes.status, 200);
  assert.equal(JSON.parse(albumRes.body).album.title, 'Test Album');

  const iconRes = await handle('GET', '/icon.svg', {});
  assert.equal(iconRes.status, 200);
  assert.match(iconRes.body, /M12 0C5\.376 0 0 5\.376 0 12/);
});

test('tidyHomeResponse converts unknown viewModel shelves into musicCarouselShelfRenderer', () => {
  const raw = {
    data: {
      contents: {
        singleColumnBrowseResultsRenderer: {
          tabs: [
            {
              tabRenderer: {
                content: {
                  sectionListRenderer: {
                    contents: [
                      {
                        musicGridCarouselShelfViewModel: {
                          header: { title: { content: 'Made for you' } },
                          items: [{ musicTwoRowItemRenderer: { title: { runs: [{ text: 'My Mix 1' }] } } }],
                        },
                      },
                      { unknownEmptyWidget: { foo: 'bar' } },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    },
  };
  const tidied = tidyHomeResponse(raw);
  const sections = tidied.data.contents.singleColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents;
  assert.equal(sections.length, 1);
  assert.equal(sections[0].musicCarouselShelfRenderer.header.musicCarouselShelfBasicHeaderRenderer.title.runs[0].text, 'Made for you');
  assert.equal(sections[0].musicCarouselShelfRenderer.contents.length, 1);
});

test('getHomeShelves follows continuation pages and preserves Made for you mixes', async () => {
  const client = new YouTubeAddonClient({
    innertubeFactory: async () => ({
      music: {
        async getHomeFeed() {
          return {
            sections: [
              {
                header: { title: { text: 'Quick picks' } },
                contents: [{ item_type: 'song', id: 'vid1', title: 'Track 1', artists: [{ name: 'Artist 1' }] }],
              },
            ],
            has_continuation: true,
            async getContinuation() {
              return {
                sections: [
                  {
                    header: { title: { text: 'Made for you' } },
                    contents: [
                      {
                        title: 'My Supermix',
                        subtitle: 'Artist A, Artist B',
                        endpoint: { payload: { playlistId: 'RDTMAK5uy_supermix' } },
                      },
                    ],
                  },
                ],
                has_continuation: false,
              };
            },
          };
        },
      },
    }),
  });

  const { shelves } = await client.getHomeShelves('SAPISID=abc; SID=123');
  assert.deepEqual(shelves.map((s) => s.id), ['quick_picks', 'made_for_you']);
  const madeForYou = await client.getHomeShelf('made_for_you', 20, 'SAPISID=abc; SID=123');
  assert.equal(madeForYou.playlists.length, 1);
  assert.equal(madeForYou.playlists[0].id, 'RDTMAK5uy_supermix');
  assert.equal(madeForYou.playlists[0].title, 'My Supermix');
});

test('getLibraryPlaylists filters out YouTube profiles, channels, and albums', async () => {
  const client = new YouTubeAddonClient({
    innertubeFactory: async () => ({
      music: {
        async getLibrary() {
          return {
            contents: [
              {
                contents: [
                  { id: 'UC123456', title: 'NF PB [OFFICIAL]', subtitle: 'Profile • @nfpbofficial8287' },
                  { id: 'MPREb_album1', item_type: 'album', title: 'Some Album', subtitle: 'Album • Artist' },
                  { id: 'VLPLreal123', item_type: 'playlist', title: 'My Real Playlist', subtitle: 'Playlist • Me' },
                  { id: 'VLLM', item_type: 'playlist', title: 'Liked Music', thumbnails: [{ url: 'https://lh3.googleusercontent.com/lm=w200-h200' }] },
                ],
              },
            ],
          };
        },
      },
    }),
  });

  const { playlists } = await client.getLibraryPlaylists(30, 'SAPISID=abc; SID=123');
  assert.deepEqual(playlists.map((p) => p.id), ['likes', 'PLreal123']);
  assert.equal(playlists[0].artworkURL, 'https://lh3.googleusercontent.com/lm=w544-h544-l90-rj');
});

test('extractCounterpartVideoId matches primaryRenderer videoId and ignores unrelated wrappers', () => {
  const nextResponse = {
    contents: {
      singleColumnMusicWatchNextResultsRenderer: {
        tabbedRenderer: {
          watchNextTabbedResultsRenderer: {
            tabs: [
              {
                tabRenderer: {
                  content: {
                    musicQueueRenderer: {
                      content: {
                        playlistPanelRenderer: {
                          contents: [
                            {
                              playlistPanelVideoWrapperRenderer: {
                                primaryRenderer: { playlistPanelVideoRenderer: { videoId: 'otherSong' } },
                                counterpart: [
                                  { counterpartRenderer: { playlistPanelVideoRenderer: { videoId: 'otherMv' } } },
                                ],
                              },
                            },
                            {
                              playlistPanelVideoWrapperRenderer: {
                                primaryRenderer: { playlistPanelVideoRenderer: { videoId: 'song123' } },
                                counterpart: [
                                  { counterpartRenderer: { playlistPanelVideoRenderer: { videoId: 'song123' } } },
                                  { counterpartRenderer: { playlistPanelVideoRenderer: { videoId: 'mv123' } } },
                                ],
                              },
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };

  assert.equal(extractCounterpartVideoId(nextResponse, 'song123'), 'mv123');
  assert.equal(extractCounterpartVideoId(nextResponse, 'missing'), null);
  assert.equal(extractCounterpartVideoId({}, 'song123'), null);
});

test('pickBestSongMatch prefers accurate song matches and rejects wrong songs and lyric/cover variants', () => {
  const candidates = [
    { id: 'wrong', title: 'Cheva på fredag', artist: 'Lasse Stefanz', duration: 205 },
    { id: 'lyric', title: 'Du ringer bara mig när du är full (Lyrics)', artist: 'SödraSidan', duration: 205 },
    { id: 'live', title: 'Du ringer bara mig när du är full (Live)', artist: 'SödraSidan', duration: 205 },
    { id: 'otherArtist', title: 'Du ringer bara mig när du är full', artist: 'Random Cover Band', duration: 205 },
    { id: 'exact', title: 'Du ringer bara mig när du är full', artist: 'SödraSidan', duration: 206 },
  ];

  const match = pickBestSongMatch(candidates, {
    title: 'Du ringer bara mig när du är full',
    artist: 'SödraSidan',
    duration: 205,
  });
  assert.equal(match?.id, 'exact');

  // Completely unrelated candidates return null
  assert.equal(
    pickBestSongMatch([{ id: 'wrong', title: 'Cheva på fredag', artist: 'Lasse Stefanz', duration: 205 }], {
      title: 'Du ringer bara mig när du är full',
      artist: 'SödraSidan',
      duration: 205,
    }),
    null,
  );

  // Handles Spotify decorations and multi-artist lists
  const decorated = pickBestSongMatch(
    [{ id: 'b1', title: 'Blinding Lights', artist: 'The Weeknd', duration: 200 }],
    { title: 'Blinding Lights (feat. Rosalía) - Remastered 2020', artist: 'The Weeknd, Rosalía', duration: 201 },
  );
  assert.equal(decorated?.id, 'b1');

  // Allows live/acoustic when explicitly requested in the title
  const liveRequested = pickBestSongMatch(
    [{ id: 'l1', title: 'Everlong (Acoustic)', artist: 'Foo Fighters', duration: 250 }],
    { title: 'Everlong - Acoustic', artist: 'Foo Fighters', duration: 250 },
  );
  assert.equal(liveRequested?.id, 'l1');
});

test('getVideo matches song first and resolves official counterpart music video only', async () => {
  const searchCalls = [];
  const nextCalls = [];
  const formatsById = {
    songId1: [
      { has_video: true, has_audio: false, is_drm: false, width: 1080, height: 1080, mime_type: 'video/mp4; codecs="avc1"', bitrate: 1_000_000, url: 'https://rr1.googlevideo.com/sq' },
      { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/aud1' },
    ],
    songNoMv: [
      { has_video: true, has_audio: false, is_drm: false, width: 1080, height: 1080, mime_type: 'video/mp4; codecs="avc1"', bitrate: 1_000_000, url: 'https://rr1.googlevideo.com/sq2' },
      { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/aud2' },
    ],
    mvId1: [
      { has_video: true, has_audio: false, is_drm: false, width: 1920, height: 1080, mime_type: 'video/mp4; codecs="avc1.640028"', bitrate: 2_500_000, url: 'https://rr1.googlevideo.com/mv1' },
      { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/mv1-aud' },
    ],
  };

  const client = new YouTubeAddonClient({
    innertubeFactory: async () => ({
      session: { player: {} },
      async getBasicInfo(id) {
        return { streaming_data: { adaptive_formats: formatsById[id] || [] } };
      },
      music: {
        async search(query, opts) {
          searchCalls.push({ query, opts });
          if (query.includes('Du ringer')) {
            return {
              contents: [
                {
                  contents: [
                    { item_type: 'song', id: 'wrong', title: 'Cheva på fredag', artists: [{ name: 'Lasse Stefanz' }], duration: { seconds: 205 } },
                    { item_type: 'song', id: 'songId1', title: 'Du ringer bara mig när du är full', artists: [{ name: 'SödraSidan' }], duration: { seconds: 205 } },
                  ],
                },
              ],
            };
          }
          if (query.includes('No Video Track')) {
            return {
              contents: [
                {
                  contents: [
                    { item_type: 'song', id: 'songNoMv', title: 'No Video Track', artists: [{ name: 'Some Artist' }], duration: { seconds: 180 } },
                  ],
                },
              ],
            };
          }
          return { contents: [{ contents: [{ item_type: 'song', id: 'wrong', title: 'Cheva på fredag', artists: [{ name: 'Lasse Stefanz' }], duration: { seconds: 180 } }] }] };
        },
      },
    }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      nextCalls.push({ url, body });
      if (body.videoId === 'songId1') {
        return {
          ok: true,
          async json() {
            return {
              playlistPanelVideoWrapperRenderer: {
                primaryRenderer: { playlistPanelVideoRenderer: { videoId: 'songId1' } },
                counterpart: [{ counterpartRenderer: { playlistPanelVideoRenderer: { videoId: 'mvId1' } } }],
              },
            };
          },
        };
      }
      return {
        ok: true,
        async json() {
          return { contents: {} };
        },
      };
    },
  });

  // 1. Cross-addon lookup finds song first, follows official counterpart MV
  const found = await client.getVideo('lookup', {
    title: 'Du ringer bara mig när du är full',
    artist: 'SödraSidan',
    duration: 205,
  });
  assert.equal(found?.videoId, 'mvId1');
  assert.equal(found?.videoUrl, 'https://rr1.googlevideo.com/mv1');
  assert.equal(found?.audioUrl, 'https://rr1.googlevideo.com/mv1-aud');
  assert.equal(searchCalls[0].opts?.type, 'song');
  assert.equal(nextCalls[0].body.playlistId, 'RDAMVMsongId1');
  assert.equal(nextCalls[0].body.isAudioOnly, true);

  // 2. Song exists but has no counterpart MV -> returns null (never random video)
  const noCounterpart = await client.getVideo('lookup', {
    title: 'No Video Track',
    artist: 'Some Artist',
    duration: 180,
  });
  assert.equal(noCounterpart, null);

  // 3. Unmatched lookup -> returns null
  const unmatched = await client.getVideo('lookup', {
    title: 'Completely Different Song',
    artist: 'Another Artist',
    duration: 180,
  });
  assert.equal(unmatched, null);

  // 4. Direct non-lookup square art track without counterpart -> returns null
  const directNoMv = await client.getVideo('songNoMv');
  assert.equal(directNoMv, null);

  // 5. Direct non-lookup square art track with counterpart -> returns counterpart MV
  const directWithMv = await client.getVideo('songId1');
  assert.equal(directWithMv?.videoId, 'mvId1');
});

test('rankVideoMatches keeps official videos and rejects fan uploads, lyrics, audio, and wrong songs', () => {
  // Real-world Elov & Beny case: no official MV exists on YT Music -> must return []
  const elovVideos = [
    { id: 'Y1CCFm0Jybk', title: 'Löste Sig Ändå', artist: 'Elov & Beny', duration: 243 },
    { id: 'UVATWEKuQeI', title: 'CHEVA PÅ FREDAG', artist: 'Elov & Beny', duration: 155 },
    { id: 'fan1', title: 'Elov & Beny - Du ringer bara mig när du är full', artist: 'Svenska Vibes', duration: 136 },
    { id: 'lyr1', title: 'Du ringer bara mig när du är full (Lyrics)', artist: 'Elov & Beny', duration: 136 },
  ];
  assert.deepEqual(
    rankVideoMatches(elovVideos, {
      title: 'DU RINGER BARA MIG NÄR DU ÄR FULL',
      artist: 'Elov & Beny',
      duration: 136,
    }),
    [],
  );

  // Real-world Blinding Lights case: picks official video even with intro duration difference
  const weekndVideos = [
    { id: 'dance', title: 'The Weeknd - Blinding Lights (Dance Music Video)', artist: 'SweetArtist', duration: 204 },
    { id: 'inst', title: 'Blinding Lights (Official Instrumental)', artist: 'The Weeknd', duration: 204 },
    { id: 'aud', title: 'Blinding Lights (Official Audio)', artist: 'The Weeknd', duration: 201 },
    { id: '4NRXx6U8ABQ', title: 'Blinding Lights (Official Video)', artist: 'The Weeknd', duration: 263 },
  ];
  const rankedWeeknd = rankVideoMatches(weekndVideos, {
    title: 'Blinding Lights',
    artist: 'The Weeknd',
    duration: 201,
  });
  assert.deepEqual(rankedWeeknd.map((v) => v.id), ['4NRXx6U8ABQ']);

  // Real-world Tystnar i luren case: rejects Svenska Vibes Lyrics and Grammis Live
  const miriamVideos = [
    { id: 't5lidvQsAd0', title: 'Miriam Bryant, Victor Leksell - Tystnar i luren (Lyrics)', artist: 'Svenska Vibes', duration: 190 },
    { id: 'Endew7dJbkE', title: 'Miriam Bryant & Victor Leksell - Medley (Live Grammis 2022)', artist: 'Grammis', duration: 278 },
    { id: 'F5vK1bN8zmU', title: 'tystnar i luren', artist: 'Miriam Bryant, Victor Leksell', duration: 225 },
  ];
  const rankedMiriam = rankVideoMatches(miriamVideos, {
    title: 'tystnar i luren',
    artist: 'Miriam Bryant, Victor Leksell',
    duration: 194,
  });
  assert.deepEqual(rankedMiriam.map((v) => v.id), ['F5vK1bN8zmU']);
});

test('getVideo never falls back to YouTube video search when /next has no linked counterpart', async () => {
  const client = new YouTubeAddonClient({
    innertubeFactory: async () => ({
      session: { player: {} },
      async getBasicInfo() {
        return {
          streaming_data: {
            adaptive_formats: [
              { has_video: true, has_audio: false, is_drm: false, width: 1080, height: 1080, mime_type: 'video/mp4; codecs="avc1"', bitrate: 1_000_000, url: 'https://rr1.googlevideo.com/sq' },
              { has_video: false, has_audio: true, is_drm: false, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128_000, url: 'https://rr1.googlevideo.com/aud' },
            ],
          },
        };
      },
      music: {
        async search(query, opts) {
          if (opts?.type === 'song' && query.includes('Blinding')) {
            return {
              contents: [{ contents: [{ item_type: 'song', id: 'H64a2ggVIWc', title: 'Blinding Lights', artists: [{ name: 'The Weeknd' }], duration: { seconds: 201 } }] }],
            };
          }
          if (opts?.type === 'video') {
            throw new Error('video search fallback must not be called');
          }
          return { contents: [] };
        },
      },
    }),
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { contents: {} };
      },
    }),
  });

  const weeknd = await client.getVideo('lookup', { title: 'Blinding Lights', artist: 'The Weeknd', duration: 201 });
  assert.equal(weeknd, null);
});

test('mergeSetCookiesIntoCookieHeader updates rotating Google cookies while keeping existing session cookies', () => {
  const original = 'SAPISID=sap1; SID=sid1; __Secure-1PSIDTS=old1; __Secure-3PSIDTS=old3';
  const { cookie, updatedNames } = mergeSetCookiesIntoCookieHeader(original, [
    '__Secure-1PSIDTS=fresh1; Expires=Tue, 28 Dec 2027 00:00:00 GMT; Path=/; Secure; HttpOnly',
    '__Secure-3PSIDTS=fresh3; Path=/; Secure',
    'SIDCC=deleted; Max-Age=0; Path=/',
  ]);
  assert.deepEqual(updatedNames, ['__Secure-1PSIDTS', '__Secure-3PSIDTS']);
  assert.match(cookie, /SAPISID=sap1/);
  assert.match(cookie, /SID=sid1/);
  assert.match(cookie, /__Secure-1PSIDTS=fresh1/);
  assert.match(cookie, /__Secure-3PSIDTS=fresh3/);
  assert.doesNotMatch(cookie, /SIDCC=deleted/);
});

test('refreshAuth rotates cookies via RotateCookies and verifies session via getMe', async () => {
  let sawRotate = false;
  let sawUpdatedInMe = false;
  const client = new YouTubeAddonClient({
    fetchImpl: async (url, init) => {
      if (String(url).includes('accounts.google.com/RotateCookies')) {
        sawRotate = true;
        assert.equal(init.body, '[000,"-0"]');
        return {
          ok: true,
          status: 200,
          headers: {
            getSetCookie: () => ['__Secure-1PSIDTS=new_ts_1; Path=/; Secure'],
          },
        };
      }
      if (String(url).includes('/account/account_menu')) {
        sawUpdatedInMe = String(init.headers?.Cookie || '').includes('__Secure-1PSIDTS=new_ts_1');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              actions: [
                {
                  openPopupAction: {
                    popup: {
                      multiPageMenuRenderer: {
                        header: {
                          activeAccountHeaderRenderer: {
                            accountName: { runs: [{ text: 'Brother' }] },
                            channelHandle: { runs: [{ text: '@brother' }] },
                          },
                        },
                      },
                    },
                  },
                },
              ],
            };
          },
        };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  const refreshed = await client.refreshAuth('SAPISID=sap1; SID=sid1; __Secure-1PSIDTS=old_ts');
  assert.equal(sawRotate, true);
  assert.equal(sawUpdatedInMe, true);
  assert.match(refreshed.token, /__Secure-1PSIDTS=new_ts_1/);
  assert.equal(refreshed.accountName, 'Brother');
  assert.ok(refreshed.expiresAt > Date.now());
});

test('extractPlaylistsFromBrowseJson reads playlists from ItemSection layouts and skips profiles/albums', () => {
  const rawBrowse = {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Liked Music' }] },
                              subtitle: { runs: [{ text: 'Auto playlist • 42 songs' }] },
                              navigationEndpoint: { browseEndpoint: { browseId: 'VLLM' } },
                              thumbnailRenderer: {
                                musicThumbnailRenderer: {
                                  thumbnail: { thumbnails: [{ url: 'https://lh3.googleusercontent.com/likes=w200-h200', width: 200 }] },
                                },
                              },
                            },
                          },
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Roadtrip Mix' }] },
                              subtitle: { runs: [{ text: 'Playlist • Brother • 18 songs' }] },
                              navigationEndpoint: {
                                browseEndpoint: {
                                  browseId: 'VLPL_roadtrip',
                                  browseEndpointContextSupportedConfigs: {
                                    browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_PLAYLIST' },
                                  },
                                },
                              },
                            },
                          },
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Some Channel' }] },
                              subtitle: { runs: [{ text: 'Profile • @chan' }] },
                              navigationEndpoint: { browseEndpoint: { browseId: 'UC12345' } },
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
        ],
      },
    },
  };

  const { playlists, likesMeta } = extractPlaylistsFromBrowseJson(rawBrowse);
  assert.deepEqual(playlists.map((p) => p.id), ['PL_roadtrip']);
  assert.equal(playlists[0].trackCount, 18);
  assert.equal(likesMeta?.trackCount, 42);
  assert.equal(likesMeta?.artworkURL, 'https://lh3.googleusercontent.com/likes=w544-h544-l90-rj');
});

test('matchTrack prioritizes verified ISRC hit and falls back to strict metadata matching', async () => {
  const queries = [];
  const client = new YouTubeAddonClient({
    innertubeFactory: async () => ({
      music: {
        search: async (q) => {
          queries.push(q);
          if (q === 'SEBGA2100123') {
            return {
              contents: [
                {
                  contents: [
                    {
                      id: 'exactIsrcSong',
                      item_type: 'song',
                      title: 'Du ringer bara mig när du är full',
                      artists: [{ name: 'Elov & Beny' }],
                      album: { name: 'Single' },
                      duration: { seconds: 136 },
                    },
                  ],
                },
              ],
            };
          }
          if (q === 'USRC17607839') {
            // Unrelated song returned for an unindexed ISRC -> must be rejected so metadata fallback runs
            return {
              contents: [
                {
                  contents: [
                    {
                      id: 'wrongIsrcHit',
                      item_type: 'song',
                      title: 'Totally Unrelated Song',
                      artists: [{ name: 'Random Artist' }],
                      duration: { seconds: 210 },
                    },
                  ],
                },
              ],
            };
          }
          return {
            contents: [
              {
                contents: [
                  {
                    id: 'slowedBad',
                    item_type: 'song',
                    title: 'Midnight City (Slowed + Reverb)',
                    artists: [{ name: 'M83' }],
                    duration: { seconds: 244 },
                  },
                  {
                    id: 'wrongArtist',
                    item_type: 'song',
                    title: 'Midnight City',
                    artists: [{ name: 'Cover Band' }],
                    duration: { seconds: 244 },
                  },
                  {
                    id: 'exactAlbumMatch',
                    item_type: 'song',
                    title: 'Midnight City',
                    artists: [{ name: 'M83' }],
                    album: { name: "Hurry Up, We're Dreaming" },
                    duration: { seconds: 244 },
                  },
                ],
              },
            ],
          };
        },
      },
    }),
  });

  // 1. Valid ISRC hit verified against title/artist/duration
  const isrcHit = await client.matchTrack({
    title: 'Du ringer bara mig när du är full',
    artist: 'Elov & Beny',
    duration: 136,
    isrc: 'se-bga-21-00123',
  });
  assert.equal(isrcHit?.matchedBy, 'isrc');
  assert.equal(isrcHit?.track.id, 'exactIsrcSong');
  assert.equal(queries[0], 'SEBGA2100123');

  // 2. Unrelated ISRC hit is rejected -> falls back to strict metadata matching & rejects slowed/cover variants
  const metaHit = await client.matchTrack({
    title: 'Midnight City',
    artist: 'M83',
    album: "Hurry Up, We're Dreaming",
    duration: 244,
    isrc: 'USRC17607839',
  });
  assert.equal(metaHit?.matchedBy, 'metadata');
  assert.equal(metaHit?.track.id, 'exactAlbumMatch');

  // 3. Handler exposes GET /match
  const handle = createAddonHandler({ client });
  const res = await handle(
    'GET',
    '/match?title=Midnight+City&artist=M83&duration=244&isrc=USRC17607839',
    {},
  );
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.track.id, 'exactAlbumMatch');
});

test('getVideo resolves official OMV in 4K when /next lacks counterpart and skips low-res/SABR clients', async () => {
  const client = new YouTubeAddonClient({
    innertubeFactory: async () => ({
      session: { player: {} },
      async getBasicInfo(id, opts) {
        if (id === 'IESmnavb5wY') {
          return {
            streaming_data: {
              adaptive_formats: [
                { has_video: true, has_audio: false, width: 1080, height: 1080, mime_type: 'video/mp4; codecs="avc1"', url: 'https://rr1.googlevideo.com/sq' },
              ],
            },
          };
        }
        if (id === 'HPR-VwzbDRg') {
          // Simulate IOS returning only 360p muxed while YTMUSIC returns 4K VP09 + AV1
          if (opts?.client === 'IOS') {
            return {
              streaming_data: {
                formats: [
                  { has_video: true, has_audio: true, width: 640, height: 360, mime_type: 'video/mp4; codecs="avc1.42001E"', bitrate: 500_000, url: 'https://rr1.googlevideo.com/360p' },
                ],
              },
            };
          }
          if (opts?.client === 'YTMUSIC') {
            return {
              streaming_data: {
                adaptive_formats: [
                  { has_video: true, has_audio: false, width: 3840, height: 2160, mime_type: 'video/webm; codecs="vp09.00.50.08"', bitrate: 16_900_000, url: 'https://rr1.googlevideo.com/4k-vp09' },
                  { has_video: true, has_audio: false, width: 1920, height: 1080, mime_type: 'video/mp4; codecs="avc1.640028"', bitrate: 3_500_000, url: 'https://rr1.googlevideo.com/1080p-h264' },
                  { has_video: false, has_audio: true, mime_type: 'audio/webm; codecs="opus"', bitrate: 160_000, url: 'https://rr1.googlevideo.com/opus' },
                ],
              },
            };
          }
        }
        return { streaming_data: { adaptive_formats: [] } };
      },
      music: {
        async search() {
          return {
            contents: [
              {
                contents: [
                  { item_type: 'song', id: 'IESmnavb5wY', title: 'In The Stars', artists: [{ name: 'Benson Boone' }], duration: { seconds: 216 } },
                ],
              },
            ],
          };
        },
      },
    }),
    fetchImpl: async (url) => {
      if (url.includes('/youtubei/v1/next')) {
        // Non-Premium account: /next omits counterpart
        return { ok: true, async json() { return { contents: {} }; } };
      }
      if (url.includes('/youtubei/v1/search')) {
        return {
          ok: true,
          async json() {
            return {
              contents: [
                {
                  musicResponsiveListItemRenderer: {
                    playlistItemData: { videoId: 'ugcLyrics123' },
                    overlay: {
                      musicItemThumbnailOverlayRenderer: {
                        content: {
                          musicPlayButtonRenderer: {
                            playNavigationEndpoint: {
                              watchEndpoint: {
                                videoId: 'ugcLyrics123',
                                watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_UGC' } },
                              },
                            },
                          },
                        },
                      },
                    },
                    flexColumns: [
                      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'In The Stars' }] } } },
                      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Benson Boone • 50M views • 3:36' }] } } },
                    ],
                  },
                },
                {
                  musicResponsiveListItemRenderer: {
                    playlistItemData: { videoId: 'HPR-VwzbDRg' },
                    overlay: {
                      musicItemThumbnailOverlayRenderer: {
                        content: {
                          musicPlayButtonRenderer: {
                            playNavigationEndpoint: {
                              watchEndpoint: {
                                videoId: 'HPR-VwzbDRg',
                                watchEndpointMusicSupportedConfigs: { watchEndpointMusicConfig: { musicVideoType: 'MUSIC_VIDEO_TYPE_OMV' } },
                              },
                            },
                          },
                        },
                      },
                    },
                    flexColumns: [
                      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'In The Stars' }] } } },
                      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Benson Boone • 115M views • 3:37' }] } } },
                    ],
                  },
                },
              ],
            };
          },
        };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
  });

  const omvs = extractOfficialMusicVideosFromSearch({
    items: [
      {
        musicResponsiveListItemRenderer: {
          playlistItemData: { videoId: 'ugc1' },
          musicVideoType: 'MUSIC_VIDEO_TYPE_UGC',
          flexColumns: [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'In The Stars' }] } } }],
        },
      },
    ],
  });
  assert.equal(omvs.length, 0);

  const resolved = await client.getVideo('lookup', {
    title: 'In The Stars',
    artist: 'Benson Boone',
    maxHeight: 2160,
    codecs: 'hevc,vp9,avc1',
  });
  assert.equal(resolved?.videoId, 'HPR-VwzbDRg');
  assert.equal(resolved?.width, 3840);
  assert.equal(resolved?.height, 2160);
  assert.equal(resolved?.videoCodec, 'vp9');
  assert.equal(resolved?.videoUrl, 'https://rr1.googlevideo.com/4k-vp09');
});


