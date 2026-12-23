import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCookie,
  hasYouTubeSessionCookie,
  upscaleYouTubeArtwork,
  pickBestAudioFormat,
  pickBestVideoFormats,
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
    cookie: '__Secure-3PAPISID=xyz',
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

test('pickBestVideoFormats rejects square art-tracks and picks best widescreen H.264 + audio', () => {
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


