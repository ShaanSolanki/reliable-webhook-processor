# Reliable Webhook Processor

A NestJS API accepts webhooks and stores them in PostgreSQL. Two or more worker containers process them in the background with retries, crash recovery and exactly-one business row per event. A Next.js page shows what is happening.

## Run it

```bash
docker compose up --build
```

This starts the following:

| Service | What it is | Address |
|---|---|---|
| `db` | Postgres 16 | host port 55432, so it doesn't clash with a local Postgres |
| `api` | NestJS, runs migrations on start | http://localhost:3001 |
| `worker-1`, `worker-2` | NestJS application contexts with no HTTP server | (no port) |
| `web` | Next.js operations page | http://localhost:3000 |

If a port is taken, override it, for example `WEB_PORT=3300 API_PORT=3002 docker compose up --build`.

I checked this from a fresh `git clone` with nothing cached. `docker compose up --build` alone brings up all six containers, and an event goes from POST to `succeeded`.

Send an event:

```bash
curl -X POST http://localhost:3001/webhooks -H 'content-type: application/json' \
  -d '{"eventId":"evt_123","type":"order.created","data":{"orderId":"ORD-1001","customerId":"CUS-42","simulate":"fail_then_succeed:2"}}'
```

Tuning comes from environment variables in `docker-compose.yml`:

| Variable | Default | Meaning |
|---|---|---|
| `MAX_ATTEMPTS` | 5 | Attempts allowed per retry budget |
| `BACKOFF_BASE_MS` | 1000 | Base backoff delay |
| `BACKOFF_MAX_MS` | 30000 | Backoff cap |
| `LEASE_MS` | 15000 | How long a claim lasts without a renewal |
| `HEARTBEAT_MS` | 5000 | How often the worker renews it |
| `WORKER_CONCURRENCY` | 4 | Events each worker handles at once |

## Demo scenarios

The demo script is TypeScript, run with `tsx`. It needs Node 18+ on the host and the stack running. The scenarios use the API, and `docker compose` for the SQL counts and the kill.

```bash
npm install                 # once, at the repo root (installs tsx)
npm run demo -- duplicate   # same eventId x10 at once + once with different data -> 1 row in processed_orders
npm run demo -- temporary   # fail_then_succeed:2 -> failed, failed, succeeded
npm run demo -- permanent   # always_fail -> stops after MAX_ATTEMPTS, marked failed
npm run demo -- parallel    # 6 x slow:5 finish in ~6s across both workers
npm run demo -- crash       # slow:20, `docker compose kill` the worker holding it, the other worker recovers it
npm run demo -- burst       # 500 events at once (BURST=n to change)
npm run demo -- all         # the five core scenarios in order
```

Reviewers can also kill the container directly with `docker kill <worker container>`. I tested that too, and the other worker recovered the event the same way. Output from my run of `crash`:

```
worker-1 is processing it; running: docker compose kill worker-1
evt_crash_mx98zgkn: succeeded, 2 attempt(s)
  #1 worker-1  abandoned lease expired: worker worker-1 stopped renewing (crashed or hung)
  #2 worker-2  succeeded
processed_orders rows: 1
```

And from `burst`: all 500 were accepted in 1.8s, and `/health` answered in 6ms while they were processing. Everything reached a terminal state in 28s: 417 succeeded, and 83 failed (the `always_fail` sixth). There were 0 duplicate order rows.

## Tests

The tests run against a real Postgres, because the things worth testing (row locks, `SKIP LOCKED`, unique constraints) don't exist in a mock.

```bash
docker compose up -d db
cd backend && npm install && npm test
```

The tests create and reset their own `webhooks_test` database. Set `TEST_DATABASE_URL` to point somewhere else.

- **`duplicates.spec.ts`**
  - 25 simultaneous POSTs of one eventId store one row.
  - A malformed body gets 400 and nothing is stored.
  - `GET /events` search by eventId (case-insensitive, `%` matched literally) and offset pagination.
  - A later delivery with different data keeps the first payload.
  - Two processors race over 40 events delivered 3 times each, some of them slow. The test checks one `processed_orders` row per event, one attempt per event (no event was worked on twice), and that both workers took part.
- **`recovery.spec.ts`**
  - A worker crashes mid-event and another reclaims it. The history shows `abandoned`, then `succeeded`.
  - The crash happens after the order row was written, and recovery still leaves one row.
  - A stale worker wakes up after losing its lease and every write it tries is rejected.
  - `fail_then_succeed:2` retries to success.
  - `fail_then_succeed:4` with a cap of 3 fails, then a manual retry continues at attempt 4 and succeeds at 5.
  - `always_fail` stops at the cap.
  - An unknown `simulate` value fails at once.
  - `slow:3` with a 2s lease is renewed and never picked up twice.
  - A crash on the last attempt of a budget closes the event as `failed`, so it doesn't loop forever.
