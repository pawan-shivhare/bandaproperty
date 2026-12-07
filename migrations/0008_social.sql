-- social: organic posts to the Facebook Page and Instagram, one row per platform per post.
CREATE TABLE social_posts (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,        -- the FB + IG posts made together
  listing_ref TEXT NOT NULL,
  platform TEXT NOT NULL,        -- facebook | instagram
  kind TEXT NOT NULL,            -- new_listing | reshare | sold
  caption TEXT NOT NULL,
  media TEXT NOT NULL,           -- JSON array of absolute image URLs
  status TEXT NOT NULL,          -- awaiting_approval | scheduled | published | dry_run | failed | skipped | cancelled
  external_id TEXT,
  permalink TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  scheduled_at TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_social_due ON social_posts (status, scheduled_at);
CREATE INDEX idx_social_listing ON social_posts (listing_ref, created_at);
