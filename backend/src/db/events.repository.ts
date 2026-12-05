import { Pool } from 'pg';
import { withTransaction } from './pool';

export type EventStatus = 'pending' | 'processing' | 'succeeded' | 'failed';

export interface WebhookEvent {
  event_id: string;
  type: string;
  payload: { eventId: string; type: string; data: Record<string, unknown> };
  status: EventStatus;
  attempts: number;
  budget_base: number;
  next_attempt_at: Date;
  locked_by: string | null;
  locked_until: Date | null;
  last_error: string | null;
  received_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export interface Claim {
  event: WebhookEvent;
  attemptNo: number;
}

/** Raised when a worker tries to write for an event it no longer holds the lease on. */
export class LeaseLostError extends Error {
  constructor(eventId: string, attemptNo: number) {
    super(`lease lost for ${eventId} attempt ${attemptNo}`);
  }
}

export interface RepoOptions {
  maxAttempts: number;
  leaseMs: number;
}

/**
 * All SQL for the event lifecycle lives here.
 *
 * Concurrency rules:
 * - Claiming uses SELECT ... FOR UPDATE SKIP LOCKED, so two workers never get the same row.
 * - Every write a worker makes after claiming is fenced on (locked_by, attempts). If its lease
 *   expired and another worker reclaimed the event, `attempts` has moved on and the stale
 *   worker's write matches zero rows.
 * - processed_orders.event_id is UNIQUE, so even a bug in the above cannot create a second row.
 */
export class EventsRepository {
  constructor(private readonly pool: Pool, private readonly opts: RepoOptions) {}