- **`simulate.spec.ts`**
  - The `simulate` contract, including unreadable values.
  - `slow:N` aborting when the lease is lost.
  - Backoff bounds.

19 tests in total. All of them pass against Postgres 16.

## Architecture

```
POST /webhooks ──> INSERT ... ON CONFLICT (event_id) DO NOTHING ──> 202
                                     │
                          webhook_events (status = pending)
                                     │
        worker-1, worker-2 (each N loops):  claim -> run -> complete | fail
                                     │
         processed_orders (1 row per event)    event_attempts (every attempt)
```

**Ingestion.** The API validates the body and inserts it. On a duplicate `event_id` the insert does nothing, so the first payload wins. It returns 202 either way. The API never processes anything itself.

**Claiming.** Each worker loop runs one transaction:

```sql
SELECT ... FROM webhook_events
WHERE (status = 'pending' AND next_attempt_at <= now())
   OR (status = 'processing' AND locked_until < now())   -- lease expired: worker died
ORDER BY next_attempt_at
LIMIT 1 FOR UPDATE SKIP LOCKED
```

`SKIP LOCKED` means two workers asking at the same moment get different rows, and neither blocks the other. The claimed row is then updated in the same transaction:

- `status` becomes `processing`.
- `attempts` goes up by one, giving this attempt its number.
- `locked_by` is set to the worker id.
- `locked_until` is set to now + `LEASE_MS`.

An `event_attempts` row is written in the same transaction too.

**Leases and heartbeats.** While a worker runs an event, it renews `locked_until` every `HEARTBEAT_MS`. A crashed worker stops renewing. Within `LEASE_MS` its event matches the "lease expired" branch above and another worker claims it. The old attempt row is marked `abandoned`.

**Fencing.** Every write a worker makes after claiming includes `WHERE locked_by = me AND attempts = myAttemptNo`. This covers renewing, completing and failing. If the worker's lease expired and someone else reclaimed the event, `attempts` has moved on, so the stale write matches zero rows and is dropped. If a heartbeat fails, the worker aborts the attempt.

**Completing.** One transaction does all three writes:

1. The fenced update to `succeeded`.
2. The `INSERT INTO processed_orders`.
3. The attempt row update.

There is no point in time where the order row exists but the event isn't marked done. If the worker dies before `COMMIT`, none of it happened and the retry is clean.

**Failing.** One fenced update does the following:

- It sets `status` back to `pending`, with `next_attempt_at = now() + backoff`.
- Or it sets `failed`, when this budget's attempts are used up or the error isn't retryable.

Backoff is `base * 2^(n-1)`, capped, with 50-100% jitter so that retries from a burst don't line up.

**Manual retry.** `POST /events/:id/retry` works only on `failed` events. It sets `budget_base = attempts`, which gives a fresh budget of `MAX_ATTEMPTS` while attempt numbers keep counting up.

### Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/webhooks` | Ingest. Returns 202 for new and duplicate events |
| GET | `/events?status=&q=&limit=&offset=` | Event list (filter by status, search by eventId, paginated) plus counts, used by the UI |
| GET | `/events/:id` | One event, its attempt history and its order row |
| POST | `/events/:id/retry` | Manual retry of a failed event |
| GET | `/health` | Liveness |

## Libraries

- **`pg` (node-postgres) with hand-written SQL, no ORM.** The whole design rests on a few precise statements: `FOR UPDATE SKIP LOCKED`, `ON CONFLICT DO NOTHING`, fenced `UPDATE ... WHERE`, and transactions around them. I wanted those to be readable in one file (`events.repository.ts`) and not hidden behind an ORM's query builder.
- **A Postgres-backed queue, no Redis or BullMQ.** The event has to be persisted in Postgres anyway. Keeping the queue in the same table means accepting, claiming and completing are all ordinary transactions on one source of truth. There is no second system that can disagree with the database, for example a job in Redis whose event row was rolled back. At this scale Postgres handles it easily, and the burst test shows that.
- **NestJS** for the API and for the worker. The worker uses `createApplicationContext`, so it shares the same modules and DI without starting an HTTP server.
- **class-validator** for the request body.
- **Jest + supertest** for the tests.
- **Next.js 15 (app router)** for the page. It talks to its own `/api/*` routes, which forward to the NestJS API, so the browser never needs the internal `api:3001` address.

