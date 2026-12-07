import 'dotenv/config';
import { loadConfig } from './config/env.js';
import { buildApp } from './app.js';

async function main() {
  const config = loadConfig();
  const ctx = await buildApp({ config });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    ctx.app.log.info({ signal }, 'Graceful shutdown started');
    try {
      await ctx.close();
      process.exit(0);
    } catch (err) {
      ctx.app.log.error({ err }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await ctx.app.listen({ host: config.host, port: config.port });
  ctx.app.log.info(
    {
      host: config.host,
      port: config.port,
      registrationMode: config.registrationMode,
      databasePath: config.databasePath,
    },
    'NepTune cloud-server listening'
  );
}

main().catch((err) => {
  console.error('Failed to start NepTune cloud-server:', err);
  process.exit(1);
});
