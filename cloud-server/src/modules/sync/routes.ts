import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config/env.js';
import { createRequireAuth } from '../../plugins/authenticate.js';
import { syncPullQuerySchema, syncPushBodySchema } from './schemas.js';
import type { SyncService } from './service.js';

export function registerSyncRoutes(
  app: FastifyInstance,
  deps: { syncService: SyncService; config: AppConfig }
): void {
  const requireAuth = createRequireAuth(deps.config);

  app.get('/v1/sync/snapshot', { preHandler: requireAuth }, async (request) => {
    return deps.syncService.getSnapshot(request.auth!.sub);
  });

  app.get('/v1/sync/pull', { preHandler: requireAuth }, async (request) => {
    const query = syncPullQuerySchema.parse(request.query);
    return deps.syncService.pull(request.auth!.sub, query.since, query.limit);
  });

  app.post('/v1/sync/push', { preHandler: requireAuth }, async (request) => {
    const body = syncPushBodySchema.parse(request.body);
    return deps.syncService.push(request.auth!.sub, request.auth!.did, body);
  });
}
