import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { Player } from 'youtubei.js';
import type { AppContext } from '../app.js';
import { isPrivateOrReservedIp } from '../lib/ssrf.js';
import { buildUpstreamHeaders } from '../modules/proxy/profiles.js';
import { createYoutubePlayerService } from '../modules/proxy/youtubePlayer.js';
import { createTestServer, registerUser } from './helpers.js';

function startMockMediaServer() {
  // 1024-byte deterministic binary payload representing an audio file
  const payload = Buffer.alloc(1024);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = i % 256;
  }

  const server = http.createServer((req, res) => {
    if (req.url === '/api/echo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          method: req.method,
          origin: req.headers['origin'] ?? null,
          referer: req.headers['referer'] ?? null,
          cookie: req.headers['cookie'] ?? null,
          userAgent: req.headers['user-agent'] ?? null,
        })
      );
      return;
    }

    if (req.url === '/audio/track.flac') {
      const rangeHeader = req.headers['range'];
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
          res.end();
          return;
        }
        const start = Number(match[1]);
        const end = match[2] ? Math.min(Number(match[2]), payload.length - 1) : payload.length - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'audio/flac',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(slice.length),
          ETag: '"flac-v1"',
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(slice);
        }
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'audio/flac',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(payload.length),
        ETag: '"flac-v1"',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(payload);
      }
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  return new Promise<{ server: http.Server; baseUrl: string; payload: Buffer }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        payload,
      });
    });
  });
}

