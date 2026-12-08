import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config/env.js';
import {
  createRequireAdmin,
  createRequireAuth,
} from '../../plugins/authenticate.js';
import {
  changePasswordBodySchema,
  createInviteBodySchema,
  deviceCodeApproveBodySchema,
  deviceCodePollBodySchema,
  deviceCodeStartBodySchema,
  loginBodySchema,
  logoutBodySchema,
  refreshBodySchema,
  registerBodySchema,
} from './schemas.js';
import type { AuthService } from './service.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { authService: AuthService; config: AppConfig }
): void {
  const requireAuth = createRequireAuth(deps.config);
  const requireAdmin = createRequireAdmin(deps.config);

  const authTightRateLimit = {
    rateLimit: {
      max: 20,
      timeWindow: '1 minute',
    },
  };

  app.get('/v1/auth/status', async () => {
    return {
      ...deps.authService.getRegistrationStatus(),
      remoteLoginEnabled: deps.config.remoteLoginEnabled,
    };
  });

  app.post('/v1/auth/register', { config: authTightRateLimit }, async (request, reply) => {
    const body = registerBodySchema.parse(request.body);
    const result = await deps.authService.register(body, {
      userAgent: request.headers['user-agent'],
      ipAddress: request.ip,
    });
    return reply.code(201).send(result);
  });

  app.post('/v1/auth/login', { config: authTightRateLimit }, async (request) => {
    const body = loginBodySchema.parse(request.body);
    return deps.authService.login(body, {
      userAgent: request.headers['user-agent'],
      ipAddress: request.ip,
    });
  });

  app.post('/v1/auth/refresh', { config: authTightRateLimit }, async (request) => {
    const body = refreshBodySchema.parse(request.body);
    return deps.authService.refresh(body.refreshToken, {
      userAgent: request.headers['user-agent'],
      ipAddress: request.ip,
    });
  });

  app.post('/v1/auth/logout', { preHandler: requireAuth }, async (request, reply) => {
    const body = logoutBodySchema.parse(request.body ?? {});
    deps.authService.logout(request.auth!.sub, request.auth!.sid, body);
    return reply.code(204).send();
  });

  app.get('/v1/auth/me', { preHandler: requireAuth }, async (request) => {
    const user = deps.authService.getUserProfile(request.auth!.sub);
    return {
      user,
      session: {
        sessionId: request.auth!.sid,
        deviceId: request.auth!.did,
        deviceName: request.auth!.dname,
        platform: request.auth!.plat,
      },
    };
  });

  app.post('/v1/auth/password', { preHandler: requireAuth }, async (request) => {
    const body = changePasswordBodySchema.parse(request.body);
    const user = await deps.authService.changePassword(request.auth!.sub, body);
    return { user };
  });

  app.get('/v1/auth/sessions', { preHandler: requireAuth }, async (request) => {
    return {
      sessions: deps.authService.listSessions(request.auth!.sub, request.auth!.sid),
    };
  });

  app.delete<{ Params: { id: string } }>(
    '/v1/auth/sessions/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      deps.authService.revokeSession(request.auth!.sub, request.params.id);
      return reply.code(204).send();
    }
  );

  // Admin invite management
  app.post('/v1/auth/invites', { preHandler: requireAdmin }, async (request, reply) => {
    const body = createInviteBodySchema.parse(request.body ?? {});
    const invite = deps.authService.createInvite(request.auth!.sub, body);
    return reply.code(201).send(invite);
  });

  app.get('/v1/auth/invites', { preHandler: requireAdmin }, async () => {
    return { invites: deps.authService.listInvites() };
  });

  app.delete<{ Params: { code: string } }>(
    '/v1/auth/invites/:code',
    { preHandler: requireAdmin },
    async (request, reply) => {
      deps.authService.revokeInvite(request.params.code);
      return reply.code(204).send();
    }
  );

  // Passwordless TV / Device Code Login
  app.post('/v1/auth/device-code', { config: authTightRateLimit }, async (request, reply) => {
    const body = deviceCodeStartBodySchema.parse(request.body ?? {});
    const result = deps.authService.startDeviceCode(body);
    return reply.code(201).send(result);
  });

  app.get<{ Params: { code: string } }>(
    '/v1/auth/device-code/:code',
    { preHandler: requireAuth },
    async (request) => {
      return deps.authService.getDeviceCodeInfo(request.params.code);
    }
  );

  app.post('/v1/auth/device-code/approve', { preHandler: requireAuth }, async (request, reply) => {
    const body = deviceCodeApproveBodySchema.parse(request.body);
    deps.authService.approveDeviceCode(request.auth!.sub, body.code, body.wrappedVaultKey);
    return reply.code(200).send({ approved: true });
  });

  app.post('/v1/auth/device-code/poll', async (request) => {
    const body = deviceCodePollBodySchema.parse(request.body);
    return deps.authService.pollDeviceCode(body.code, body.pollToken, {
      userAgent: request.headers['user-agent'],
      ipAddress: request.ip,
    });
  });
}
