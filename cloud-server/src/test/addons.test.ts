import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestServer, registerUser } from './helpers.js';

describe('server-managed add-ons (/v1/addons)', () => {
  let mockAddonServer: http.Server;
  let mockBaseUrl = '';

  beforeAll(async () => {
    mockAddonServer = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/sc/manifest.json') {
        res.end(
          JSON.stringify({
            protocolVersion: 2,
            id: 'soundcloud',
            name: 'SoundCloud',
            version: '1.0.0',
            description: 'Public SoundCloud tracks',
            capabilities: ['audio_source', 'metadata', 'related'],
            upgradeable: false,
            login: false,
            loginRequired: false,
          })
        );
        return;
      }
      if (req.url === '/lossless/manifest.json') {
        res.end(
          JSON.stringify({
            id: 'hires-catalog',
            name: 'Hi-Res Lossless',
            version: '1.2.0',
            resources: ['search', 'stream'],
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    await new Promise<void>((resolve) => {
      mockAddonServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockAddonServer.address() as { port: number };
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockAddonServer.close(() => resolve()));
  });

  it('allows admin to register auto_enable and catalog add-ons and lets users manage preferences', async () => {
    const ctx = await createTestServer({ ssrfOptions: { allowUnsafeForTests: true } });
    try {
      // First registered user becomes admin
      const adminReg = await registerUser(ctx, { username: 'admin' });
      expect(adminReg.statusCode).toBe(201);
      const adminToken = adminReg.body.accessToken as string;

      // Create invite & register regular user
      const invRes = await ctx.app.inject({
        method: 'POST',
        url: '/v1/auth/invites',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { maxUses: 1 },
      });
      const inviteCode = invRes.json().code as string;
      const userReg = await registerUser(ctx, { username: 'alice', inviteCode });
      expect(userReg.statusCode).toBe(201);
      const userToken = userReg.body.accessToken as string;

      // Regular user cannot call admin endpoints
      const forbiddenRes = await ctx.app.inject({
        method: 'POST',
        url: '/v1/addons/admin',
        headers: { authorization: `Bearer ${userToken}` },
        payload: { url: `${mockBaseUrl}/sc`, mode: 'auto_enable' },
      });
      expect(forbiddenRes.statusCode).toBe(403);

      // Admin adds SoundCloud as auto_enable
      const addSc = await ctx.app.inject({
        method: 'POST',
        url: '/v1/addons/admin',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { url: `${mockBaseUrl}/sc/manifest.json`, mode: 'auto_enable' },
      });
      expect(addSc.statusCode).toBe(201);
      const scAddon = addSc.json().addon;
      expect(scAddon.addonId).toBe('soundcloud');
      expect(scAddon.protocolVersion).toBe(2);
      expect(scAddon.upgradeable).toBe(false);
      expect(scAddon.mode).toBe('auto_enable');
      expect(scAddon.capabilities).toEqual(['audio_source', 'metadata', 'related']);

      // Admin adds Lossless as catalog (opt-in)
      const addLossless = await ctx.app.inject({
        method: 'POST',
        url: '/v1/addons/admin',
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { url: `${mockBaseUrl}/lossless`, mode: 'catalog' },
      });
      expect(addLossless.statusCode).toBe(201);
      const losslessAddon = addLossless.json().addon;
      expect(losslessAddon.mode).toBe('catalog');
      expect(losslessAddon.protocolVersion).toBe(1);

      // Regular user fetches /v1/addons -> SoundCloud auto-enabled, Lossless opt-in (false)
      const listBefore = await ctx.app.inject({
        method: 'GET',
        url: '/v1/addons',
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(listBefore.statusCode).toBe(200);
      const beforeAddons = listBefore.json().addons;
      expect(beforeAddons).toHaveLength(2);
      expect(beforeAddons[0].addonId).toBe('soundcloud');
      expect(beforeAddons[0].userEnabled).toBe(true);
      expect(beforeAddons[1].addonId).toBe('hires-catalog');
      expect(beforeAddons[1].userEnabled).toBe(false);

      // Regular user enables catalog add-on and disables auto_enable add-on
      const optIn = await ctx.app.inject({
        method: 'PUT',
        url: `/v1/addons/${losslessAddon.id}/preference`,
        headers: { authorization: `Bearer ${userToken}` },
        payload: { enabled: true },
      });
      expect(optIn.statusCode).toBe(200);
      expect(optIn.json().addon.userEnabled).toBe(true);

      const optOut = await ctx.app.inject({
        method: 'PUT',
        url: `/v1/addons/${scAddon.id}/preference`,
        headers: { authorization: `Bearer ${userToken}` },
        payload: { enabled: false },
      });
      expect(optOut.statusCode).toBe(200);
      expect(optOut.json().addon.userEnabled).toBe(false);

      // Admin disables lossless globally -> disappears from user /v1/addons
      const adminDisable = await ctx.app.inject({
        method: 'PATCH',
        url: `/v1/addons/admin/${losslessAddon.id}`,
        headers: { authorization: `Bearer ${adminToken}` },
        payload: { enabled: false },
      });
      expect(adminDisable.statusCode).toBe(200);
      expect(adminDisable.json().addon.enabled).toBe(false);

      const listAfter = await ctx.app.inject({
        method: 'GET',
        url: '/v1/addons',
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(listAfter.json().addons).toHaveLength(1);
      expect(listAfter.json().addons[0].addonId).toBe('soundcloud');
      expect(listAfter.json().addons[0].userEnabled).toBe(false);

      // Admin deletes SoundCloud add-on
      const delRes = await ctx.app.inject({
        method: 'DELETE',
        url: `/v1/addons/admin/${scAddon.id}`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(delRes.statusCode).toBe(204);
    } finally {
      await ctx.close();
    }
  });
});
