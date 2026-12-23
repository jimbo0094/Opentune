import http from 'node:http';
import { SpotifyAddonClient } from './spotify.mjs';
import { createAddonHandler } from './handler.mjs';

const PORT = Number(process.env.PORT || 8792);
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

const client = new SpotifyAddonClient();
const handleRequest = createAddonHandler({ client, corsOrigin: CORS_ORIGIN });

const server = http.createServer(async (req, res) => {
  try {
    let rawBody = '';
    if (req.method === 'POST' || req.method === 'DELETE' || req.method === 'PUT') {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 256 * 1024) break;
        chunks.push(chunk);
      }
      rawBody = Buffer.concat(chunks).toString('utf8');
    }
    const reply = await handleRequest(req.method, req.url || '/', req.headers, rawBody);
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  } catch (err) {
    console.error('[spotify-addon] unhandled:', err);
    if (!res.headersSent) {
      res.writeHead(500, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': CORS_ORIGIN,
      });
    }
    res.end(JSON.stringify({ error: 'Internal server error' }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[spotify-addon] OpenTune Protocol v2 Spotify add-on listening on http://${HOST}:${PORT}`);
});
