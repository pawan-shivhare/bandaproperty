-- leads: people who message the business, and each enquiry they make.
CREATE TABLE contacts (
  phone TEXT PRIMARY KEY,           -- digits only, with country code (919876543210)
  profile_name TEXT,                -- WhatsApp profile name (a hint, not verified)
  marketing_opt_in INTEGER NOT NULL DEFAULT 0,
  stopped INTEGER NOT NULL DEFAULT 0, -- sent STOP: no follow-ups or match alerts
  first_channel TEXT,
  last_inbound_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE leads (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'buyer',     -- buyer | seller
  status TEXT NOT NULL DEFAULT 'new',     -- new | qualifying | handed_off | closed | lost
  channel TEXT,                           -- web | fb | ig | yt | ad | wa | gbp | other
  listing_ref TEXT,
  ad_id TEXT,
  ctwa_clid TEXT,
  name TEXT,
  budget_inr INTEGER,
  wants_site_visit INTEGER,
  timeline_days INTEGER,
  purpose TEXT,
  preferred_type TEXT,
  preferred_area TEXT,
  notes TEXT,
  handoff_reason TEXT,
  handed_off_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_leads_phone ON leads (phone, created_at);
CREATE INDEX idx_leads_status ON leads (status, updated_at);
