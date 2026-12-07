-- llm-gateway: one row per model attempt, for the weekly report and to see when free limits are hit.
CREATE TABLE llm_calls (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  ok INTEGER NOT NULL,
  status INTEGER,
  error TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  latency_ms INTEGER NOT NULL,
  position INTEGER NOT NULL, -- 0 = first choice for the task, 1+ = fallback
  created_at TEXT NOT NULL
);
CREATE INDEX idx_llm_calls_created ON llm_calls (created_at);