## Correctness guarantees

- **One `processed_orders` row per event.** There are three independent layers:
  1. Claiming with `SKIP LOCKED`, so only one worker holds an event.
  2. Fenced writes, so a worker that lost its lease can't complete.
  3. `processed_orders.event_id UNIQUE` with `ON CONFLICT DO NOTHING`, so even a bug in 1 or 2 can't produce a second row.
- **Duplicate and simultaneous deliveries.** The primary key on `event_id` makes concurrent inserts collapse to one. The first committed payload is kept.
- **No two workers on one event at the same time**, as long as the lease is being renewed (see the limitations below for when it isn't).
- **Crash at any point:**
  - Before `COMMIT` of completion, nothing was written. The lease expires and the event is retried.
  - After `COMMIT`, the event is `succeeded` and is never picked up again.
  - The "business row written but event not marked done" state can't exist, because both happen in the same transaction.
- **Nothing stays in `processing` forever.** Any `processing` row with an expired lease is claimable. If the crashed attempt was the last one in its budget, the event is closed as `failed`.
- **Awkward `simulate` values:**
  - `fail_then_succeed:N` counts by the overall attempt number. With N larger than the cap, the event fails. Manual retries keep counting, so it eventually succeeds at attempt N+1.
  - `slow:N` longer than `LEASE_MS` is kept alive by the heartbeat.
  - An unrecognised value fails immediately as non-retryable, because retrying can't fix it.

## Known limitations

- **A hung worker can lose its lease mid-run.** Suppose a worker's process is alive but stalled for longer than `LEASE_MS`, for example a blocked event loop or a long GC pause. Its heartbeat can't run, so another worker may reclaim the event while the first is still executing. The first worker's writes are then fenced out, and the order row is still written exactly once. But the work itself ran twice. Here the work is a DB insert inside the fenced transaction, so that is harmless. With a real external side effect, such as charging a card or calling a partner API, that call would happen twice. It would need to be idempotent on `eventId` downstream, or use an outbox.
- **Postgres is a single point of failure.** If it's down, ingestion returns 500 and the sender must retry, which webhook senders normally do. Workers keep retrying their loop.
- **Polling, not push.** Idle workers poll every `POLL_INTERVAL_MS` (500ms), so pickup latency is up to half a second. `LISTEN/NOTIFY` would cut that.
- **Duplicate deliveries aren't counted.** They are acknowledged and dropped, but I don't record how many times each event was delivered.
- **The first payload wins silently.** A later delivery with different data is ignored without a warning or a stored diff.
- **No retention.** Events and attempts are never cleaned up.
- **`docker compose stop` waits for in-flight events, but only for Docker's 10s grace period.** A longer `slow:N` is killed at the timeout and then recovered by the lease, like a crash.
- **The UI polls every 2s.** That keeps it simple, but with many events open it re-fetches the whole loaded page each time. Server-sent events would be the next step.

## Decisions where the brief was open

- **Lease 15s, heartbeat 5s.** A dead worker's event resumes within about 15s. Two missed heartbeats in a row still don't lose the lease.
- **Max attempts default to 5**, with backoff 1s, 2s, 4s, 8s (jittered). A failing event settles in about 15s, which keeps the demo quick. The cap is configurable.
- **An abandoned attempt (crash) counts towards the budget.** Otherwise an event that crashes its worker every time would retry forever.
- **A missing `data.orderId` or an unknown `simulate` value is a permanent failure**, not a retry. Retrying wouldn't change the result.
- **Manual retry only works on `failed` events.** Retrying `succeeded` would just be a no-op, because of the unique row. Retrying `pending` or `processing` would interfere with work in progress.
- **`fail_then_succeed:N` uses the overall attempt number**, as the brief says ("by attempt number"). So after a manual retry, the attempt count continues from where it was.

## What I'd do next

1. **Make the business step safe for external side effects.** Write an outbox row in the completion transaction and send from it with an idempotency key. This is the main real-world gap above.
2. **Use `LISTEN/NOTIFY` to wake idle workers.** It cuts pickup latency and idle polling load. It's cheap to add, and polling stays as the fallback.
3. **Add metrics and alerts** for queue depth, oldest pending age, failure rate and lease expiries. A rising lease-expiry count is the first sign of hung or overloaded workers.
4. **Add retention and archiving** for old events and attempts, so the hot table stays small.
5. **Make backoff per error type**, for example honouring a downstream `Retry-After`.

These are ordered by how much risk each removes in production, not by how much code each needs.
