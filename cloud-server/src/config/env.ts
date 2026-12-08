import crypto from 'node:crypto';
import { z } from 'zod';
import { deriveSubkey } from '../lib/crypto.js';

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    return ['1', 'true', 'yes', 'on'].includes(val.trim().toLowerCase());
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TRUST_PROXY: booleanFromEnv.default(true),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  PUBLIC_BASE_URL: z.string().url().default('https://nepapi.example.com'),
  WEB_APP_URL: z.string().url().default('https://music.example.com'),
  CORS_ORIGINS: z
    .string()
    .default('https://music.example.com,http://localhost:5173'),

  DATABASE_PATH: z.string().min(1).default('./data/neptune.db'),

  JWT_SECRET: z.string().optional(),
  STREAM_TICKET_SECRET: z.string().optional(),

  REGISTRATION_MODE: z
    .enum(['invite_only', 'open', 'closed'])
    .default('invite_only'),

  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(900),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(31536000)
    .default(2592000),
  STREAM_TICKET_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(30)
    .max(86400)
    .default(3600),
  DEVICE_CODE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(1800)
    .default(600),
  GUEST_PIN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(3600)
    .default(600),
  GUEST_SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(86400)
    .default(14400),

  PROXY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  PROXY_FETCH_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(52428800)
    .default(15728640),

  RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(10000).default(300),

  // Optional on-demand remote login sidecar (opt-in; leave empty to disable)
  REMOTE_LOGIN_URL: z.string().optional(),
  REMOTE_LOGIN_SECRET: z.string().optional(),
});

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  trustProxy: boolean;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  publicBaseUrl: string;
  webAppUrl: string;
  corsOrigins: string[];
  databasePath: string;
  jwtSecretKey: Uint8Array;
  streamTicketKey: Uint8Array;
  registrationMode: 'invite_only' | 'open' | 'closed';
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  streamTicketTtlSeconds: number;
  deviceCodeTtlSeconds: number;
  guestPinTtlSeconds: number;
  guestSessionTtlSeconds: number;
  proxyTimeoutMs: number;
  proxyFetchMaxBytes: number;
  rateLimitMax: number;
  remoteLoginEnabled: boolean;
  remoteLoginUrl: string | null;
  remoteLoginSecret: string | null;
}

export function loadConfig(rawEnv: Record<string, string | undefined> = process.env): AppConfig {
  const parsed = envSchema.parse(rawEnv);

  let jwtSecret = parsed.JWT_SECRET?.trim() ?? '';
  if (parsed.NODE_ENV === 'production') {
    if (
      jwtSecret.length < 32 ||
      jwtSecret.startsWith('CHANGE_ME')
    ) {
      throw new Error(
        'JWT_SECRET must be set to at least 32 random characters in production.'
      );
    }
  } else if (jwtSecret.length < 32) {
    jwtSecret =
      parsed.NODE_ENV === 'test'
        ? 'test-only-neptune-cloud-jwt-secret-key-0123456789abcdef'
        : crypto.randomBytes(48).toString('hex');
  }

  const jwtSecretKey = deriveSubkey(jwtSecret, 'neptune-cloud/jwt/v1');
  const streamTicketKey =
    parsed.STREAM_TICKET_SECRET && parsed.STREAM_TICKET_SECRET.trim().length >= 32
      ? deriveSubkey(parsed.STREAM_TICKET_SECRET.trim(), 'neptune-cloud/stream-ticket/v1')
      : deriveSubkey(jwtSecret, 'neptune-cloud/stream-ticket/v1');

  const corsOrigins = parsed.CORS_ORIGINS.split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const rawRemoteLoginUrl = parsed.REMOTE_LOGIN_URL?.trim().replace(/\/+$/, '') || '';
  const rawRemoteLoginSecret = parsed.REMOTE_LOGIN_SECRET?.trim() || '';
  let remoteLoginUrl: string | null = null;
  let remoteLoginSecret: string | null = null;
  let remoteLoginEnabled = false;

  if (rawRemoteLoginUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawRemoteLoginUrl);
    } catch {
      throw new Error('REMOTE_LOGIN_URL must be a valid http(s) URL when set.');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('REMOTE_LOGIN_URL must use http:// or https://.');
    }
    if (rawRemoteLoginSecret.length >= 16 && !rawRemoteLoginSecret.startsWith('CHANGE_ME')) {
      remoteLoginUrl = rawRemoteLoginUrl;
      remoteLoginSecret = rawRemoteLoginSecret;
      remoteLoginEnabled = true;
    } else if (parsed.NODE_ENV === 'production') {
      throw new Error(
        'REMOTE_LOGIN_SECRET must be set to at least 16 random characters when REMOTE_LOGIN_URL is configured.'
      );
    }
  }

  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    trustProxy: parsed.TRUST_PROXY,
    logLevel: parsed.LOG_LEVEL,
    publicBaseUrl: parsed.PUBLIC_BASE_URL.replace(/\/+$/, ''),
    webAppUrl: parsed.WEB_APP_URL.replace(/\/+$/, ''),
    corsOrigins,
    databasePath: parsed.DATABASE_PATH,
    jwtSecretKey,
    streamTicketKey,
    registrationMode: parsed.REGISTRATION_MODE,
    accessTokenTtlSeconds: parsed.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: parsed.REFRESH_TOKEN_TTL_SECONDS,
    streamTicketTtlSeconds: parsed.STREAM_TICKET_TTL_SECONDS,
    deviceCodeTtlSeconds: parsed.DEVICE_CODE_TTL_SECONDS,
    guestPinTtlSeconds: parsed.GUEST_PIN_TTL_SECONDS,
    guestSessionTtlSeconds: parsed.GUEST_SESSION_TTL_SECONDS,
    proxyTimeoutMs: parsed.PROXY_TIMEOUT_MS,
    proxyFetchMaxBytes: parsed.PROXY_FETCH_MAX_BYTES,
    rateLimitMax: parsed.RATE_LIMIT_MAX,
    remoteLoginEnabled,
    remoteLoginUrl,
    remoteLoginSecret,
  };
}
