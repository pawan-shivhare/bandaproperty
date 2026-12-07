-- approvals: anything that needs Rajaram ji's Haan/Nahi on WhatsApp before it happens (ads, shorts, posts).
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- social_post | ad_campaign | short
  subject_id TEXT NOT NULL,      -- id in the owning service
  summary TEXT NOT NULL,
  status TEXT NOT NULL,          -- pending | approved | rejected | expired
  decided_by TEXT,
  requested_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX idx_approvals_status ON approvals (status, requested_at);
