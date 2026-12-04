import { Pool } from 'pg';
import { EventsRepository, RepoOptions } from '../src/db/events.repository';
import { migrate } from '../src/db/migrate';
import { createPool } from '../src/db/pool';
import { Processor, ProcessorOptions } from '../src/worker/processor';

export const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/webhooks_test';

/** Fresh schema for each test file, so tests never see each other's rows. */
export async function freshDb(): Promise<Pool> {
  const admin = createPool(TEST_DB_URL.replace(/\/[^/]+$/, '/postgres'), 1);
  const dbName = TEST_DB_URL.split('/').pop()!;
  const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (!exists.rowCount) await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  const pool = createPool(TEST_DB_URL, 20);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  return pool;
}

export function makeRepo(pool: Pool, opts: Partial<RepoOptions> = {}) {
  return new EventsRepository(pool, { maxAttempts: 3, leaseMs: 2000, ...opts });
}

export function makeProcessor(repo: EventsRepository, workerId: string, opts: Partial<ProcessorOptions> = {}) {
  return new Processor(
    repo,
    {
      workerId,
      concurrency: 4,
      pollIntervalMs: 20,
      heartbeatMs: 500,
      backoffBaseMs: 10,
      backoffMaxMs: 50,
      ...opts,
    },
    () => undefined, // keep test output quiet
  );
}

export function event(eventId: string, simulate?: string, orderId = `ORD-${eventId}`) {
  return { eventId, type: 'order.created', data: { orderId, customerId: 'CUS-42', ...(simulate ? { simulate } : {}) } };
}

/** Polls until every event is succeeded or failed, or throws after timeoutMs. */
export async function waitForTerminal(pool: Pool, timeoutMs = 20000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await pool.query(`SELECT count(*)::int AS n FROM webhook_events WHERE status IN ('pending', 'processing')`);
    if (r.rows[0].n === 0) return;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('events did not reach a terminal state in time');
}
