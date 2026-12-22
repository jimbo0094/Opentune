import http from 'node:http';
import { YouTubeAddonClient } from './youtube.mjs';
import { createAddonHandler } from './handler.mjs';
import { createMediaSigner, streamProxiedMedia } from './mediaProxy.mjs';

const PORT = Number(process.env.PORT || 8791);
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const STREAM_PROXY = process.env.YT_STREAM_PROXY || 'always';

const client = new YouTubeAddonClient({ streamProxyMode: STREAM_PROXY });
const mediaSigner = createMediaSigner();
const handleRequest = createAddonHandler({
  client,
  corsOrigin: CORS_ORIGIN,
  mediaSigner,
  streamProxy: STREAM_PROXY,
});

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const method = req.method || 'GET';
  const rawUrl = req.url || '/';

  // Stream /media/<signedToken> directly without buffering in memory
  const mediaMatch = rawUrl.match(/^\/media\/([^/?#]+)/);
  if (mediaMatch && (method === 'GET' || method === 'HEAD' || method === 'OPTIONS')) {
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': CORS_ORIGIN,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, If-Range, Accept, Content-Type',
      });
      res.end();
      return;
    }
    await streamProxiedMedia({
      token: decodeURIComponent(mediaMatch[1]),
      signer: mediaSigner,
      req,
      res,
      corsOrigin: CORS_ORIGIN,
    });
    return;
  }

  let body = '';
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    body = await readBody(req).catch(() => '');
  }
  const result = await handleRequest(method, rawUrl, req.headers, body);
  res.writeHead(result.status, result.headers);
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(result.body);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[youtube-addon] OpenTune Protocol v2 add-on listening on http://${HOST}:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
