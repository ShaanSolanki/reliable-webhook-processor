import { hostname } from 'os';

const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return Math.floor(n);
};

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/webhooks',
  port: int('PORT', 3001),

  // Retry budget: attempts allowed per budget (initial run + manual retries each get a fresh one).
  maxAttempts: int('MAX_ATTEMPTS', 5),
  backoffBaseMs: int('BACKOFF_BASE_MS', 1000),
  backoffMaxMs: int('BACKOFF_MAX_MS', 30000),

  // A claimed event is leased to one worker. The worker renews the lease while it runs,
  // so a crashed worker's lease expires after at most LEASE_MS and another worker reclaims it.
  leaseMs: int('LEASE_MS', 15000),
  heartbeatMs: int('HEARTBEAT_MS', 5000),

  workerId: process.env.WORKER_ID || hostname(),
  workerConcurrency: int('WORKER_CONCURRENCY', 4),
  pollIntervalMs: int('POLL_INTERVAL_MS', 500),
};

export type Config = typeof config;
