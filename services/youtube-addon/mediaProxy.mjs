import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const DEFAULT_SECRET = crypto.randomBytes(32).toString('hex');

/**
 * Verify that a target URL is strictly on YouTube's googlevideo.com CDN
 * so the media proxy can never be abused as an open SSRF relay.
 */
export function isAllowedMediaUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'googlevideo.com' || host.endsWith('.googlevideo.com');
}

export function createMediaSigner(secret = process.env.YT_MEDIA_PROXY_SECRET || DEFAULT_SECRET) {
  function sign(payloadObj, ttlSeconds = 6 * 3600) {
    const payload = {
      ...payloadObj,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  function verify(token) {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const encoded = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!parsed || typeof parsed.u !== 'string') return null;
      if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) return null;
      if (!isAllowedMediaUrl(parsed.u)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  return { sign, verify };
}

/**
 * Stream a signed googlevideo.com URL directly to an HTTP response with full
 * Range / 206 Partial Content support and zero disk buffering.
 */
export async function streamProxiedMedia({ token, signer, req, res, corsOrigin = '*', fetchImpl = fetch }) {
  const corsHeaders = {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-Range, Accept, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
  };

  const entry = signer.verify(token);
  if (!entry) {
    res.writeHead(403, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Invalid or expired media token' }));
    return;
  }

  const upstreamHeaders = {
    'User-Agent': entry.ua || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: '*/*',
  };
  if (req.headers?.range) upstreamHeaders.Range = String(req.headers.range);
  if (req.headers?.['if-range']) upstreamHeaders['If-Range'] = String(req.headers['if-range']);

  const controller = new AbortController();
  const onClose = () => controller.abort();
  req.on('close', onClose);

  try {
    const upstream = await fetchImpl(entry.u, {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: upstreamHeaders,
      redirect: 'follow',
      signal: controller.signal,
    });

    const outHeaders = {
      ...corsHeaders,
      'Cache-Control': 'private, max-age=3600',
    };
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const val = upstream.headers.get(h);
      if (val) outHeaders[h] = val;
    }
    if (!outHeaders['accept-ranges']) outHeaders['accept-ranges'] = 'bytes';
    if (!outHeaders['content-type'] && entry.ct) outHeaders['content-type'] = entry.ct;

    res.writeHead(upstream.status, outHeaders);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      const aborted = err && (err.name === 'AbortError' || controller.signal.aborted);
      if (!aborted) {
        res.writeHead(502, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: `Upstream media error: ${err instanceof Error ? err.message : String(err)}` }));
      }
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    req.off('close', onClose);
  }
}
