import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type { AppConfig } from '../../config/env.js';
import { verifyAccessToken } from '../../lib/crypto.js';
import { AppError, forbidden } from '../../lib/errors.js';
import { createRequireAuth, extractBearerToken } from '../../plugins/authenticate.js';
import {
  createRemoteLoginSessionSchema,
  remoteLoginClientCommandSchema,
  remoteLoginWsAuthSchema,
} from './schemas.js';

interface OwnedRemoteSession {
  userId: string;
  provider: 'youtube' | 'spotify' | 'addon';
  expiresAt: number;
}

interface UpstreamSessionResponse {
  sessionId: string;
  provider: 'youtube' | 'spotify' | 'addon';
  expiresAt: number;
  viewport: { width: number; height: number };
}

function toUpstreamWsBase(httpBase: string): string {
  const parsed = new URL(httpBase);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return parsed.toString().replace(/\/+$/, '');
}

export function registerRemoteLoginRoutes(
  app: FastifyInstance,
  deps: { config: AppConfig }
): () => void {
  const { config } = deps;
  const requireAuth = createRequireAuth(config);
  const ownedSessions = new Map<string, OwnedRemoteSession>();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of ownedSessions.entries()) {
      if (session.expiresAt <= now) {
        ownedSessions.delete(id);
      }
    }
  }, 60_000);
  cleanupTimer.unref();

  app.get('/v1/remote-login/status', { preHandler: requireAuth }, async () => {
    if (!config.remoteLoginEnabled || !config.remoteLoginUrl) {
      return { enabled: false, reachable: false };
    }
    try {
      const res = await fetch(`${config.remoteLoginUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(3_000),
      });
      return { enabled: true, reachable: res.ok };
    } catch {
      return { enabled: true, reachable: false };
    }
  });

  app.post(
    '/v1/remote-login/sessions',
    {
      preHandler: requireAuth,
      config: {
        rateLimit: {
          max: 8,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      if (!config.remoteLoginEnabled || !config.remoteLoginUrl || !config.remoteLoginSecret) {
        throw new AppError(
          503,
          'REMOTE_LOGIN_DISABLED',
          'On-demand remote login is disabled on this server'
        );
      }

      const body = createRemoteLoginSessionSchema.parse(request.body);
      let res: Response;
      try {
        res = await fetch(`${config.remoteLoginUrl}/sessions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-remote-login-secret': config.remoteLoginSecret,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        throw new AppError(
          503,
          'REMOTE_LOGIN_UNAVAILABLE',
          'Remote login browser sidecar is unreachable. Make sure the auth-browser container is running.'
        );
      }

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as
          | { error?: { code?: string; message?: string } }
          | null;
        const status = res.status === 429 ? 429 : res.status >= 400 && res.status < 500 ? res.status : 502;
        throw new AppError(
          status,
          errBody?.error?.code ?? 'REMOTE_LOGIN_START_FAILED',
          errBody?.error?.message ?? `Remote login sidecar returned HTTP ${res.status}`
        );
      }

      const data = (await res.json()) as UpstreamSessionResponse;
      ownedSessions.set(data.sessionId, {
        userId: request.auth!.sub,
        provider: data.provider,
        expiresAt: data.expiresAt,
      });

      return reply.code(201).send(data);
    }
  );

  app.delete<{ Params: { sessionId: string } }>(
    '/v1/remote-login/sessions/:sessionId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { sessionId } = request.params;
      const owned = ownedSessions.get(sessionId);
      if (!owned) {
        return reply.code(204).send();
      }
      if (owned.userId !== request.auth!.sub) {
        throw forbidden('You do not own this remote login session');
      }
      ownedSessions.delete(sessionId);

      if (config.remoteLoginEnabled && config.remoteLoginUrl && config.remoteLoginSecret) {
        await fetch(
          `${config.remoteLoginUrl}/sessions/${encodeURIComponent(sessionId)}`,
          {
            method: 'DELETE',
            headers: { 'x-remote-login-secret': config.remoteLoginSecret },
            signal: AbortSignal.timeout(5_000),
          }
        ).catch(() => undefined);
      }

      return reply.code(204).send();
    }
  );

  app.get<{ Params: { sessionId: string } }>(
    '/v1/remote-login/ws/:sessionId',
    { websocket: true },
    async (socket: WebSocket, request) => {
      const sessionId = request.params.sessionId;
      if (!config.remoteLoginEnabled || !config.remoteLoginUrl || !config.remoteLoginSecret) {
        socket.close(4004, 'Remote login disabled');
        return;
      }

      const query = request.query as { token?: string };
      const initialToken = query.token?.trim() || extractBearerToken(request);

      const bridgeToUpstream = async (token: string) => {
        let claims;
        try {
          claims = await verifyAccessToken(token, config.jwtSecretKey);
        } catch {
          socket.close(4001, 'Unauthorized');
          return;
        }

        const owned = ownedSessions.get(sessionId);
        if (!owned || owned.expiresAt <= Date.now()) {
          ownedSessions.delete(sessionId);
          socket.close(4004, 'Session not found or expired');
          return;
        }
        if (owned.userId !== claims.sub) {
          socket.close(4003, 'Forbidden');
          return;
        }

        const upstreamUrl = `${toUpstreamWsBase(config.remoteLoginUrl!)}/ws/${encodeURIComponent(sessionId)}`;
        const upstream = new WebSocket(upstreamUrl, {
          headers: {
            'x-remote-login-secret': config.remoteLoginSecret!,
          },
          handshakeTimeout: 10_000,
        });

        const pendingCommands: string[] = [];
        let clientClosed = false;

        const closeBoth = (code = 1000, reason = 'Closed') => {
          if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
            socket.close(code, reason);
          }
          if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
            upstream.close();
          }
        };

        upstream.on('open', () => {
          while (pendingCommands.length > 0 && upstream.readyState === WebSocket.OPEN) {
            upstream.send(pendingCommands.shift()!);
          }
        });

        upstream.on('message', (raw) => {
          const text = raw.toString('utf8');
          // Check lifecycle completion without ever logging sensitive payloads (cookies)
          try {
            const parsed = JSON.parse(text) as { type?: string };
            if (parsed.type === 'complete' || parsed.type === 'closed') {
              ownedSessions.delete(sessionId);
            }
          } catch {
            // Ignore malformed JSON check
          }
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(text);
          }
        });

        upstream.on('close', (code, reasonBuf) => {
          if (!clientClosed) {
            ownedSessions.delete(sessionId);
          }
          const reason = reasonBuf.toString('utf8') || 'Session ended';
          if (socket.readyState === WebSocket.OPEN) {
            socket.close(code >= 1000 && code <= 4999 ? code : 1000, reason);
          }
        });

        upstream.on('error', () => {
          if (!clientClosed) {
            ownedSessions.delete(sessionId);
          }
          closeBoth(1011, 'Remote login sidecar disconnected');
        });

        socket.on('message', (raw) => {
          try {
            const parsed = remoteLoginClientCommandSchema.parse(JSON.parse(raw.toString('utf8')));
            const serialized = JSON.stringify(parsed);
            if (parsed.type === 'cancel') {
              ownedSessions.delete(sessionId);
            }
            if (upstream.readyState === WebSocket.OPEN) {
              upstream.send(serialized);
            } else if (upstream.readyState === WebSocket.CONNECTING && pendingCommands.length < 30) {
              pendingCommands.push(serialized);
            }
          } catch {
            // Ignore invalid input commands
          }
        });

        socket.on('close', () => {
          clientClosed = true;
          if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
            upstream.close();
          }
        });

        socket.on('error', () => {
          clientClosed = true;
          if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
            upstream.close();
          }
        });
      };

      if (initialToken) {
        await bridgeToUpstream(initialToken);
        return;
      }

      const authTimer = setTimeout(() => {
        socket.close(4001, 'Authentication timeout');
      }, 5_000);

      socket.once('close', () => clearTimeout(authTimer));
      socket.once('message', async (raw) => {
        clearTimeout(authTimer);
        try {
          const parsed = remoteLoginWsAuthSchema.parse(JSON.parse(raw.toString('utf8')));
          await bridgeToUpstream(parsed.token);
        } catch {
          socket.close(4001, 'Unauthorized');
        }
      });
    }
  );

  return () => {
    clearInterval(cleanupTimer);
    ownedSessions.clear();
  };
}
