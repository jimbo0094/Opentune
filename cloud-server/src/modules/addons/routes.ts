import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config/env.js';
import { createRequireAdmin, createRequireAuth } from '../../plugins/authenticate.js';
import {
  addonIdParamSchema,
  createServerAddonSchema,
  setUserAddonPrefSchema,
  updateServerAddonSchema,
} from './schemas.js';
import type { AddonsService } from './service.js';

export interface AddonRoutesDeps {
  addonsService: AddonsService;
  config: AppConfig;
}

export function registerAddonRoutes(app: FastifyInstance, deps: AddonRoutesDeps): void {
  const { addonsService, config } = deps;
  const requireAuth = createRequireAuth(config);
  const requireAdmin = createRequireAdmin(config);

  // Authenticated user: get all enabled server add-ons with user's effective on/off state
  app.get('/v1/addons', { preHandler: [requireAuth] }, async (request) => {
    const addons = addonsService.listForUser(request.auth!.sub);
    return { addons };
  });

  // Authenticated user: opt in/out of a server add-on (catalog or auto_enable)
  app.put('/v1/addons/:id/preference', { preHandler: [requireAuth] }, async (request) => {
    const { id } = addonIdParamSchema.parse(request.params);
    const { enabled } = setUserAddonPrefSchema.parse(request.body);
    const addon = addonsService.setUserPreference(request.auth!.sub, id, enabled);
    return { addon };
  });

  // Admin: list all server add-ons (including disabled)
  app.get('/v1/addons/admin', { preHandler: [requireAdmin] }, async () => {
    const addons = addonsService.listAdmin();
    return { addons };
  });

  // Admin: register or update a server add-on by URL
  app.post('/v1/addons/admin', { preHandler: [requireAdmin] }, async (request, reply) => {
    const body = createServerAddonSchema.parse(request.body);
    const addon = await addonsService.addServerAddon(request.auth!.sub, body);
    return reply.code(201).send({ addon });
  });

  // Admin: update mode, enabled, name, or sortOrder
  app.patch('/v1/addons/admin/:id', { preHandler: [requireAdmin] }, async (request) => {
    const { id } = addonIdParamSchema.parse(request.params);
    const body = updateServerAddonSchema.parse(request.body);
    const addon = addonsService.updateServerAddon(id, body);
    return { addon };
  });

  // Admin: re-fetch manifest.json from the add-on server
  app.post('/v1/addons/admin/:id/refresh', { preHandler: [requireAdmin] }, async (request) => {
    const { id } = addonIdParamSchema.parse(request.params);
    const addon = await addonsService.refreshServerAddon(id);
    return { addon };
  });

  // Admin: delete a server add-on
  app.delete('/v1/addons/admin/:id', { preHandler: [requireAdmin] }, async (request, reply) => {
    const { id } = addonIdParamSchema.parse(request.params);
    addonsService.deleteServerAddon(id);
    return reply.code(204).send();
  });
}
