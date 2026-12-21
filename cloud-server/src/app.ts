import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import { ZodError } from 'zod';
import type { AppConfig } from './config/env.js';
import { openDatabase, type DatabaseHandle } from './db/client.js';
import { AppError } from './lib/errors.js';
import { createSsrfSafeDispatcher, type SsrfOptions } from './lib/ssrf.js';
import { registerAddonRoutes } from './modules/addons/routes.js';
import { AddonsService } from './modules/addons/service.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { AuthService } from './modules/auth/service.js';
import { ConnectHub } from './modules/connect/hub.js';
import { GuestPinStore } from './modules/connect/pinStore.js';
import { registerConnectRoutes } from './modules/connect/routes.js';
import { RegisteredTvStore, type TvStoreOptions } from './modules/connect/tvStore.js';
import { registerHealthRoutes } from './modules/health/routes.js';
import { registerProxyRoutes } from './modules/proxy/routes.js';
import { registerRemoteLoginRoutes } from './modules/remote-login/routes.js';
import { registerSyncRoutes } from './modules/sync/routes.js';
import { SyncService } from './modules/sync/service.js';
import { registerVaultRoutes } from './modules/vault/routes.js';
import { VaultService } from './modules/vault/service.js';

export interface BuildAppOptions {
  config: AppConfig;
  /** Test-only SSRF override (only honored when config.nodeEnv === 'test') */
  ssrfOptions?: SsrfOptions;
  /** Test-only TV probe/wake overrides (only honored when config.nodeEnv === 'test') */
  tvStoreOptions?: TvStoreOptions;
}

export interface AppContext {
  app: FastifyInstance;
  dbHandle: DatabaseHandle;
  connectHub: ConnectHub;
  tvStore: RegisteredTvStore;
  close: () => Promise<void>;
}

export async function buildApp(options: BuildAppOptions): Promise<AppContext> {
  const { config } = options;
  const startedAt = Date.now();

  // Never permit unsafe SSRF overrides outside test mode
  const effectiveSsrfOptions: SsrfOptions =
    config.nodeEnv === 'test' && options.ssrfOptions ? options.ssrfOptions : {};
  const effectiveTvStoreOptions: TvStoreOptions =
    config.nodeEnv === 'test' && options.tvStoreOptions ? options.tvStoreOptions : {};

  const dbHandle = openDatabase(config.databasePath);
  const dispatcher = createSsrfSafeDispatcher(config.proxyTimeoutMs, effectiveSsrfOptions);

  // Wire ConnectHub + GuestPinStore + RegisteredTvStore
  let pinStoreRef: GuestPinStore | null = null;
  const tvStore = new RegisteredTvStore(dbHandle.db, effectiveTvStoreOptions);
  const connectHub = new ConnectHub(
    (gsid) => (pinStoreRef ? pinStoreRef.isGuestSessionActive(gsid) : false),
    tvStore
  );
  tvStore.setPresenceChangedHandler((userId) => connectHub.broadcastPresence(userId));
  const pinStore = new GuestPinStore(dbHandle.db, dbHandle.sqlite, config, connectHub);
  pinStoreRef = pinStore;

  const authService = new AuthService(dbHandle.db, dbHandle.sqlite, config);
  const vaultService = new VaultService(dbHandle.db, dbHandle.sqlite, connectHub);
  const syncService = new SyncService(dbHandle.db, dbHandle.sqlite, connectHub);
  const addonsService = new AddonsService(dbHandle.db, dispatcher, effectiveSsrfOptions);

  const app = Fastify({
    trustProxy: config.trustProxy,
    bodyLimit: 16 * 1024 * 1024, // 16 MB for large sync batches / proxy fetch bodies
    logger:
      config.nodeEnv === 'test'
        ? false
        : {
            level: config.logLevel,
            redact: [
              'req.headers.authorization',
              'req.headers.cookie',
              'req.body.password',
              'req.body.keyPem',
              'req.body.headers.cookie',
              'req.body.headers.authorization',
            ],
          },
  });

  await app.register(helmet, {
    // Allow cross-origin audio/media streaming to web player origins (e.g. music.example.com)
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false,
  });

  const allowedOrigins = new Set(config.corsOrigins);
  await app.register(cors, {
    origin: (origin, cb) => {
      // Allow native mobile/TV/desktop clients without an Origin header
      if (!origin) {
        cb(null, true);
        return;
      }
      const clean = origin.replace(/\/+$/, '');
      if (allowedOrigins.has('*') || allowedOrigins.has(clean)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'Range',
      'If-Range',
      'If-None-Match',
      'If-Modified-Since',
    ],
    exposedHeaders: [
      'Content-Range',
      'Content-Length',
      'Accept-Ranges',
      'Content-Type',
      'ETag',
    ],
    credentials: true,
    maxAge: 86400,
  });

  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: '1 minute',
  });

  await app.register(websocket, {
    options: {
      maxPayload: 1024 * 1024, // 1 MB max frame (Connect queues + remote-login screencast)
    },
  });

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    }

    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.flatten(),
        },
      });
    }

    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.code(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code ?? 'REQUEST_ERROR',
          message: fastifyErr.message ?? 'Invalid request',
        },
      });
    }

    app.log.error({ err }, 'Unhandled server error');
    return reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
  });

  // Register all modular route plugins
  registerHealthRoutes(app, {
    sqlite: dbHandle.sqlite,
    startedAt,
    remoteLoginEnabled: config.remoteLoginEnabled,
  });
  registerAuthRoutes(app, { authService, config });
  registerVaultRoutes(app, { vaultService, config });
  registerSyncRoutes(app, { syncService, config });
  registerAddonRoutes(app, { addonsService, config });
  registerProxyRoutes(app, {
    config,
    dispatcher,
    ssrfOptions: effectiveSsrfOptions,
  });
  registerConnectRoutes(app, { config, hub: connectHub, pinStore, tvStore });
  const closeRemoteLogin = registerRemoteLoginRoutes(app, { config });

  const close = async () => {
    closeRemoteLogin();
    tvStore.close();
    connectHub.close();
    await app.close();
    await dispatcher.close();
    dbHandle.close();
  };

  return { app, dbHandle, connectHub, tvStore, close };
}
