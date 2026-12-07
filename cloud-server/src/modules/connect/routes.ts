import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { AppConfig } from '../../config/env.js';
import { verifyConnectToken } from '../../lib/crypto.js';
import {
  createRequireAuth,
  extractBearerToken,
} from '../../plugins/authenticate.js';
import type { ConnectHub } from './hub.js';
import type { GuestPinStore } from './pinStore.js';
import {
  createGuestPinBodySchema,
  guestJoinBodySchema,
  wsAuthMessageSchema,
} from './schemas.js';

export function registerConnectRoutes(
  app: FastifyInstance,
  deps: {
    config: AppConfig;
    hub: ConnectHub;
    pinStore: GuestPinStore;
  }
): void {
  const requireAuth = createRequireAuth(deps.config);

  // Create a 6-digit guest PIN for Android TV or another host device
  app.post('/v1/connect/guest-pin', { preHandler: requireAuth }, async (request, reply) => {
    const body = createGuestPinBodySchema.parse(request.body ?? {});
    const deviceId = body.deviceId ?? request.auth!.did;
    const deviceName = body.deviceName ?? request.auth!.dname;
    const result = deps.pinStore.createPin(request.auth!.sub, deviceId, deviceName, {
      pinTtlSeconds: body.pinTtlSeconds,
      sessionTtlSeconds: body.sessionTtlSeconds,
    });
    return reply.code(201).send(result);
  });

  // List active guest PINs and connected guest sessions for this account
  app.get('/v1/connect/guests', { preHandler: requireAuth }, async (request) => {
    return deps.pinStore.listForUser(request.auth!.sub);
  });

  // Revoke a guest PIN or kick an individual guest session
  app.delete<{ Params: { id: string } }>(
    '/v1/connect/guests/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      deps.pinStore.revoke(request.auth!.sub, request.params.id);
      return reply.code(204).send();
    }
  );

  // Public endpoint for living-room guests to join a TV with a 6-digit PIN (strictly rate-limited)
  app.post(
    '/v1/connect/guest-join',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
    },
    async (request) => {
      const body = guestJoinBodySchema.parse(request.body);
      return deps.pinStore.joinWithPin(body.pin, body.guestName);
    }
  );

  // Real-time WebSocket hub for account devices + paired TV guests
  app.get('/v1/connect/ws', { websocket: true }, async (socket: WebSocket, request) => {
    const query = request.query as { token?: string };
    const initialToken = query.token?.trim() || extractBearerToken(request);

    const completeAuth = async (token: string, capabilities?: string[]) => {
      const claims = await verifyConnectToken(token, deps.config.jwtSecretKey);
      if (claims.typ === 'access') {
        deps.hub.attachAccountPeer(socket, claims, capabilities);
        return;
      }

      if (!deps.pinStore.isGuestSessionActive(claims.gsid)) {
        socket.close(4003, 'Guest session expired or revoked');
        return;
      }
      deps.hub.attachGuestPeer(socket, claims);
    };

    if (initialToken) {
      try {
        await completeAuth(initialToken);
      } catch {
        socket.close(4001, 'Unauthorized');
      }
      return;
    }

    // Allow first-frame authentication within 5 seconds (useful for browser WebSocket API without query tokens)
    const authTimer = setTimeout(() => {
      socket.close(4001, 'Authentication timeout');
    }, 5_000);

    socket.once('close', () => clearTimeout(authTimer));
    socket.once('message', async (raw) => {
      clearTimeout(authTimer);
      try {
        const parsed = wsAuthMessageSchema.parse(JSON.parse(raw.toString('utf8')));
        await completeAuth(parsed.token, parsed.capabilities);
      } catch {
        socket.close(4001, 'Unauthorized');
      }
    });
  });
}
