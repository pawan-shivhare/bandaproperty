-- simulator: local-only WhatsApp stand-in (ENVIRONMENT=local). Every message in or out of a simulated chat.
CREATE TABLE sim_messages (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL,
  direction TEXT NOT NULL,     -- in (person -> bot) | out (bot -> person)
  kind TEXT NOT NULL,          -- text | image | video | audio | document | buttons | contact | template | button
  body TEXT NOT NULL,          -- JSON of the message
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sim_messages_phone ON sim_messages (phone, created_at);
