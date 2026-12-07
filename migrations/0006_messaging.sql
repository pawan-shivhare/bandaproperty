-- messaging: every message the bot sends, so template sends can be capped per month and failures seen.
CREATE TABLE wa_outbound (
  id TEXT PRIMARY KEY,
  wa_message_id TEXT,
  phone TEXT NOT NULL,
  kind TEXT NOT NULL,          -- text | image | video | buttons | contact | template
  template TEXT,
  status TEXT NOT NULL,        -- sent | failed | delivered | read
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_wa_outbound_msg ON wa_outbound (wa_message_id);
CREATE INDEX idx_wa_outbound_kind ON wa_outbound (kind, created_at);
