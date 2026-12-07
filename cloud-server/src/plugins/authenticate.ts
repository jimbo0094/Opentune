import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { verifyAccessToken, type AccessTokenPayload } from '../lib/crypto.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import type { AppConfig } from '../config/env.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AccessTokenPayload;
  }
}

export function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

async function authenticateRequest(request: FastifyRequest, config: AppConfig): Promise<void> {
  const token = extractBearerToken(request);
  if (!token) {
    throw unauthorized('Missing Bearer authorization header', 'MISSING_TOKEN');
  }
  request.auth = await verifyAccessToken(token, config.jwtSecretKey);
}

export function createRequireAuth(config: AppConfig): preHandlerHookHandler {
  return async function requireAuth(request) {
    await authenticateRequest(request, config);
  };
}

export function createRequireAdmin(config: AppConfig): preHandlerHookHandler {
  return async function requireAdmin(request) {
    await authenticateRequest(request, config);
    if (request.auth?.role !== 'admin') {
      throw forbidden('Administrator privileges required', 'ADMIN_REQUIRED');
    }
  };
}
