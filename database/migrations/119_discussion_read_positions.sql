-- A private cursor cannot grant access or create a discussion author.
-- Scopes are derived from the authorized account and current membership.
CREATE TABLE discussion_read_positions (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(length(scope)=64),
  position INTEGER NOT NULL CHECK(position>0),
  PRIMARY KEY(account_id,scope)
) STRICT, WITHOUT ROWID;
