import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { config } from './config';
import { migrate } from './db/migrate';
import { createPool } from './db/pool';
import { WorkerModule } from './worker/worker.module';

/** Worker process: no HTTP server, just a Nest application context running the Processor. */
async function bootstrap() {
  const pool = createPool(config.databaseUrl, 1);
  await migrate(pool);
  await pool.end();

  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn', 'log'] });
  app.enableShutdownHooks();
  console.log(`[worker ${config.workerId}] up (lease ${config.leaseMs}ms, max attempts ${config.maxAttempts})`);
}

bootstrap().catch((err) => {
  console.error('[worker] failed to start:', err);
  process.exit(1);
});
