import { loadConfig } from '../config/env.js';
import { buildApp, type AppContext } from '../app.js';
import type { SsrfOptions } from '../lib/ssrf.js';
import type { TvStoreOptions } from '../modules/connect/tvStore.js';

export async function createTestServer(opts?: {
  envOverrides?: Record<string, string>;
  ssrfOptions?: SsrfOptions;
  tvStoreOptions?: TvStoreOptions;
}): Promise<AppContext> {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    REGISTRATION_MODE: 'invite_only',
    PUBLIC_BASE_URL: 'https://nepapi.example.com',
    WEB_APP_URL: 'https://music.example.com',
    CORS_ORIGINS: 'https://music.example.com,http://localhost:5173',
    RATE_LIMIT_MAX: '1000',
    ...(opts?.envOverrides ?? {}),
  });

  return buildApp({
    config,
    ssrfOptions: opts?.ssrfOptions,
    tvStoreOptions: opts?.tvStoreOptions,
  });
}

export async function registerUser(
  ctx: AppContext,
  data: {
    username: string;
    password?: string;
    inviteCode?: string;
    deviceId?: string;
    deviceName?: string;
    platform?: 'android' | 'android-tv' | 'ios' | 'web' | 'desktop';
  }
) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/v1/auth/register',
    payload: {
      username: data.username,
      password: data.password ?? 'SuperSecretPass123!',
      inviteCode: data.inviteCode,
      deviceId: data.deviceId ?? `dev-${data.username}`,
      deviceName: data.deviceName ?? `${data.username} Phone`,
      platform: data.platform ?? 'android',
    },
  });
  return { statusCode: res.statusCode, body: res.json() };
}
