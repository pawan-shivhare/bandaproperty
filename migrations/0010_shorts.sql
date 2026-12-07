-- shorts: vertical videos cut from real walkthrough footage (rendered by GitHub Actions)
CREATE TABLE shorts (
  id TEXT PRIMARY KEY,
  listing_ref TEXT NOT NULL,
  source_url TEXT NOT NULL,
  status TEXT NOT NULL,            -- queued | planned | rendering | manual_render | rendered | awaiting_approval | approved | rejected | failed
  plan TEXT,                       -- JSON: kept ranges, subtitles (ASS), title and caption copy
  output_url TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_shorts_status ON shorts (status, updated_at);
CREATE INDEX idx_shorts_listing ON shorts (listing_ref);
