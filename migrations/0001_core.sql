-- core: event outbox (delivery + retries for cross-service events)
CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  handler TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | running | retry | done | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, next_attempt_at);
