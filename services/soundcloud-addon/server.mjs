import http from 'node:http';
import { SoundCloudClient } from './soundcloud.mjs';
import { createAddonHandler } from './handler.mjs';

const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const SOUNDCLOUD_CLIENT_ID = process.env.SOUNDCLOUD_CLIENT_ID || '';

const client = new SoundCloudClient({ clientId: SOUNDCLOUD_CLIENT_ID });
const handleRequest = createAddonHandler({ client, corsOrigin: CORS_ORIGIN });

const server = http.createServer(async (req, res) => {
  const result = await handleRequest(req.method || 'GET', req.url || '/', req.headers);
  res.writeHead(result.status, result.headers);
  if (req.method === 'HEAD') {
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
