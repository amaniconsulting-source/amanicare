-- Growth settings: shared abuse limits (several servers), and a background job queue.
-- Both are only used when switched on in the environment; with the defaults nothing writes here.

-- Abuse limits shared by every server (RATE_LIMIT_STORE=database). Fixed time windows.
CREATE TABLE rate_hits (
  key        TEXT NOT NULL,
  bucket     BIGINT NOT NULL,          -- window number: floor(epoch_ms / window_ms)
  window_ms  INTEGER NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (key, bucket, window_ms)
);
CREATE INDEX rate_hits_expires ON rate_hits(expires_at);

-- Background jobs (JOBS_MODE=queue): bill reading, messages, payouts. Retried with backoff.
CREATE TABLE jobs (
  id          BIGSERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,
  payload     TEXT NOT NULL,            -- JSON
  status      TEXT NOT NULL DEFAULT 'pending',  -- pending | running | done | failed
  attempts    INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  run_after   TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at   TIMESTAMPTZ,
  last_error  TEXT,
  dedupe_key  TEXT UNIQUE,              -- the same work is never queued twice
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs(run_after) WHERE status = 'pending';
