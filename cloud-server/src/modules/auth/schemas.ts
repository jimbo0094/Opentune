import { z } from 'zod';

export const platformSchema = z
  .enum(['android', 'android-tv', 'ios', 'web', 'desktop', 'unknown'])
  .default('unknown');

export const kdfConfigSchema = z.object({
  algorithm: z.enum(['PBKDF2-SHA256', 'argon2id']).default('PBKDF2-SHA256'),
  salt: z.string().min(16).max(128).optional(),
  params: z.record(z.union([z.number(), z.string()])).default({ iterations: 600000 }),
});

export const registerBodySchema = z.object({
  username: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9._@+-]+$/, 'Username may only contain letters, digits, and . _ @ + -'),
  displayName: z.string().trim().min(1).max(80).optional(),
  password: z.string().min(8).max(256),
  inviteCode: z.string().trim().min(4).max(64).optional(),
  deviceId: z.string().trim().min(4).max(128).optional(),
  deviceName: z.string().trim().min(1).max(80).default('NepTune Client'),
  platform: platformSchema,
  kdf: kdfConfigSchema.optional(),
});

export const loginBodySchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
  deviceId: z.string().trim().min(4).max(128).optional(),
  deviceName: z.string().trim().min(1).max(80).default('NepTune Client'),
  platform: platformSchema,
});

export const refreshBodySchema = z.object({
  refreshToken: z.string().min(16).max(256),
});

export const logoutBodySchema = z.object({
  refreshToken: z.string().min(16).max(256).optional(),
  allDevices: z.boolean().optional(),
});

export const createInviteBodySchema = z.object({
  maxUses: z.coerce.number().int().min(1).max(100).default(1),
  expiresInHours: z.coerce.number().int().min(1).max(24 * 365).optional(),
  note: z.string().trim().max(200).optional(),
});

export const deviceCodeStartBodySchema = z.object({
  deviceId: z.string().trim().min(4).max(128).optional(),
  deviceName: z.string().trim().min(1).max(80).default('Android TV'),
  platform: platformSchema.default('android-tv'),
  ephemeralPublicKey: z.string().max(2048).optional(),
});

export const deviceCodePollBodySchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits'),
  pollToken: z.string().min(16).max(256),
});

export const deviceCodeApproveBodySchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits'),
  wrappedVaultKey: z.string().max(4096).optional(),
});

export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(256),
  kdf: kdfConfigSchema.optional(),
});
