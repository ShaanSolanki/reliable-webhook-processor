-- Webhook events as received. event_id is the idempotency key.
CREATE TABLE IF NOT EXISTS webhook_events (
  event_id        TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'succeeded', 'failed')),
  -- Total attempts ever started. Never reset, so attempt numbers keep increasing.
  attempts        INTEGER NOT NULL DEFAULT 0,
  -- Value of `attempts` when the current retry budget started (0, or the count at a manual retry).
  budget_base     INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by       TEXT,
  locked_until    TIMESTAMPTZ,
  last_error      TEXT,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ
);

-- Workers look for due pending events and expired leases.
CREATE INDEX IF NOT EXISTS idx_events_due
  ON webhook_events (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_events_lease
  ON webhook_events (locked_until) WHERE status = 'processing';

-- The business action. One row per successfully processed event, enforced by the unique key.
CREATE TABLE IF NOT EXISTS processed_orders (
  order_id     TEXT NOT NULL,
  event_id     TEXT NOT NULL UNIQUE REFERENCES webhook_events (event_id),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every processing attempt, including ones that were abandoned by a crashed worker.
CREATE TABLE IF NOT EXISTS event_attempts (
  id          BIGSERIAL PRIMARY KEY,
  event_id    TEXT NOT NULL REFERENCES webhook_events (event_id),
  attempt_no  INTEGER NOT NULL,
  worker_id   TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  result      TEXT NOT NULL DEFAULT 'running'
              CHECK (result IN ('running', 'succeeded', 'failed', 'abandoned')),
  error       TEXT,
  UNIQUE (event_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS idx_attempts_event ON event_attempts (event_id);
