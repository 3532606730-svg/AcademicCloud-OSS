CREATE TABLE research_source_definitions (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  origin TEXT NOT NULL CHECK (origin GLOB 'https://*' AND length(origin) BETWEEN 9 AND 2048),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json) AND length(manifest_json) BETWEEN 2 AND 32768),
  template_key TEXT CHECK (template_key IS NULL OR template_key IN ('crossref_works', 'openalex_works')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (account_id, id)
) STRICT;

CREATE TABLE research_source_accounts (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  definition_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('none', 'configured', 'revoked')),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, definition_id) REFERENCES research_source_definitions(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_source_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  PRIMARY KEY (account_id, source_account_id),
  FOREIGN KEY (account_id, source_account_id) REFERENCES research_source_accounts(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_source_searches (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  source_account_id TEXT NOT NULL,
  definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 60000),
  status TEXT NOT NULL CHECK (status IN ('ok', 'no_results', 'auth_failed', 'rate_limited', 'unavailable', 'timeout',
    'invalid_response', 'egress_denied', 'circuit_open', 'cancelled')),
  result_count INTEGER NOT NULL CHECK (result_count BETWEEN 0 AND 100),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, source_account_id) REFERENCES research_source_accounts(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX research_source_definitions_account ON research_source_definitions(account_id, created_at, id);
CREATE INDEX research_source_accounts_account ON research_source_accounts(account_id, created_at, id);
CREATE INDEX research_source_searches_account ON research_source_searches(account_id, started_at DESC, id DESC);

CREATE TRIGGER research_source_definitions_identity BEFORE UPDATE ON research_source_definitions
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Research source definition identity is immutable'); END;
CREATE TRIGGER research_source_definitions_revision BEFORE UPDATE ON research_source_definitions
WHEN NEW.revision != OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'Research source definition revision must advance by exactly one'); END;
CREATE TRIGGER research_source_definitions_retain BEFORE DELETE ON research_source_definitions
BEGIN SELECT RAISE(ABORT, 'Research source definitions are archived, not deleted'); END;

CREATE TRIGGER research_source_accounts_identity BEFORE UPDATE ON research_source_accounts
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.definition_id != OLD.definition_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Research source account identity is immutable'); END;
CREATE TRIGGER research_source_accounts_revision BEFORE UPDATE ON research_source_accounts
WHEN NEW.revision != OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'Research source account revision must advance by exactly one'); END;
CREATE TRIGGER research_source_accounts_retain BEFORE DELETE ON research_source_accounts
BEGIN SELECT RAISE(ABORT, 'Research source accounts are archived, not deleted'); END;

CREATE TRIGGER research_source_credentials_identity BEFORE UPDATE ON research_source_credentials
WHEN NEW.account_id != OLD.account_id OR NEW.source_account_id != OLD.source_account_id
BEGIN SELECT RAISE(ABORT, 'Research source credential account identity is immutable'); END;
CREATE TRIGGER research_source_searches_immutable BEFORE UPDATE ON research_source_searches
BEGIN SELECT RAISE(ABORT, 'Research source search receipts are immutable'); END;
