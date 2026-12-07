import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../app.js';
import { createTestServer, registerUser } from './helpers.js';

describe('Auth, Invite-Only Registration, Sessions & TV Device Code', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('health endpoint returns ok', async () => {
    ctx = await createTestServer();
    const res = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
  });

  it('promotes first registered user to admin and enforces invite codes afterwards', async () => {
    ctx = await createTestServer();

    const statusBefore = await ctx.app.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(statusBefore.json()).toMatchObject({
      registrationMode: 'invite_only',
      hasUsers: false,
      requiresInvite: false,
    });

    // First user registers freely and becomes admin
    const adminRes = await registerUser(ctx, { username: 'jimmy', deviceName: 'Jimmy Pixel' });
    expect(adminRes.statusCode).toBe(201);
    expect(adminRes.body.user.role).toBe('admin');
    expect(adminRes.body.accessToken).toBeTruthy();
    expect(adminRes.body.refreshToken).toBeTruthy();

    const statusAfter = await ctx.app.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(statusAfter.json()).toMatchObject({
      hasUsers: true,
      requiresInvite: true,
    });

    // Second user without invite code is rejected
    const blocked = await registerUser(ctx, { username: 'family1' });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.body.error.code).toBe('INVITE_REQUIRED');

    // Admin generates a single-use invite code
    const inviteRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/invites',
      headers: { authorization: `Bearer ${adminRes.body.accessToken}` },
      payload: { maxUses: 1, note: 'Family member' },
    });
    expect(inviteRes.statusCode).toBe(201);
    const inviteCode = inviteRes.json().code as string;
    expect(inviteCode).toMatch(/^NEPTUNE-/);

    // Second user succeeds with invite code and gets 'user' role
    const memberRes = await registerUser(ctx, {
      username: 'family1',
      inviteCode,
    });
    expect(memberRes.statusCode).toBe(201);
    expect(memberRes.body.user.role).toBe('user');

    // Reusing exhausted invite code fails
    const thirdRes = await registerUser(ctx, {
      username: 'family2',
      inviteCode,
    });
    expect(thirdRes.statusCode).toBe(403);
    expect(thirdRes.body.error.code).toBe('INVITE_EXHAUSTED');

    // Non-admin cannot create invites
    const forbiddenInvite = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/invites',
      headers: { authorization: `Bearer ${memberRes.body.accessToken}` },
      payload: { maxUses: 5 },
    });
    expect(forbiddenInvite.statusCode).toBe(403);
    expect(forbiddenInvite.json().error.code).toBe('ADMIN_REQUIRED');
  });

  it('rotates refresh tokens and revokes the session family on token reuse', async () => {
    ctx = await createTestServer();
    const reg = await registerUser(ctx, { username: 'jimmy' });
    const firstRefresh = reg.body.refreshToken as string;

    // Rotate once
    const rot1 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: firstRefresh },
    });
    expect(rot1.statusCode).toBe(200);
    const secondRefresh = rot1.json().refreshToken as string;
    expect(secondRefresh).not.toBe(firstRefresh);

    // Replay old rotated token -> reuse detection revokes entire family
    const replay = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: firstRefresh },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('TOKEN_REUSE_DETECTED');

    // Even the newer refresh token in that compromised family is now revoked
    const afterCompromise = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: secondRefresh },
    });
    expect(afterCompromise.statusCode).toBe(401);
  });

  it('supports passwordless TV device code login with wrapped vault key transfer', async () => {
    ctx = await createTestServer();
    const admin = await registerUser(ctx, { username: 'jimmy' });

    // TV requests a 6-digit login code
    const startRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/device-code',
      payload: {
        deviceId: 'living-room-tv',
        deviceName: 'Sony Android TV',
        platform: 'android-tv',
        ephemeralPublicKey: 'mock-p256-pub-jwk',
      },
    });
    expect(startRes.statusCode).toBe(201);
    const { code, pollToken } = startRes.json();
    expect(code).toMatch(/^\d{6}$/);

    // TV polls before approval -> pending
    const poll1 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/device-code/poll',
      payload: { code, pollToken },
    });
    expect(poll1.statusCode).toBe(200);
    expect(poll1.json().status).toBe('pending');

    // Phone inspects code info and approves with wrapped zero-knowledge VaultKey
    const infoRes = await ctx.app.inject({
      method: 'GET',
      url: `/v1/auth/device-code/${code}`,
      headers: { authorization: `Bearer ${admin.body.accessToken}` },
    });
    expect(infoRes.statusCode).toBe(200);
    expect(infoRes.json().ephemeralPublicKey).toBe('mock-p256-pub-jwk');

    const approveRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/device-code/approve',
      headers: { authorization: `Bearer ${admin.body.accessToken}` },
      payload: {
        code,
        wrappedVaultKey: 'ecdh-aes-gcm-wrapped-vault-key-blob',
      },
    });
    expect(approveRes.statusCode).toBe(200);

    // TV polls again -> receives full tokens + wrappedVaultKey
    const poll2 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/device-code/poll',
      payload: { code, pollToken },
    });
    expect(poll2.statusCode).toBe(200);
    const poll2Body = poll2.json();
    expect(poll2Body.status).toBe('approved');
    expect(poll2Body.accessToken).toBeTruthy();
    expect(poll2Body.deviceId).toBe('living-room-tv');
    expect(poll2Body.wrappedVaultKey).toBe('ecdh-aes-gcm-wrapped-vault-key-blob');

    // Polling a consumed code fails
    const poll3 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/device-code/poll',
      payload: { code, pollToken },
    });
    expect(poll3.statusCode).toBe(401);
  });
});
