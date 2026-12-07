-- listings: properties and their photos/videos
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,            -- BP-001
  slug TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | live | paused | sold | cancelled
  type TEXT,
  title TEXT,
  locality TEXT,
  area_slug TEXT,
  landmarks TEXT NOT NULL DEFAULT '[]',
  size_sqft REAL,
  dimensions TEXT,
  price_inr INTEGER,
  price_unit TEXT NOT NULL DEFAULT 'total', -- total | per_sqft
  price_note TEXT,
  negotiable INTEGER NOT NULL DEFAULT 0,
  rental_income_inr INTEGER,
  floors TEXT,
  highlights TEXT NOT NULL DEFAULT '[]',
  description TEXT,
  badge TEXT,
  rera_number TEXT,
  draft_token TEXT,
  source TEXT NOT NULL DEFAULT 'whatsapp',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  sold_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_listings_status ON listings (status);
CREATE INDEX IF NOT EXISTS idx_listings_area ON listings (area_slug, status);

CREATE TABLE IF NOT EXISTS listing_media (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES listings (id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'image', -- image | video
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_listing_media ON listing_media (listing_id, sort);
