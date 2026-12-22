-- Account-private authored organization; canonical Library facts stay separate.
CREATE TABLE personal_tags (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (account_id, id)
) STRICT;
CREATE INDEX personal_tags_account ON personal_tags(account_id, created_at DESC, id DESC);

CREATE TABLE personal_resource_tags (
  account_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, tag_id, file_id),
  FOREIGN KEY (account_id, tag_id) REFERENCES personal_tags(account_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX personal_resource_tags_resource ON personal_resource_tags(account_id, file_id, tag_id);

CREATE TRIGGER personal_tag_identity BEFORE UPDATE OF id, account_id ON personal_tags
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id
BEGIN SELECT RAISE(ABORT, 'personal tag identity is immutable'); END;
CREATE TRIGGER personal_tags_retain BEFORE DELETE ON personal_tags
BEGIN SELECT RAISE(ABORT, 'personal tags require recoverable archival'); END;
