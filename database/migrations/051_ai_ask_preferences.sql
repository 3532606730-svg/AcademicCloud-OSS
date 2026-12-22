PRAGMA foreign_keys = ON;

-- ADR-061: each member's private question preferences (问答偏好), inserted after the default persona of every question task.
-- Like ai_gateway_presets, rows are private configuration; accounts are never hard-deleted, so the key restricts deletion.
CREATE TABLE ai_ask_preferences (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
  text TEXT NOT NULL CHECK (length(text) <= 1000),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
) STRICT;
