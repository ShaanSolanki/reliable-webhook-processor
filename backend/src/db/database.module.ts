import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { config } from '../config';
import { EventsRepository } from './events.repository';
import { createPool } from './pool';

export const PG_POOL = Symbol('PG_POOL');

@Global()
@Module({
  providers: [
    { provide: PG_POOL, useFactory: () => createPool(config.databaseUrl, 10) },
    {
      provide: EventsRepository,
      inject: [PG_POOL],
      useFactory: (pool: Pool) =>
        new EventsRepository(pool, { maxAttempts: config.maxAttempts, leaseMs: config.leaseMs }),
    },
  ],
  exports: [PG_POOL, EventsRepository],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
