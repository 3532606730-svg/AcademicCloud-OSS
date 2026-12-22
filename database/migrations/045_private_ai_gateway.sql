-- Optional account-private settings. No provider execution or shared authority.
CREATE TABLE ai_gateway_profiles (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'native_vendor', 'custom_compatible')),
  execution TEXT NOT NULL CHECK (execution IN ('cloud', 'member_device')),
  base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 2048),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  thinking_control TEXT CHECK (thinking_control IS NULL OR thinking_control IN ('thinking_disabled', 'enable_thinking_false', 'reasoning_effort_minimal')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('missing', 'configured', 'revoked')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  CHECK (archived_at IS NULL OR (enabled = 0 AND credential_status != 'configured')),
  CHECK (credential_status != 'configured' OR (execution = 'cloud' AND credential_revision > 0)),
  CHECK (thinking_control IS NULL OR (execution = 'cloud' AND protocol IN ('openai_compatible', 'custom_compatible'))),
  UNIQUE (account_id, id)
) STRICT;
CREATE INDEX ai_gateway_profiles_account ON ai_gateway_profiles(account_id, created_at, id);
CREATE TRIGGER ai_gateway_profiles_identity BEFORE UPDATE ON ai_gateway_profiles
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'AI profile identity is immutable'); END;
CREATE TRIGGER ai_gateway_profiles_retain BEFORE DELETE ON ai_gateway_profiles
BEGIN SELECT RAISE(ABORT, 'AI profiles require recoverable archival'); END;
CREATE TRIGGER ai_gateway_profiles_limit BEFORE INSERT ON ai_gateway_profiles
WHEN (SELECT count(*) FROM ai_gateway_profiles WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI profile limit reached'); END;

CREATE TABLE ai_gateway_role_bindings (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation', 'ocr', 'vision', 'embedding', 'reranking')),
  profile_id TEXT,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  PRIMARY KEY (account_id, role),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER ai_gateway_roles_identity BEFORE UPDATE ON ai_gateway_role_bindings
WHEN NEW.account_id != OLD.account_id OR NEW.role != OLD.role
BEGIN SELECT RAISE(ABORT, 'AI role identity is immutable'); END;
CREATE TRIGGER ai_gateway_roles_retain BEFORE DELETE ON ai_gateway_role_bindings
BEGIN SELECT RAISE(ABORT, 'AI role revisions require retained tombstones'); END;

CREATE TABLE ai_gateway_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  PRIMARY KEY (account_id, profile_id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;
