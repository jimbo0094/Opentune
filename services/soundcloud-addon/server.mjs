import http from 'node:http';
import { SoundCloudClient } from './soundcloud.mjs';
import { createAddonHandler } from './handler.mjs';

const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const SOUNDCLOUD_CLIENT_ID = process.env.SOUNDCLOUD_CLIENT_ID || '';
const SOUNDCLOUD_OAUTH_CLIENT_ID = process.env.SOUNDCLOUD_OAUTH_CLIENT_ID || '';
const SOUNDCLOUD_OAUTH_CLIENT_SECRET = process.env.SOUNDCLOUD_OAUTH_CLIENT_SECRET || '';
const SOUNDCLOUD_OAUTH_REDIRECT_URI = process.env.SOUNDCLOUD_OAUTH_REDIRECT_URI || '';

const client = new SoundCloudClient({
  clientId: SOUNDCLOUD_CLIENT_ID,
  oauthClientId: SOUNDCLOUD_OAUTH_CLIENT_ID,
  oauthClientSecret: SOUNDCLOUD_OAUTH_CLIENT_SECRET,
  oauthRedirectUri: SOUNDCLOUD_OAUTH_REDIRECT_URI,
});
const handleRequest = createAddonHandler({ client, corsOrigin: CORS_ORIGIN });

function readBody(req, maxBytes = 16 * 1024) {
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
  let body = '';
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    body = await readBody(req).catch(() => '');
  }
  const result = await handleRequest(method, req.url || '/', req.headers, body);
  res.writeHead(result.status, result.headers);
  if (method === 'HEAD') {
    res.end();
  } else {
    res.end(result.body);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[soundcloud-addon] OpenTune Protocol v2 add-on listening on http://${HOST}:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
