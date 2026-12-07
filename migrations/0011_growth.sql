-- growth: follow-ups, matching new listings to waiting buyers, review requests after a deal
ALTER TABLE leads ADD COLUMN followed_up_at TEXT;
ALTER TABLE leads ADD COLUMN closed_at TEXT;
ALTER TABLE contacts ADD COLUMN review_asked_at TEXT;

CREATE TABLE lead_matches (
  lead_id TEXT NOT NULL,
  listing_ref TEXT NOT NULL,
  phone TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  PRIMARY KEY (lead_id, listing_ref)
);
CREATE INDEX idx_lead_matches_phone ON lead_matches (phone, sent_at);
CREATE INDEX idx_leads_created ON leads (created_at);
