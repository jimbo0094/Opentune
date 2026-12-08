import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { createTestServer, registerUser } from './helpers.js';

const TEST_SECRET = 'test-remote-login-secret-0123456789abcdef';

function startMockAuthBrowser() {
  const receivedCommands: unknown[] = [];
  const deletedSessions: string[] = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', activeSessions: 0 }));
      return;
    }
    if (req.headers['x-remote-login-secret'] !== TEST_SECRET) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Bad secret' } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/sessions') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        provider: 'youtube' | 'spotify';
      };
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          sessionId: 'sess-mock-1',
          provider: body.provider,
          expiresAt: Date.now() + 180_000,
          viewport: { width: 440, height: 720 },
        })
      );
      return;
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/sessions/')) {
      deletedSessions.push(url.pathname.split('/').pop()!);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.headers['x-remote-login-secret'] !== TEST_SECRET) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: 'status', status: 'ready', viewport: { width: 440, height: 720 } }));
      ws.send(JSON.stringify({ type: 'frame', data: 'ZmFrZWpwZWc=', width: 440, height: 720 }));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string };
        receivedCommands.push(msg);
        if (msg.type === 'type') {
          ws.send(
            JSON.stringify({
              type: 'complete',
              provider: 'spotify',
              credentials: { sp_dc: 'mock_sp_dc_token_value_123456' },
            })
          );
        }
      });
    });
  });

  return new Promise<{
    url: string;
    receivedCommands: unknown[];
    deletedSessions: string[];
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        receivedCommands,
        deletedSessions,
        close: () =>
          new Promise<void>((done) => {
            wss.close(() => server.close(() => done()));
          }),
      });
    });
  });
}

describe('Opt-in Remote Login Module', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('reports disabled by default and rejects session creation when REMOTE_LOGIN_URL is unset', async () => {
    const ctx = await createTestServer();
    cleanups.push(() => ctx.close());

    const health = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().capabilities.remoteLogin).toBe(false);

    const authStatus = await ctx.app.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(authStatus.statusCode).toBe(200);
    expect(authStatus.json().remoteLoginEnabled).toBe(false);

    const admin = await registerUser(ctx, { username: 'admin' });
    const token = admin.body.accessToken as string;

    const status = await ctx.app.inject({
      method: 'GET',
      url: '/v1/remote-login/status',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ enabled: false, reachable: false });

    const create = await ctx.app.inject({
      method: 'POST',
      url: '/v1/remote-login/sessions',
      headers: { authorization: `Bearer ${token}` },
      payload: { provider: 'youtube' },
    });
    expect(create.statusCode).toBe(503);
    expect(create.json().error.code).toBe('REMOTE_LOGIN_DISABLED');
  });

  it('bridges authenticated sessions, enforces ownership, and relays frames/commands/credentials', async () => {
    const mockBrowser = await startMockAuthBrowser();
    cleanups.push(() => mockBrowser.close());

    const ctx = await createTestServer({
      envOverrides: {
        REGISTRATION_MODE: 'open',
        REMOTE_LOGIN_URL: mockBrowser.url,
        REMOTE_LOGIN_SECRET: TEST_SECRET,
      },
    });
    cleanups.push(() => ctx.close());

    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (ctx.app.server.address() as { port: number }).port;

    const authStatus = await ctx.app.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(authStatus.json().remoteLoginEnabled).toBe(true);

    const alice = await registerUser(ctx, { username: 'alice' });
    const bob = await registerUser(ctx, { username: 'bob' });
    const aliceToken = alice.body.accessToken as string;
    const bobToken = bob.body.accessToken as string;

    const rlStatus = await ctx.app.inject({
      method: 'GET',
      url: '/v1/remote-login/status',
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(rlStatus.json()).toEqual({ enabled: true, reachable: true });

    const created = await ctx.app.inject({
      method: 'POST',
      url: '/v1/remote-login/sessions',
      headers: { authorization: `Bearer ${aliceToken}` },
      payload: { provider: 'spotify' },
    });
    expect(created.statusCode).toBe(201);
    const { sessionId } = created.json() as { sessionId: string };
    expect(sessionId).toBe('sess-mock-1');

    // Bob cannot delete Alice's session
    const bobDelete = await ctx.app.inject({
      method: 'DELETE',
      url: `/v1/remote-login/sessions/${sessionId}`,
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobDelete.statusCode).toBe(403);

    // Bob cannot hijack Alice's WS
    const bobCloseCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/remote-login/ws/${sessionId}`);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: bobToken })));
      ws.on('close', (code) => resolve(code));
    });
    expect(bobCloseCode).toBe(4003);

    // Alice connects, receives status + frame, sends click + type, receives captured sp_dc
    const messages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/remote-login/ws/${sessionId}`);
      const timer = setTimeout(() => reject(new Error('WS test timed out')), 5000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: aliceToken }));
      });
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        messages.push(msg);
        if (msg.type === 'frame') {
          ws.send(JSON.stringify({ type: 'click', x: 120, y: 240 }));
          ws.send(JSON.stringify({ type: 'type', text: 'hello@example.com' }));
        }
        if (msg.type === 'complete') {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(messages.some((m) => m.type === 'frame' && m.data === 'ZmFrZWpwZWc=')).toBe(true);
    expect(messages.some((m) => m.type === 'complete')).toBe(true);
    expect(mockBrowser.receivedCommands).toEqual([
      { type: 'click', x: 120, y: 240 },
      { type: 'type', text: 'hello@example.com' },
    ]);
  });
});
