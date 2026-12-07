import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../app.js';
import { createTestServer, registerUser } from './helpers.js';

function encryptVaultPayload(key: Buffer, plaintextObj: unknown, aad: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(plaintextObj), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    aad,
  };
}

function decryptVaultPayload<T>(
  key: Buffer,
  blob: { ciphertext: string; iv: string; tag: string; aad: string | null }
): T {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(blob.iv, 'base64')
  );
  if (blob.aad) {
    decipher.setAAD(Buffer.from(blob.aad, 'utf8'));
  }
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(blob.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}

describe('Zero-Knowledge Vault (AES-256-GCM)', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('stores and retrieves client-encrypted YTM cookies, Spotify sp_dc, and addons without exposing plaintext', async () => {
    ctx = await createTestServer();
    const user = await registerUser(ctx, { username: 'jimmy' });
    const token = user.body.accessToken as string;

    // Client derives 256-bit VaultKey locally from master password + server kdf.salt
    const kdfRes = await ctx.app.inject({
      method: 'GET',
      url: '/v1/vault/kdf',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(kdfRes.statusCode).toBe(200);
    const { salt } = kdfRes.json().kdf;
    const vaultKey = crypto.pbkdf2Sync('MyMasterPassword!', salt, 10000, 32, 'sha256');

    const ytmPayload = {
      accounts: [
        {
          id: 'acc-1',
          cookie: 'SAPISID=secret123; __Secure-3PAPISID=secret456',
          dataSyncId: '104928374',
          email: 'jimmy@example.com',
        },
      ],
    };
    const spotifyPayload = { sp_dc: 'AQB-spotify-secret-cookie', deviceId: 'abcdef123456' };
    const addonsPayload = {
      items: [{ key: 'tidal', base: 'https://tidal-addon.example.com/key/xyz/', enabled: true }],
    };

    const ytmBlob = encryptVaultPayload(vaultKey, ytmPayload, 'neptune-vault:v1:ytm_accounts');
    const spotBlob = encryptVaultPayload(vaultKey, spotifyPayload, 'neptune-vault:v1:spotify');
    const addonBlob = encryptVaultPayload(vaultKey, addonsPayload, 'neptune-vault:v1:addons');

    const putYtm = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/vault/ytm_accounts',
      headers: { authorization: `Bearer ${token}` },
      payload: { ...ytmBlob, expectedVersion: 0 },
    });
    expect(putYtm.statusCode).toBe(200);
    expect(putYtm.json().item.version).toBe(1);

    await ctx.app.inject({
      method: 'PUT',
      url: '/v1/vault/spotify',
      headers: { authorization: `Bearer ${token}` },
      payload: spotBlob,
    });
    await ctx.app.inject({
      method: 'PUT',
      url: '/v1/vault/addons',
      headers: { authorization: `Bearer ${token}` },
      payload: addonBlob,
    });

    // Verify SQLite never contains plaintext cookies or URLs
    const rawRows = ctx.dbHandle.sqlite
      .prepare('SELECT ciphertext FROM vault_items')
      .all() as Array<{ ciphertext: string }>;
    const combinedRaw = rawRows.map((r) => r.ciphertext).join(' ');
    expect(combinedRaw).not.toContain('SAPISID');
    expect(combinedRaw).not.toContain('AQB-spotify');
    expect(combinedRaw).not.toContain('tidal-addon');

    // Another device fetches full vault and decrypts all slots cleanly
    const getAll = await ctx.app.inject({
      method: 'GET',
      url: '/v1/vault',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(getAll.statusCode).toBe(200);
    const items = getAll.json().items as Array<{
      slot: string;
      ciphertext: string;
      iv: string;
      tag: string;
      aad: string | null;
      version: number;
    }>;
    expect(items).toHaveLength(3);

    const fetchedYtm = items.find((i) => i.slot === 'ytm_accounts')!;
    expect(decryptVaultPayload(vaultKey, fetchedYtm)).toEqual(ytmPayload);

    const fetchedSpotify = items.find((i) => i.slot === 'spotify')!;
    expect(decryptVaultPayload(vaultKey, fetchedSpotify)).toEqual(spotifyPayload);

    const fetchedAddons = items.find((i) => i.slot === 'addons')!;
    expect(decryptVaultPayload(vaultKey, fetchedAddons)).toEqual(addonsPayload);
  });

  it('enforces optimistic version locking and supports atomic key rotation', async () => {
    ctx = await createTestServer();
    const user = await registerUser(ctx, { username: 'jimmy' });
    const token = user.body.accessToken as string;
    const key1 = crypto.randomBytes(32);
    const key2 = crypto.randomBytes(32);

    const v1 = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/vault/spotify',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        ...encryptVaultPayload(key1, { sp_dc: 'cookie-v1' }, 'spotify'),
        expectedVersion: 0,
      },
    });
    expect(v1.statusCode).toBe(200);
    expect(v1.json().item.version).toBe(1);

    // Stale expectedVersion returns 409 Conflict with current server version
    const stale = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/vault/spotify',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        ...encryptVaultPayload(key1, { sp_dc: 'cookie-stale' }, 'spotify'),
        expectedVersion: 0,
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VAULT_VERSION_CONFLICT');
    expect(stale.json().error.details.currentVersion).toBe(1);

    // Atomic vault rotation updates KDF + re-encrypted slots
    const rotateRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/vault/rotate',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        kdf: {
          algorithm: 'argon2id',
          salt: 'new-random-salt-value-1234567890',
          params: { memoryKiB: 65536, iterations: 3, parallelism: 1 },
        },
        items: [
          {
            slot: 'spotify',
            ...encryptVaultPayload(key2, { sp_dc: 'cookie-v2' }, 'spotify'),
          },
        ],
      },
    });
    expect(rotateRes.statusCode).toBe(200);
    expect(rotateRes.json().kdf.algorithm).toBe('argon2id');
    expect(rotateRes.json().items[0].version).toBe(2);
    expect(decryptVaultPayload(key2, rotateRes.json().items[0])).toEqual({
      sp_dc: 'cookie-v2',
    });
  });
});
