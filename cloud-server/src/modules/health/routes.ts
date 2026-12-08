import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: { sqlite: Database.Database; startedAt: number; remoteLoginEnabled?: boolean }
): void {
  app.get('/health', async (_request, reply) => {
    try {
      deps.sqlite.prepare('SELECT 1').get();
      return reply.code(200).send({
        status: 'ok',
        service: 'neptune-cloud-server',
        uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
        timestamp: Date.now(),
        capabilities: {
          remoteLogin: Boolean(deps.remoteLoginEnabled),
        },
      });
    } catch {
      return reply.code(503).send({
        status: 'error',
        service: 'neptune-cloud-server',
      });
    }
  });
}
