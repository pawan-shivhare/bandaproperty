-- ads: the PAID pipeline. Click-to-WhatsApp campaigns, created paused, live only after the owner says Haan.
CREATE TABLE ad_campaigns (
  id TEXT PRIMARY KEY,
  listing_ref TEXT NOT NULL,
  status TEXT NOT NULL,          -- awaiting_approval | active | paused | completed | rejected | failed
  daily_budget_inr INTEGER NOT NULL,
  days INTEGER NOT NULL,
  primary_text TEXT NOT NULL,
  headline TEXT NOT NULL,
  image_url TEXT NOT NULL,
  meta_campaign_id TEXT,
  meta_adset_id TEXT,
  meta_ad_id TEXT,
  spend_inr REAL NOT NULL DEFAULT 0,
  conversations INTEGER NOT NULL DEFAULT 0,
  pause_reason TEXT,
  error TEXT,
  starts_at TEXT,
  ends_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_ad_campaigns_status ON ad_campaigns (status);
CREATE INDEX idx_ad_campaigns_listing ON ad_campaigns (listing_ref);
CREATE INDEX idx_ad_campaigns_ad ON ad_campaigns (meta_ad_id);
