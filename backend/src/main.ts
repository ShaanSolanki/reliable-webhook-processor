import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './config';
import { migrate } from './db/migrate';
import { createPool } from './db/pool';

export async function createApi() {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  app.enableCors();
  app.useGlobalPipes(new ValidationPipe({ whitelist: false, forbidUnknownValues: false }));
  app.enableShutdownHooks();
  return app;
}

async function bootstrap() {
  const pool = createPool(config.databaseUrl, 1);
  await migrate(pool);
  await pool.end();

  const app = await createApi();
  await app.listen(config.port, '0.0.0.0');
  console.log(`[api] listening on :${config.port}`);
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('[api] failed to start:', err);
    process.exit(1);
  });
}
