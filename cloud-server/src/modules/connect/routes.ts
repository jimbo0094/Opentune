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
import type { RegisteredTvStore } from './tvStore.js';
import {
  createGuestPinBodySchema,
  guestJoinBodySchema,
  registerTvBodySchema,
  tvPairConfirmBodySchema,
  tvPairStartBodySchema,
  tvSaveCredentialsBodySchema,
  wsAuthMessageSchema,
} from './schemas.js';

export function registerConnectRoutes(
  app: FastifyInstance,
  deps: {
    config: AppConfig;
    hub: ConnectHub;
    pinStore: GuestPinStore;
    tvStore: RegisteredTvStore;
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

  // --- Standby Android TV registration & Wake-to-Play (Android TV Remote v2) ---

  app.post('/v1/connect/tv/register', { preHandler: requireAuth }, async (request, reply) => {
    const body = registerTvBodySchema.parse(request.body ?? {});
    const deviceId = body.deviceId ?? request.auth!.did;
    const deviceName = body.deviceName ?? request.auth!.dname;
    const record = await deps.tvStore.registerTv(request.auth!.sub, {
      deviceId,
      deviceName,
      lanIp: body.lanIp,
      appLink: body.appLink,
    });
    return reply.code(200).send({ tv: record });
  });

  app.get('/v1/connect/tv', { preHandler: requireAuth }, async (request) => {
    return { tvs: deps.tvStore.listForUser(request.auth!.sub) };
  });

  app.delete<{ Params: { deviceId: string } }>(
    '/v1/connect/tv/:deviceId',
    { preHandler: requireAuth },
    async (request, reply) => {
      deps.tvStore.removeTv(request.auth!.sub, request.params.deviceId);
      return reply.code(204).send();
    }
  );

  app.post<{ Params: { deviceId: string } }>(
    '/v1/connect/tv/:deviceId/pair/start',
    { preHandler: requireAuth },
    async (request) => {
      const body = tvPairStartBodySchema.parse(request.body ?? {});
      return deps.tvStore.startPairing(request.auth!.sub, request.params.deviceId, body.lanIp);
    }
  );

  app.post<{ Params: { deviceId: string } }>(
    '/v1/connect/tv/:deviceId/pair/confirm',
    { preHandler: requireAuth },
    async (request) => {
      const body = tvPairConfirmBodySchema.parse(request.body ?? {});
      const tv = await deps.tvStore.confirmPairing(
        request.auth!.sub,
        request.params.deviceId,
        body.code
      );
      return { tv };
    }
  );

  app.put<{ Params: { deviceId: string } }>(
    '/v1/connect/tv/:deviceId/credentials',
    { preHandler: requireAuth },
    async (request) => {
      const body = tvSaveCredentialsBodySchema.parse(request.body ?? {});
      const tv = deps.tvStore.saveCredentials(
        request.auth!.sub,
        request.params.deviceId,
        body.certPem,
        body.keyPem
      );
      return { tv };
    }
  );

  app.get<{ Params: { deviceId: string } }>(
    '/v1/connect/tv/:deviceId/wake-config',
    { preHandler: requireAuth },
    async (request) => {
      return { tv: deps.tvStore.getWakeConfig(request.auth!.sub, request.params.deviceId) };
    }
  );

  app.post<{ Params: { deviceId: string } }>(
    '/v1/connect/tv/:deviceId/wake',
    { preHandler: requireAuth },
    async (request) => {
      return deps.tvStore.wakeTv(request.auth!.sub, request.params.deviceId);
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
