import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Dispatcher } from 'undici';
import type { AppConfig } from '../../config/env.js';
import {
  signStreamTicket,
  verifyAccessToken,
  verifyStreamTicket,
} from '../../lib/crypto.js';
import { badRequest, unauthorized } from '../../lib/errors.js';
import {
  parseAndValidateProxyUrl,
  type SsrfOptions,
} from '../../lib/ssrf.js';
import {
  createRequireAuth,
  extractBearerToken,
} from '../../plugins/authenticate.js';
import { extractSafeResponseHeaders } from './profiles.js';
import {
  proxyFetchBodySchema,
  proxyProfileSchema,
  proxyStreamQuerySchema,
  proxyTicketBodySchema,
  proxyYoutubeDecipherBodySchema,
  proxyYoutubeMetaQuerySchema,
  type ProxyProfile,
} from './schemas.js';
import { executeSafeUpstreamRequest, readBoundedBody } from './stream.js';
import { createYoutubePlayerService, type YoutubePlayerService } from './youtubePlayer.js';

const STREAM_FORWARDED_REQUEST_HEADERS = [
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'accept',
] as const;

const STREAM_FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
] as const;

export function registerProxyRoutes(
  app: FastifyInstance,
  deps: {
    config: AppConfig;
    dispatcher: Dispatcher;
    ssrfOptions?: SsrfOptions;
    youtubePlayer?: YoutubePlayerService;
  }
): void {
  const requireAuth = createRequireAuth(deps.config);
  const youtubePlayer =
    deps.youtubePlayer ??
    createYoutubePlayerService({
      config: deps.config,
      dispatcher: deps.dispatcher,
      ssrfOptions: deps.ssrfOptions,
    });

  app.get('/v1/proxy/youtube/meta', { preHandler: requireAuth }, async (request) => {
    const query = proxyYoutubeMetaQuerySchema.parse(request.query);
    const refresh = query.refresh === '1' || query.refresh === 'true';
    return youtubePlayer.getMeta(refresh);
  });

  app.post('/v1/proxy/youtube/decipher', { preHandler: requireAuth }, async (request) => {
    const body = proxyYoutubeDecipherBodySchema.parse(request.body);
    return youtubePlayer.decipher(body.items, body.poToken);
  });

  // 1. Mint short-lived signed stream ticket for <audio> / Shaka / ExoPlayer / AVPlayer
  app.post('/v1/proxy/ticket', { preHandler: requireAuth }, async (request) => {
    const body = proxyTicketBodySchema.parse(request.body);
    // Validate URL upfront so invalid/SSRF URLs are rejected immediately
    parseAndValidateProxyUrl(body.url, deps.ssrfOptions);

    const ttlSeconds = Math.min(
      body.ttlSeconds ?? deps.config.streamTicketTtlSeconds,
      deps.config.streamTicketTtlSeconds
    );
    const expiresAt = Date.now() + ttlSeconds * 1000;

    const ticket = signStreamTicket(
      {
        uid: request.auth!.sub,
        url: body.url,
        profile: body.profile,
        headers: body.headers,
        exp: expiresAt,
      },
      deps.config.streamTicketKey
    );

    const streamUrl = `${deps.config.publicBaseUrl}/v1/proxy/stream?st=${encodeURIComponent(ticket)}`;
    return {
      ticket,
      streamUrl,
      expiresAt,
    };
  });

  // 2. CORS-free API & Metadata fetch proxy (replaces browser extension bridge)
  app.post('/v1/proxy/fetch', { preHandler: requireAuth }, async (request, reply) => {
    const body = proxyFetchBodySchema.parse(request.body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.config.proxyTimeoutMs);

    // Note: in Node 18+/22, request.raw emits 'close' as soon as the request body is read,
    // NOT when the client disconnects. Listen on reply.raw 'close' instead.
    const onClose = () => {
      if (!reply.raw.writableFinished) {
        controller.abort();
      }
    };
    reply.raw.once('close', onClose);

    try {
      const upstream = await executeSafeUpstreamRequest({
        url: body.url,
        method: body.method,
        profile: body.profile,
        headers: body.headers,
        body: body.body,
        dispatcher: deps.dispatcher,
        signal: controller.signal,
        ssrfOptions: deps.ssrfOptions,
      });

      const buffer =
        body.method === 'HEAD'
          ? Buffer.alloc(0)
          : await readBoundedBody(upstream.body, deps.config.proxyFetchMaxBytes);

      return {
        status: upstream.statusCode,
        finalUrl: upstream.finalUrl,
        headers: extractSafeResponseHeaders(upstream.headers),
        body:
          body.responseType === 'base64'
            ? buffer.toString('base64')
            : buffer.toString('utf8'),
        encoding: body.responseType,
      };
    } finally {
      clearTimeout(timer);
      reply.raw.off('close', onClose);
    }
  });

  // 3. Zero-buffer Audio / Media Stream Proxy with full HTTP Range (206 Partial Content) & SABR POST support
  const handleStream = async (
    request: FastifyRequest,
    reply: FastifyReply,
    method: 'GET' | 'HEAD' | 'POST'
  ) => {
    const query = proxyStreamQuerySchema.parse(request.query);

    let targetUrl: string;
    let profile: ProxyProfile = 'none';
    let extraHeaders: Record<string, string> = {};

    if (query.st) {
      const ticket = verifyStreamTicket(query.st, deps.config.streamTicketKey);
      targetUrl = ticket.url;
      profile = proxyProfileSchema.parse(ticket.profile);
      extraHeaders = { ...(ticket.headers ?? {}) };
    } else {
      const bearer = extractBearerToken(request);
      if (!bearer) {
        throw unauthorized(
          'Stream proxy requires a valid stream ticket (?st=) or Bearer access token',
          'MISSING_STREAM_AUTH'
        );
      }
      await verifyAccessToken(bearer, deps.config.jwtSecretKey);

      if (!query.u) {
        throw badRequest('Missing base64url target URL parameter (?u=)', 'MISSING_URL');
      }
      try {
        targetUrl = Buffer.from(query.u, 'base64url').toString('utf8');
      } catch {
        throw badRequest('Invalid base64url parameter (?u=)', 'INVALID_URL');
      }
      profile = query.profile ?? 'none';
    }

    // Forward client Range / conditional headers directly upstream for seeking
    for (const hdr of STREAM_FORWARDED_REQUEST_HEADERS) {
      const val = request.headers[hdr];
      if (typeof val === 'string' && val.length > 0) {
        extraHeaders[hdr] = val;
      }
    }
    if (method === 'POST') {
      const ct = request.headers['content-type'];
      if (typeof ct === 'string' && ct.length > 0) {
        extraHeaders['content-type'] = ct;
      }
    }

    const controller = new AbortController();
    const headerTimer = setTimeout(() => controller.abort(), deps.config.proxyTimeoutMs);

    // Only abort upstream if the client actually drops the response socket before completion.
    // (In Node 22, request.raw 'close' fires immediately after GET headers are consumed and
    // would prematurely abort long-lived audio streams mid-song!)
    let nodeStream: Readable | null = null;
    const onResponseClose = () => {
      if (!reply.raw.writableFinished) {
        if (nodeStream && !nodeStream.destroyed) {
          nodeStream.destroy();
        }
        controller.abort();
      }
    };
    reply.raw.once('close', onResponseClose);

    const requestBody =
      method === 'POST' && (Buffer.isBuffer(request.body) || typeof request.body === 'string')
        ? request.body
        : undefined;

    let upstream;
    try {
      upstream = await executeSafeUpstreamRequest({
        url: targetUrl,
        method,
        profile,
        headers: extraHeaders,
        body: requestBody,
        dispatcher: deps.dispatcher,
        signal: controller.signal,
        ssrfOptions: deps.ssrfOptions,
      });
    } catch (err) {
      reply.raw.off('close', onResponseClose);
      throw err;
    } finally {
      clearTimeout(headerTimer);
    }

    reply.code(upstream.statusCode);
    for (const hdr of STREAM_FORWARDED_RESPONSE_HEADERS) {
      const val = upstream.headers[hdr];
      if (typeof val === 'string') {
        reply.header(hdr, val);
      } else if (Array.isArray(val) && val.length > 0) {
        reply.header(hdr, val.join(', '));
      }
    }

    // Ensure players can inspect Range & UMP Content-Type headers across origins
    reply.header(
      'Access-Control-Expose-Headers',
      'Content-Range, Content-Length, Accept-Ranges, Content-Type, ETag'
    );
    reply.header('Cache-Control', 'private, no-store');

    // Prevent unhandled 'error' events if upstream body aborts during cleanup
    upstream.body.on('error', () => {});

    if (method === 'HEAD') {
      await upstream.body.dump().catch(() => {});
      reply.raw.off('close', onResponseClose);
      return reply.send();
    }

    // Stream upstream body directly to client without buffering in memory
    nodeStream = Readable.from(upstream.body);
    nodeStream.once('error', () => {
      upstream.body.destroy();
    });

    return reply.send(nodeStream);
  };

  const streamRateLimit = {
    rateLimit: {
      max: Math.max(deps.config.rateLimitMax * 6, 1800),
      timeWindow: '1 minute',
    },
  };

  app.register(async (streamScope) => {
    // Pass raw binary bodies (e.g. YouTube SABR protobuf POSTs) straight through as Buffer
    streamScope.removeAllContentTypeParsers();
    streamScope.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    streamScope.get(
      '/v1/proxy/stream',
      { exposeHeadRoute: false, config: streamRateLimit },
      async (request, reply) => handleStream(request, reply, 'GET')
    );
    streamScope.head('/v1/proxy/stream', { config: streamRateLimit }, async (request, reply) =>
      handleStream(request, reply, 'HEAD')
    );
    streamScope.post('/v1/proxy/stream', { config: streamRateLimit }, async (request, reply) =>
      handleStream(request, reply, 'POST')
    );
  });
}