  /** Inserts the event if its id is new. A repeated id is ignored and the first payload is kept. */
  async ingest(eventId: string, type: string, payload: unknown): Promise<{ created: boolean }> {
    const res = await this.pool.query(
      `INSERT INTO webhook_events (event_id, type, payload)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, type, JSON.stringify(payload)],
    );
    return { created: res.rowCount === 1 };
  }

  /**
   * Claims the next due event for this worker, or returns null if there is none.
   * Picks up pending events whose backoff has elapsed, and processing events whose lease expired
   * (their worker crashed or hung).
   */
  async claimNext(workerId: string): Promise<Claim | null> {
    // A reclaimed event that had already used its whole budget is closed out as failed,
    // and we look again, so loop a few times instead of returning null early.
    for (let i = 0; i < 5; i++) {
      const outcome = await withTransaction(this.pool, async (c) => {
        const found = await c.query<WebhookEvent>(
          `SELECT * FROM webhook_events
           WHERE (status = 'pending' AND next_attempt_at <= now())
              OR (status = 'processing' AND locked_until < now())
           ORDER BY next_attempt_at, received_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
        );
        const ev = found.rows[0];
        if (!ev) return { kind: 'empty' as const };

        if (ev.status === 'processing') {
          // The previous holder stopped renewing its lease. Record that attempt as abandoned.
          await c.query(
            `UPDATE event_attempts
             SET result = 'abandoned', finished_at = now(),
                 error = 'lease expired: worker ' || $3 || ' stopped renewing (crashed or hung)'
             WHERE event_id = $1 AND attempt_no = $2 AND result = 'running'`,
            [ev.event_id, ev.attempts, ev.locked_by ?? 'unknown'],
          );
          if (ev.attempts - ev.budget_base >= this.opts.maxAttempts) {
            await c.query(
              `UPDATE webhook_events
               SET status = 'failed', locked_by = NULL, locked_until = NULL, completed_at = now(),
                   updated_at = now(), last_error = 'retry budget used up (last attempt was abandoned)'
               WHERE event_id = $1`,
              [ev.event_id],
            );
            return { kind: 'closed' as const };
          }
        }

        const upd = await c.query<WebhookEvent>(
          `UPDATE webhook_events
           SET status = 'processing', attempts = attempts + 1, locked_by = $2,
               locked_until = now() + make_interval(secs => $3::double precision / 1000),
               updated_at = now()
           WHERE event_id = $1
           RETURNING *`,
          [ev.event_id, workerId, this.opts.leaseMs],
        );
        const claimed = upd.rows[0];
        await c.query(
          `INSERT INTO event_attempts (event_id, attempt_no, worker_id) VALUES ($1, $2, $3)`,
          [claimed.event_id, claimed.attempts, workerId],
        );
        return { kind: 'claimed' as const, claim: { event: claimed, attemptNo: claimed.attempts } };
      });
      if (outcome.kind === 'claimed') return outcome.claim;
      if (outcome.kind === 'empty') return null;
    }
    return null;
  }

  /** Extends the lease. Returns false if this worker no longer holds it. */
  async renewLease(eventId: string, workerId: string, attemptNo: number): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE webhook_events
       SET locked_until = now() + make_interval(secs => $4::double precision / 1000), updated_at = now()
       WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3`,
      [eventId, workerId, attemptNo, this.opts.leaseMs],
    );
    return res.rowCount === 1;
  }

  /**
   * Success: writes the business row and marks the event done in ONE transaction.
   * There is no moment where the order row exists but the event still looks unfinished,
   * and if the worker dies before COMMIT, neither write happens.
   */
  async complete(eventId: string, workerId: string, attemptNo: number, orderId: string): Promise<void> {
    await withTransaction(this.pool, async (c) => {
      const fenced = await c.query(
        `UPDATE webhook_events
         SET status = 'succeeded', locked_by = NULL, locked_until = NULL, last_error = NULL,
             completed_at = now(), updated_at = now()
         WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3`,
        [eventId, workerId, attemptNo],
      );
      if (fenced.rowCount !== 1) throw new LeaseLostError(eventId, attemptNo);

      await c.query(
        `INSERT INTO processed_orders (order_id, event_id) VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING`,
        [orderId, eventId],
      );
      await c.query(
        `UPDATE event_attempts SET result = 'succeeded', finished_at = now()
         WHERE event_id = $1 AND attempt_no = $2`,
        [eventId, attemptNo],
      );
    });
  }

  /**
   * Failure: schedules a retry after `backoffMs`, or marks the event permanently failed when the
   * budget is used up or the error is not retryable. Returns the new status, or null if the lease
   * was lost (another worker owns the event now, so we must not touch it).
   */
  async fail(
    eventId: string,
    workerId: string,
    attemptNo: number,
    error: string,
    backoffMs: number,
    retryable: boolean,
  ): Promise<EventStatus | null> {
    return withTransaction(this.pool, async (c) => {
      const res = await c.query<{ status: EventStatus }>(
        `UPDATE webhook_events
         SET status = CASE WHEN $5::boolean = false OR attempts - budget_base >= $6 THEN 'failed' ELSE 'pending' END,
             next_attempt_at = now() + make_interval(secs => $7::double precision / 1000),
             completed_at = CASE WHEN $5::boolean = false OR attempts - budget_base >= $6 THEN now() ELSE NULL END,
             last_error = $4, locked_by = NULL, locked_until = NULL, updated_at = now()
         WHERE event_id = $1 AND status = 'processing' AND locked_by = $2 AND attempts = $3
         RETURNING status`,
        [eventId, workerId, attemptNo, error, retryable, this.opts.maxAttempts, backoffMs],
      );
      if (res.rowCount !== 1) return null;
      await c.query(
        `UPDATE event_attempts SET result = 'failed', finished_at = now(), error = $3
         WHERE event_id = $1 AND attempt_no = $2`,
        [eventId, attemptNo, error],
      );
      return res.rows[0].status;
    });
  }

  /**
   * Manual retry of a permanently failed event. It gets a fresh budget by moving budget_base up to
   * the current attempt count; attempt numbers themselves keep increasing.
   */
  async manualRetry(eventId: string): Promise<WebhookEvent | null> {
    const res = await this.pool.query<WebhookEvent>(
      `UPDATE webhook_events
       SET status = 'pending', budget_base = attempts, next_attempt_at = now(),
           completed_at = NULL, updated_at = now()
       WHERE event_id = $1 AND status = 'failed'
       RETURNING *`,
      [eventId],
    );
    return res.rows[0] ?? null;
  }

  async findOne(eventId: string): Promise<WebhookEvent | null> {
    const res = await this.pool.query<WebhookEvent>('SELECT * FROM webhook_events WHERE event_id = $1', [eventId]);
    return res.rows[0] ?? null;
  }

  /**
   * Newest first, optionally filtered by status and by a case-insensitive substring of event_id.
   * Returns the page plus the total matching count, so the UI can show "x of y" and load more.
   */
  async list(opts: { limit: number; offset?: number; status?: EventStatus; search?: string }) {
    const search = opts.search?.trim() ? `%${opts.search.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%` : null;
    const params = [opts.status ?? null, search];
    const where = `WHERE ($1::text IS NULL OR e.status = $1) AND ($2::text IS NULL OR e.event_id ILIKE $2)`;
    const [rows, count] = await Promise.all([
      this.pool.query(
        `SELECT e.event_id, e.type, e.status, e.attempts, e.budget_base, e.last_error, e.locked_by,
                e.next_attempt_at, e.received_at, e.updated_at, e.completed_at,
                e.payload -> 'data' ->> 'simulate' AS simulate,
                (p.event_id IS NOT NULL) AS processed
         FROM webhook_events e
         LEFT JOIN processed_orders p ON p.event_id = e.event_id
         ${where}
         ORDER BY e.received_at DESC, e.event_id
         LIMIT $3 OFFSET $4`,
        [...params, opts.limit, opts.offset ?? 0],
      ),
      this.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM webhook_events e ${where}`, params),
    ]);
    return { events: rows.rows, total: count.rows[0].n };
  }

  async attempts(eventId: string) {
    const res = await this.pool.query(
      `SELECT attempt_no, worker_id, started_at, finished_at, result, error
       FROM event_attempts WHERE event_id = $1 ORDER BY attempt_no`,
      [eventId],
    );
    return res.rows;
  }

  async processedOrder(eventId: string) {
    const res = await this.pool.query('SELECT * FROM processed_orders WHERE event_id = $1', [eventId]);
    return res.rows[0] ?? null;
  }

  async stats() {
    const res = await this.pool.query(
      `SELECT
         (SELECT count(*) FROM webhook_events)::int AS total,
         (SELECT count(*) FROM webhook_events WHERE status = 'pending')::int AS pending,
         (SELECT count(*) FROM webhook_events WHERE status = 'processing')::int AS processing,
         (SELECT count(*) FROM webhook_events WHERE status = 'succeeded')::int AS succeeded,
         (SELECT count(*) FROM webhook_events WHERE status = 'failed')::int AS failed,
         (SELECT count(*) FROM processed_orders)::int AS processed_orders`,
    );
    return res.rows[0];
  }
}