describe('CORS & Stream Proxy (SSRF Protection, Profiles & HTTP Range)', () => {
  let ctx: AppContext | null = null;
  let mockServer: http.Server | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
      mockServer = null;
    }
  });

  it('accurately detects private, loopback, link-local, metadata, and reserved IPs', () => {
    // Blocked
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.5.4')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.50')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('100.64.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('0.0.0.0')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:169.254.169.254')).toBe(true);

    // Allowed public IPs
    expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIp('142.250.74.110')).toBe(false);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
  });

  it('strips Origin/Referer on native googlevideo streams and sets service profile headers', () => {
    for (const client of ['VISIONOS', 'IOS', 'ANDROID', 'ANDROID_MUSIC', 'ANDROID_VR']) {
      const nativeUrl = new URL(`https://rr1---sn-abc.googlevideo.com/videoplayback?c=${client}&itag=251`);
      for (const profile of ['yt_stream', 'none'] as const) {
        const hdrs = buildUpstreamHeaders(nativeUrl, profile, {
          Origin: 'https://music.youtube.com',
          Referer: 'https://music.youtube.com/',
        });
        expect(hdrs['origin']).toBeUndefined();
        expect(hdrs['referer']).toBeUndefined();
      }
    }

    const webRemixStream = buildUpstreamHeaders(
      new URL('https://rr1---sn-abc.googlevideo.com/videoplayback?c=WEB_REMIX&itag=251'),
      'yt_stream'
    );
    expect(webRemixStream['origin']).toBe('https://music.youtube.com');
    expect(webRemixStream['referer']).toBe('https://music.youtube.com/');

    const webStream = buildUpstreamHeaders(
      new URL('https://rr1---sn-abc.googlevideo.com/videoplayback?c=TVHTML5&itag=251'),
      'yt_stream'
    );
    expect(webStream['origin']).toBe('https://www.youtube.com');
    expect(webStream['referer']).toBe('https://www.youtube.com/');

    const spotifyHdrs = buildUpstreamHeaders(
      new URL('https://open.spotify.com/api/token'),
      'spotify',
      { Cookie: 'sp_dc=test' }
    );
    expect(spotifyHdrs['origin']).toBe('https://open.spotify.com');
    expect(spotifyHdrs['cookie']).toBe('sp_dc=test');

    // Static YouTube endpoints must never receive Origin / X-Origin (prevents 400 on /iframe_api)
    const iframeApiHdrs = buildUpstreamHeaders(
      new URL('https://www.youtube.com/iframe_api'),
      'ytm'
    );
    expect(iframeApiHdrs['origin']).toBeUndefined();
    expect(iframeApiHdrs['x-origin']).toBeUndefined();
    expect(iframeApiHdrs['referer']).toBeUndefined();

    const ytWebHdrs = buildUpstreamHeaders(
      new URL('https://www.youtube.com/youtubei/v1/player'),
      'yt_web'
    );
    expect(ytWebHdrs['origin']).toBe('https://www.youtube.com');
    expect(ytWebHdrs['x-origin']).toBe('https://www.youtube.com');

    const ytmHdrs = buildUpstreamHeaders(
      new URL('https://music.youtube.com/youtubei/v1/browse'),
      'ytm'
    );
    expect(ytmHdrs['origin']).toBe('https://music.youtube.com');
    expect(ytmHdrs['x-origin']).toBe('https://music.youtube.com');
  });

  it('blocks unauthenticated requests and all SSRF / non-HTTPS targets by default', async () => {
    ctx = await createTestServer();
    const user = await registerUser(ctx, { username: 'jimmy' });
    const token = user.body.accessToken as string;

    // Unauthenticated rejected
    const unauth = await ctx.app.inject({
      method: 'POST',
      url: '/v1/proxy/fetch',
      payload: { url: 'https://example.com' },
    });
    expect(unauth.statusCode).toBe(401);

    const blockedTargets = [
      'http://example.com/audio.mp3',
      'https://127.0.0.1/secret',
      'https://localhost:8790/health',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/internal',
      'https://192.168.1.1/admin',
      'https://[::1]/secret',
      'https://user:pass@example.com/file',
    ];

    for (const url of blockedTargets) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/v1/proxy/ticket',
        headers: { authorization: `Bearer ${token}` },
        payload: { url },
      });
      expect(res.statusCode, `Expected ${url} to be blocked`).toBe(403);
      expect(res.json().error.code).toBe('SSRF_BLOCKED');
    }
  });

  it('proxies API fetch with header profiles and streams audio with full HTTP 206 Range support', async () => {
    const mock = await startMockMediaServer();
    mockServer = mock.server;

    ctx = await createTestServer({ ssrfOptions: { allowUnsafeForTests: true } });
    const user = await registerUser(ctx, { username: 'jimmy' });
    const token = user.body.accessToken as string;

    // 1. API fetch proxy with YTM profile
    const fetchRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/proxy/fetch',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        url: `${mock.baseUrl}/api/echo`,
        method: 'GET',
        profile: 'ytm',
        headers: { Cookie: 'SAPISID=my-cookie' },
      },
    });
    expect(fetchRes.statusCode).toBe(200);
    const echo = JSON.parse(fetchRes.json().body);
    expect(echo.origin).toBe('https://music.youtube.com');
    expect(echo.cookie).toBe('SAPISID=my-cookie');

    // 2. Mint signed stream ticket
    const ticketRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/proxy/ticket',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        url: `${mock.baseUrl}/audio/track.flac`,
        profile: 'addon',
      },
    });
    expect(ticketRes.statusCode).toBe(200);
    const { ticket } = ticketRes.json();

    // 3. HTTP Range seek (bytes=100-199 -> 206 Partial Content)
    const rangeRes = await ctx.app.inject({
      method: 'GET',
      url: `/v1/proxy/stream?st=${encodeURIComponent(ticket)}`,
      headers: { range: 'bytes=100-199' },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.headers['content-type']).toBe('audio/flac');
    expect(rangeRes.headers['accept-ranges']).toBe('bytes');
    expect(rangeRes.headers['content-range']).toBe('bytes 100-199/1024');
    expect(rangeRes.headers['content-length']).toBe('100');
    expect(rangeRes.headers['access-control-expose-headers']).toContain('Content-Range');
    expect(rangeRes.rawPayload.equals(mock.payload.subarray(100, 200))).toBe(true);

    // 4. HEAD request returns metadata with empty body
    const headRes = await ctx.app.inject({
      method: 'HEAD',
      url: `/v1/proxy/stream?st=${encodeURIComponent(ticket)}`,
    });
    expect(headRes.statusCode).toBe(200);
    expect(headRes.headers['content-length']).toBe('1024');
    expect(headRes.rawPayload.length).toBe(0);

    // 5. Direct Bearer auth + base64url ?u= full stream
    const encodedUrl = Buffer.from(`${mock.baseUrl}/audio/track.flac`, 'utf8').toString('base64url');
    const fullRes = await ctx.app.inject({
      method: 'GET',
      url: `/v1/proxy/stream?u=${encodedUrl}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.rawPayload.equals(mock.payload)).toBe(true);

    // 6. Tampered stream ticket rejected
    const tampered = await ctx.app.inject({
      method: 'GET',
      url: `/v1/proxy/stream?st=${encodeURIComponent(ticket + 'x')}`,
    });
    expect(tampered.statusCode).toBe(401);
  });

  it('streams delayed multi-chunk audio over a real HTTP socket without premature abort', async () => {
    const chunkA = Buffer.alloc(16 * 1024, 0x41);
    const chunkB = Buffer.alloc(16 * 1024, 0x42);
    const chunkC = Buffer.alloc(16 * 1024, 0x43);
    const expected = Buffer.concat([chunkA, chunkB, chunkC]);

    const slowUpstream = http.createServer((_req, res) => {
      res.writeHead(200, {
        'content-type': 'audio/flac',
        'content-length': String(expected.length),
        'accept-ranges': 'bytes',
      });
      res.write(chunkA);
      setTimeout(() => res.write(chunkB), 80);
      setTimeout(() => res.end(chunkC), 160);
    });

    await new Promise<void>((resolve) => slowUpstream.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (slowUpstream.address() as AddressInfo).port;
    const ctx = await createTestServer({
      ssrfOptions: { allowUnsafeForTests: true },
    });

    try {
      await ctx.app.listen({ host: '127.0.0.1', port: 0 });
      const proxyPort = (ctx.app.server.address() as AddressInfo).port;

      const admin = await registerUser(ctx, { username: 'streamer' });
      const token = admin.body.accessToken as string;

      const ticketRes = await ctx.app.inject({
        method: 'POST',
        url: '/v1/proxy/ticket',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          url: `http://127.0.0.1:${upstreamPort}/slow.flac`,
          profile: 'addon',
        },
      });
      expect(ticketRes.statusCode).toBe(200);
      const { ticket } = ticketRes.json();

      const liveRes = await fetch(
        `http://127.0.0.1:${proxyPort}/v1/proxy/stream?st=${encodeURIComponent(ticket)}`
      );
      expect(liveRes.status).toBe(200);
      const received = Buffer.from(await liveRes.arrayBuffer());
      expect(received.length).toBe(expected.length);
      expect(received.equals(expected)).toBe(true);
    } finally {
      await ctx.close();
      await new Promise<void>((resolve) => slowUpstream.close(() => resolve()));
    }
  });

  it('proxies binary SABR POST requests and streams application/vnd.yt-ump responses', async () => {
    const sentProto = Buffer.from([0x08, 0x96, 0x01, 0x12, 0x04, 0xde, 0xad, 0xbe, 0xef]);
    const umpResponse = Buffer.from([0x14, 0x05, 0x01, 0x02, 0x03, 0x04, 0x05]);
    let seenMethod = '';
    let seenBody = Buffer.alloc(0);
    let seenContentType = '';

    const sabrUpstream = http.createServer((req, res) => {
      seenMethod = req.method ?? '';
      seenContentType = String(req.headers['content-type'] ?? '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seenBody = Buffer.concat(chunks);
        res.writeHead(200, {
          'content-type': 'application/vnd.yt-ump',
          'content-length': String(umpResponse.length),
        });
        res.end(umpResponse);
      });
    });

    await new Promise<void>((resolve) => sabrUpstream.listen(0, '127.0.0.1', () => resolve()));
    const upstreamPort = (sabrUpstream.address() as AddressInfo).port;
    const testCtx = await createTestServer({
      ssrfOptions: { allowUnsafeForTests: true },
    });

    try {
      await testCtx.app.listen({ host: '127.0.0.1', port: 0 });
      const proxyPort = (testCtx.app.server.address() as AddressInfo).port;

      const user = await registerUser(testCtx, { username: 'sabruser' });
      const token = user.body.accessToken as string;

      const ticketRes = await testCtx.app.inject({
        method: 'POST',
        url: '/v1/proxy/ticket',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          url: `http://127.0.0.1:${upstreamPort}/videoplayback`,
          profile: 'yt_stream',
        },
      });
      expect(ticketRes.statusCode).toBe(200);
      const { ticket } = ticketRes.json();

      const liveRes = await fetch(
        `http://127.0.0.1:${proxyPort}/v1/proxy/stream?st=${encodeURIComponent(ticket)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-protobuf' },
          body: sentProto,
        }
      );
      expect(liveRes.status).toBe(200);
      expect(liveRes.headers.get('content-type')).toBe('application/vnd.yt-ump');
      const received = Buffer.from(await liveRes.arrayBuffer());
      expect(received.equals(umpResponse)).toBe(true);
      expect(seenMethod).toBe('POST');
      expect(seenContentType).toBe('application/x-protobuf');
      expect(seenBody.equals(sentProto)).toBe(true);
    } finally {
      await testCtx.close();
      await new Promise<void>((resolve) => sabrUpstream.close(() => resolve()));
    }
  });

  it('validates YouTube decipher target hosts and enforces auth on player endpoints', async () => {
    ctx = await createTestServer();
    const unauthMeta = await ctx.app.inject({ method: 'GET', url: '/v1/proxy/youtube/meta' });
    expect(unauthMeta.statusCode).toBe(401);

    const unauthDecipher = await ctx.app.inject({
      method: 'POST',
      url: '/v1/proxy/youtube/decipher',
      payload: { items: [{ url: 'https://rr1---sn-test.googlevideo.com/videoplayback?n=abc' }] },
    });
    expect(unauthDecipher.statusCode).toBe(401);

    const { body: auth } = await registerUser(ctx, { username: 'decipherguard' });
    const token = auth.accessToken as string;

    const badHost = await ctx.app.inject({
      method: 'POST',
      url: '/v1/proxy/youtube/decipher',
      headers: { authorization: `Bearer ${token}` },
      payload: { items: [{ url: 'https://evil.example.com/videoplayback?n=abc' }] },
    });
    expect(badHost.statusCode).toBe(400);
    expect(badHost.json().error.code).toBe('INVALID_TARGET_HOST');

    const badCipherHost = await ctx.app.inject({
      method: 'POST',
      url: '/v1/proxy/youtube/decipher',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        items: [
          {
            signatureCipher:
              's=abc&sp=sig&url=' + encodeURIComponent('http://127.0.0.1/videoplayback?n=abc'),
          },
        ],
      },
    });
    expect(badCipherHost.statusCode).toBe(403);
  });

  it('deciphers signatureCipher and n using cached player VM while preserving cver and adding pot', async () => {
    const testCtx = await createTestServer();
    const dispatcher = new Agent();
    try {
      const mockPlayer = new Player('test-player-id', 20802);
      mockPlayer.decipher = async (url?: string, signatureCipher?: string) => {
        const raw = url || signatureCipher || '';
        const params = new URLSearchParams(raw);
        const target = new URL(params.get('url') || raw);
        const sig = params.get('s');
        const sp = params.get('sp') || 'sig';
        if (sig) {
          target.searchParams.set(sp, sig.split('').reverse().join(''));
        }
        if (target.searchParams.get('n')) {
          target.searchParams.set('n', 'solved-n');
        }
        // Simulate youtubei.js rewriting cver to its own constant
        target.searchParams.set('cver', '1.20250219.01.00');
        return target.toString();
      };

      const service = createYoutubePlayerService({
        config: testCtx.config,
        dispatcher,
        loadPlayer: async () => mockPlayer,
      });

      const meta = await service.getMeta();
      expect(meta).toEqual({ playerId: 'test-player-id', signatureTimestamp: 20802 });

      const result = await service.decipher(
        [
          {
            signatureCipher:
              's=abc123&sp=sig&url=' +
              encodeURIComponent(
                'https://rr1---sn-test.googlevideo.com/videoplayback?n=raw&c=WEB_REMIX&cver=1.20260707.12.00'
              ),
          },
        ],
        'po-stream-tok'
      );

      expect(result.playerId).toBe('test-player-id');
      expect(result.signatureTimestamp).toBe(20802);
      expect(result.urls).toHaveLength(1);
      const out = new URL(result.urls[0]!);
      expect(out.searchParams.get('sig')).toBe('321cba');
      expect(out.searchParams.get('n')).toBe('solved-n');
      expect(out.searchParams.get('cver')).toBe('1.20260707.12.00');
      expect(out.searchParams.get('pot')).toBe('po-stream-tok');
    } finally {
      await dispatcher.close();
      await testCtx.close();
    }
  });
});
