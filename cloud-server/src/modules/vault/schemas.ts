import { z } from 'zod';

/**
 * Standard vault slots (clients may also use custom lowercase alphanumeric slots):
 * - ytm_accounts: encrypted YouTube Music cookies, SAPISID, pageId, dataSyncId
 * - spotify: encrypted sp_dc cookie & device_id
 * - addons: encrypted Tidal / Lossless / Subsonic / custom addon URLs & keys
 * - integrations: Discord, Last.fm, ListenBrainz tokens
 * - connect_keys: optional end-to-end encryption keys
 */
export const vaultSlotParamSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Vault slot must match /^[a-z0-9][a-z0-9_-]*$/');

export const putVaultItemBodySchema = z.object({
  ciphertext: z.string().min(1).max(512_000),
  iv: z.string().min(12).max(64),
  tag: z.string().min(16).max(64),
  aad: z.string().max(256).optional(),
  expectedVersion: z.number().int().min(0).optional(),
});

export const rotateVaultBodySchema = z.object({
  kdf: z.object({
    algorithm: z.enum(['PBKDF2-SHA256', 'argon2id']),
    salt: z.string().min(16).max(128),
    params: z.record(z.union([z.number(), z.string()])),
  }),
  items: z
    .array(
      z.object({
        slot: vaultSlotParamSchema,
        ciphertext: z.string().min(1).max(512_000),
        iv: z.string().min(12).max(64),
        tag: z.string().min(16).max(64),
        aad: z.string().max(256).optional(),
      })
    )
    .max(50),
});
