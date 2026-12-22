-- ADR-014 / ADR-078. A view stores a private Library query definition, never results.
CREATE TABLE personal_saved_library_views (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  definition_json TEXT NOT NULL CHECK (json_valid(definition_json) AND length(definition_json) <= 8192),
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 1000000),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (account_id, id)
) STRICT;

CREATE INDEX personal_saved_library_views_order
  ON personal_saved_library_views (account_id, archived_at, position, id);
