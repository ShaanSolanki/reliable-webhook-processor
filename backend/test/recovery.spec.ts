import { Pool } from 'pg';
import { EventsRepository, LeaseLostError } from '../src/db/events.repository';
import { event, freshDb, makeProcessor, makeRepo, waitForTerminal } from './helpers';

/** Simulates a worker dying: its lease is simply never renewed, so we expire it. */
async function expireLease(pool: Pool, eventId: string) {
  await pool.query(`UPDATE webhook_events SET locked_until = now() - interval '1 second' WHERE event_id = $1`, [eventId]);
}

describe('crash recovery and retries', () => {
  let pool: Pool;
  let repo: EventsRepository;

  beforeAll(async () => {
    pool = await freshDb();
    repo = makeRepo(pool, { maxAttempts: 3 });
  });

  afterAll(async () => {
    await pool.end();
  });

  const ingest = (id: string, sim?: string) => repo.ingest(id, 'order.created', event(id, sim));

  it('another worker reclaims an event whose worker crashed mid-processing', async () => {
    await ingest('evt_crash');
    const crashed = await repo.claimNext('worker-dead');
    expect(crashed!.event.event_id).toBe('evt_crash');

    // While the lease is live, nobody else can take it.
    expect(await repo.claimNext('worker-b')).toBeNull();

    await expireLease(pool, 'evt_crash');
    const w = makeProcessor(repo, 'worker-b');
    w.start();
    await waitForTerminal(pool);
    await w.stop();

    const ev = await repo.findOne('evt_crash');
    expect(ev!.status).toBe('succeeded');
    const attempts = await repo.attempts('evt_crash');
    expect(attempts.map((a) => [a.attempt_no, a.worker_id, a.result])).toEqual([
      [1, 'worker-dead', 'abandoned'],
      [2, 'worker-b', 'succeeded'],
    ]);
  });

  it('a recovered event never gets a second processed_orders row, even if the first worker wrote one', async () => {
    await ingest('evt_crash_after_write');
    const first = await repo.claimNext('worker-dead');
    // Pretend worker-dead finished the business action and then died before marking the event done.
    await pool.query(`INSERT INTO processed_orders (order_id, event_id) VALUES ('ORD-evt_crash_after_write', $1)`, [
      first!.event.event_id,
    ]);
    await expireLease(pool, 'evt_crash_after_write');

    const second = await repo.claimNext('worker-b');
    expect(second!.attemptNo).toBe(2);
    await repo.complete('evt_crash_after_write', 'worker-b', 2, 'ORD-evt_crash_after_write');

    const rows = await pool.query(`SELECT count(*)::int AS n FROM processed_orders WHERE event_id = 'evt_crash_after_write'`);
    expect(rows.rows[0].n).toBe(1);
  });

  it('a stale worker that wakes up after losing its lease cannot write anything', async () => {
    await ingest('evt_stale');
    const stale = await repo.claimNext('worker-slow');
    await expireLease(pool, 'evt_stale');
    const fresh = await repo.claimNext('worker-b');
    expect(fresh!.attemptNo).toBe(2);

    await expect(repo.complete('evt_stale', 'worker-slow', stale!.attemptNo, 'ORD-x')).rejects.toBeInstanceOf(LeaseLostError);
    expect(await repo.renewLease('evt_stale', 'worker-slow', stale!.attemptNo)).toBe(false);
    expect(await repo.fail('evt_stale', 'worker-slow', stale!.attemptNo, 'late', 0, true)).toBeNull();

    await repo.complete('evt_stale', 'worker-b', 2, 'ORD-evt_stale');
    const rows = await pool.query(`SELECT count(*)::int AS n FROM processed_orders WHERE event_id = 'evt_stale'`);
    expect(rows.rows[0].n).toBe(1);
  });

  it('closes an event as failed when the attempt that crashed was the last one in its budget', async () => {
    const tight = makeRepo(pool, { maxAttempts: 1 });
    await tight.ingest('evt_last_try', 'order.created', event('evt_last_try'));
    await tight.claimNext('worker-dead');
    await expireLease(pool, 'evt_last_try');

    expect(await tight.claimNext('worker-b')).toBeNull();
    const ev = await tight.findOne('evt_last_try');
    expect(ev!.status).toBe('failed');
    expect(ev!.last_error).toMatch(/budget used up/);
    expect((await tight.attempts('evt_last_try')).map((a) => a.result)).toEqual(['abandoned']);
  });

  it('retries a temporary failure with backoff until it succeeds', async () => {
    await ingest('evt_flaky', 'fail_then_succeed:2');
    const w = makeProcessor(repo, 'worker-a');
    w.start();
    await waitForTerminal(pool);
    await w.stop();

    expect((await repo.findOne('evt_flaky'))!.status).toBe('succeeded');
    expect((await repo.attempts('evt_flaky')).map((a) => a.result)).toEqual(['failed', 'failed', 'succeeded']);
  });

  it('stops retrying at the cap, and a manual retry gives a fresh budget with increasing attempt numbers', async () => {
    // Needs 4 failures but the cap is 3, so the first budget runs out.
    await ingest('evt_stubborn', 'fail_then_succeed:4');
    const w = makeProcessor(repo, 'worker-a');
    w.start();
    await waitForTerminal(pool);

    let ev = await repo.findOne('evt_stubborn');
    expect(ev!.status).toBe('failed');
    expect(ev!.attempts).toBe(3);

    await repo.manualRetry('evt_stubborn');
    await waitForTerminal(pool);
    await w.stop();

    ev = await repo.findOne('evt_stubborn');
    expect(ev!.status).toBe('succeeded');
    expect((await repo.attempts('evt_stubborn')).map((a) => a.attempt_no)).toEqual([1, 2, 3, 4, 5]);
    const rows = await pool.query(`SELECT count(*)::int AS n FROM processed_orders WHERE event_id = 'evt_stubborn'`);
    expect(rows.rows[0].n).toBe(1);
  });

  it('marks always_fail events permanently failed and treats an unknown simulate value as non-retryable', async () => {
    await ingest('evt_never', 'always_fail');
    await ingest('evt_weird', 'explode:now');
    const w = makeProcessor(repo, 'worker-a');
    w.start();
    await waitForTerminal(pool);
    await w.stop();

    expect((await repo.findOne('evt_never'))!.status).toBe('failed');
    expect(await repo.attempts('evt_never')).toHaveLength(3);
    const weird = await repo.findOne('evt_weird');
    expect(weird!.status).toBe('failed');
    expect(weird!.attempts).toBe(1);
    expect(weird!.last_error).toMatch(/unknown simulate value/);
  });

  it('keeps a slow event leased past LEASE_MS by renewing it, so no second worker picks it up', async () => {
    // Lease is 2s in tests, the event takes 3s, heartbeat every 500ms.
    await ingest('evt_slow', 'slow:3');
    const a = makeProcessor(repo, 'worker-a', { concurrency: 1 });
    const b = makeProcessor(repo, 'worker-b', { concurrency: 1 });
    a.start();
    b.start();
    await waitForTerminal(pool);
    await Promise.all([a.stop(), b.stop()]);

    const attempts = await repo.attempts('evt_slow');
    expect(attempts).toHaveLength(1);
    expect(attempts[0].result).toBe('succeeded');
  });
});
