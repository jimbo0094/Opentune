import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config/env.js';
import { createRequireAuth } from '../../plugins/authenticate.js';
import {
  putVaultItemBodySchema,
  rotateVaultBodySchema,
  vaultSlotParamSchema,
} from './schemas.js';
import type { VaultService } from './service.js';

export function registerVaultRoutes(
  app: FastifyInstance,
  deps: { vaultService: VaultService; config: AppConfig }
): void {
  const requireAuth = createRequireAuth(deps.config);

  app.get('/v1/vault/kdf', { preHandler: requireAuth }, async (request) => {
    return { kdf: deps.vaultService.getKdf(request.auth!.sub) };
  });

  app.get('/v1/vault', { preHandler: requireAuth }, async (request) => {
    return deps.vaultService.getAll(request.auth!.sub);
  });

  app.get<{ Params: { slot: string } }>(
    '/v1/vault/:slot',
    { preHandler: requireAuth },
    async (request) => {
      const slot = vaultSlotParamSchema.parse(request.params.slot);
      return { item: deps.vaultService.getSlot(request.auth!.sub, slot) };
    }
  );

  app.put<{ Params: { slot: string } }>(
    '/v1/vault/:slot',
    { preHandler: requireAuth },
    async (request) => {
      const slot = vaultSlotParamSchema.parse(request.params.slot);
      const body = putVaultItemBodySchema.parse(request.body);
      const item = deps.vaultService.upsertSlot(
        request.auth!.sub,
        slot,
        request.auth!.did,
        body
      );
      return { item };
    }
  );

  app.delete<{ Params: { slot: string } }>(
    '/v1/vault/:slot',
    { preHandler: requireAuth },
    async (request, reply) => {
      const slot = vaultSlotParamSchema.parse(request.params.slot);
      deps.vaultService.deleteSlot(request.auth!.sub, slot, request.auth!.did);
      return reply.code(204).send();
    }
  );

  app.post('/v1/vault/rotate', { preHandler: requireAuth }, async (request) => {
    const body = rotateVaultBodySchema.parse(request.body);
    return deps.vaultService.rotateVault(request.auth!.sub, request.auth!.did, body);
  });
}
