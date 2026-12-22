-- 063: an Anthropic-format profile may enable thinking with an effort (ADR-056 amendment part 2, AR2, 8 November 2026).
-- DeepSeek's Anthropic Messages API documents thinking.type = enabled with output_config.effort in low/high/max. Only the thinking CHECKs
-- change: the three enabling shapes are allowed on native_vendor/anthropic_messages cloud rows beside thinking_disabled. The chat-only
-- shapes are unchanged. Columns, rows, keys, the index and the triggers are rebuilt exactly as 061 left them. Child tables keep
-- referencing ai_gateway_profiles by name (the migrator runs with legacy_alter_table=ON, foreign_keys=OFF, then checks foreign keys).
CREATE TABLE ai_gateway_profiles_next (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'native_vendor', 'custom_compatible', 'openai_chat', 'openai_responses', 'anthropic_messages', 'google_gemini')),
  execution TEXT NOT NULL CHECK (execution IN ('cloud', 'member_device')),
  base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 2048),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  thinking_control TEXT CHECK (thinking_control IS NULL OR thinking_control IN ('thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('missing', 'configured', 'revoked')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  provider_id TEXT NOT NULL,
  model_revision INTEGER NOT NULL DEFAULT 1 CHECK(model_revision BETWEEN 1 AND 9007199254740991),
  max_output_tokens INTEGER CHECK(max_output_tokens IS NULL OR max_output_tokens BETWEEN 64 AND 4096),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capabilities_json) AND length(capabilities_json)<=2048),
  price_json TEXT CHECK(price_json IS NULL OR (json_valid(price_json) AND length(price_json)<=1024)),
  CHECK (archived_at IS NULL OR (enabled = 0 AND credential_status != 'configured')),
  CHECK (credential_status != 'configured' OR (execution = 'cloud' AND credential_revision > 0)),
  CHECK (thinking_control IS NULL OR (execution = 'cloud' AND (
    (protocol IN ('openai_compatible', 'custom_compatible', 'openai_chat')
      AND thinking_control IN ('thinking_disabled', 'enable_thinking_false', 'reasoning_effort_minimal'))
    OR (protocol IN ('native_vendor', 'anthropic_messages') AND thinking_control IN ('thinking_disabled',
      'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max'))))),
  FOREIGN KEY(account_id,provider_id) REFERENCES ai_model_providers(account_id,id) ON DELETE RESTRICT,
  UNIQUE(account_id,provider_id,model_id),
  UNIQUE (account_id, id)
) STRICT;
INSERT INTO ai_gateway_profiles_next(id,account_id,label,protocol,execution,base_url,model_id,thinking_control,enabled,revision,credential_revision,credential_status,
  created_at,updated_at,archived_at,provider_id,model_revision,max_output_tokens,capabilities_json,price_json)
SELECT id,account_id,label,protocol,execution,base_url,model_id,thinking_control,enabled,revision,credential_revision,credential_status,
  created_at,updated_at,archived_at,provider_id,model_revision,max_output_tokens,capabilities_json,price_json FROM ai_gateway_profiles;
DROP TABLE ai_gateway_profiles;
ALTER TABLE ai_gateway_profiles_next RENAME TO ai_gateway_profiles;

CREATE INDEX ai_gateway_profiles_account ON ai_gateway_profiles(account_id, created_at, id);
CREATE TRIGGER ai_gateway_profiles_identity BEFORE UPDATE ON ai_gateway_profiles
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'AI profile identity is immutable'); END;
CREATE TRIGGER ai_gateway_profiles_retain BEFORE DELETE ON ai_gateway_profiles
BEGIN SELECT RAISE(ABORT, 'AI profiles require recoverable archival'); END;
CREATE TRIGGER ai_gateway_profiles_limit BEFORE INSERT ON ai_gateway_profiles
WHEN (SELECT count(*) FROM ai_gateway_profiles WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI profile limit reached'); END;
CREATE TRIGGER ai_gateway_profile_provider_identity BEFORE UPDATE OF provider_id ON ai_gateway_profiles
WHEN NEW.provider_id!=OLD.provider_id BEGIN SELECT RAISE(ABORT,'model provider ownership is immutable'); END;
