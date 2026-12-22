-- ADR-069. Exact preserving-rebuild migration, admitted only by the dedicated
-- migrator's explicit version/name declaration. No FK pragma belongs in SQL.
-- Provider is custody/configuration authority; profiles retain stable model
-- execution IDs and compatibility projections. No credential is decrypted.
CREATE TABLE ai_model_providers (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK(protocol IN ('openai_chat','openai_responses','anthropic_messages','google_gemini')),
  execution TEXT NOT NULL CHECK(execution IN ('cloud','member_device')),
  base_url TEXT NOT NULL CHECK(length(base_url) BETWEEN 1 AND 2048),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK(credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK(credential_status IN ('missing','configured','revoked')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  CHECK(execution='cloud' OR protocol='openai_chat'),
  CHECK(archived_at IS NULL OR (enabled=0 AND credential_status!='configured')),
  CHECK(credential_status!='configured' OR (execution='cloud' AND credential_revision>0)),
  UNIQUE(account_id,id)
) STRICT;
CREATE INDEX ai_model_providers_account ON ai_model_providers(account_id,created_at,id);
INSERT INTO ai_model_providers SELECT id,account_id,label,
  CASE protocol WHEN 'native_vendor' THEN 'anthropic_messages' ELSE 'openai_chat' END,
  execution,base_url,CASE WHEN archived_at IS NULL THEN 1 ELSE 0 END,1,credential_revision,credential_status,created_at,updated_at,archived_at
FROM ai_gateway_profiles;
CREATE TRIGGER ai_model_providers_identity BEFORE UPDATE ON ai_model_providers
WHEN NEW.id!=OLD.id OR NEW.account_id!=OLD.account_id OR NEW.created_at!=OLD.created_at
BEGIN SELECT RAISE(ABORT,'model provider identity is immutable'); END;
CREATE TRIGGER ai_model_providers_retain BEFORE DELETE ON ai_model_providers
BEGIN SELECT RAISE(ABORT,'model providers require recoverable archival'); END;
CREATE TRIGGER ai_model_providers_limit BEFORE INSERT ON ai_model_providers
WHEN (SELECT count(*) FROM ai_model_providers WHERE account_id=NEW.account_id)>=100
BEGIN SELECT RAISE(ABORT,'model provider limit reached'); END;

CREATE TABLE ai_model_provider_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  aad_format TEXT NOT NULL DEFAULT 'legacy-profile-v1' CHECK(aad_format='legacy-profile-v1'),
  PRIMARY KEY (account_id, provider_id),
  FOREIGN KEY (account_id, provider_id) REFERENCES ai_model_providers(account_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO ai_model_provider_credentials(handle,account_id,provider_id,credential_revision,origin,key_version,nonce,ciphertext,tag)
SELECT handle,account_id,profile_id,credential_revision,origin,key_version,nonce,ciphertext,tag FROM ai_gateway_credentials;
DROP TABLE ai_gateway_credentials;
-- Read-only compatibility for historical migration inspection; all writes use
-- the single provider-owned table. No per-model copies of ciphertext.
CREATE VIEW ai_gateway_credentials AS SELECT handle,account_id,provider_id AS profile_id,credential_revision,origin,key_version,nonce,ciphertext,tag FROM ai_model_provider_credentials;

CREATE TABLE ai_gateway_profiles_next (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'native_vendor', 'custom_compatible', 'openai_chat', 'openai_responses', 'anthropic_messages', 'google_gemini')),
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
  provider_id TEXT NOT NULL,
  model_revision INTEGER NOT NULL DEFAULT 1 CHECK(model_revision BETWEEN 1 AND 9007199254740991),
  max_output_tokens INTEGER CHECK(max_output_tokens IS NULL OR max_output_tokens BETWEEN 64 AND 4096),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capabilities_json) AND length(capabilities_json)<=2048),
  price_json TEXT CHECK(price_json IS NULL OR (json_valid(price_json) AND length(price_json)<=1024)),
  CHECK (archived_at IS NULL OR (enabled = 0 AND credential_status != 'configured')),
  CHECK (credential_status != 'configured' OR (execution = 'cloud' AND credential_revision > 0)),
  CHECK (thinking_control IS NULL OR (execution = 'cloud' AND protocol IN ('openai_compatible', 'custom_compatible', 'openai_chat'))),
  FOREIGN KEY(account_id,provider_id) REFERENCES ai_model_providers(account_id,id) ON DELETE RESTRICT,
  UNIQUE(account_id,provider_id,model_id),
  UNIQUE (account_id, id)
) STRICT;
INSERT INTO ai_gateway_profiles_next(id,account_id,label,protocol,execution,base_url,model_id,thinking_control,enabled,revision,credential_revision,credential_status,created_at,updated_at,archived_at,provider_id) SELECT id,account_id,label,protocol,execution,base_url,model_id,thinking_control,enabled,revision,credential_revision,credential_status,created_at,updated_at,archived_at,id FROM ai_gateway_profiles;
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
CREATE TABLE research_agent_model_steps_next (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL CHECK(length(step_id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=1),
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=1),
  approval_revision INTEGER NOT NULL CHECK(approval_revision>=1),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  attempt_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  codec_version TEXT NOT NULL,
  token_bound_revision TEXT NOT NULL,
  dialect TEXT NOT NULL CHECK(dialect IN ('openai','anthropic','openai_responses','google_gemini')),
  model_id TEXT NOT NULL,
  streaming INTEGER NOT NULL CHECK(streaming IN (0,1)),
  input_reservation INTEGER NOT NULL CHECK(input_reservation>=1),
  output_reservation INTEGER NOT NULL CHECK(output_reservation BETWEEN 64 AND 4096),
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens BETWEEN 0 AND 1000000000),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens BETWEEN 0 AND 1000000000),
  tool_calls INTEGER NOT NULL DEFAULT 0 CHECK(tool_calls BETWEEN 0 AND 256),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','completed','failed','outcome_unknown')),
  reason_code TEXT,
  evidence_receipt_ids_json TEXT NOT NULL CHECK(json_valid(evidence_receipt_ids_json) AND length(evidence_receipt_ids_json)<=8192),
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  dispatched_at TEXT,
  finished_at TEXT,
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(account_id,profile_id) REFERENCES ai_gateway_profiles(account_id,id) ON DELETE RESTRICT,
  CHECK(state!='completed' OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK(state NOT IN ('reserved','dispatched') OR finished_at IS NULL)
) STRICT;
INSERT INTO research_agent_model_steps_next(run_id,step_id,account_id,profile_id,profile_revision,credential_revision,approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,output_reservation,input_tokens,output_tokens,tool_calls,state,reason_code,evidence_receipt_ids_json,started_at,deadline_at,dispatched_at,finished_at) SELECT run_id,step_id,account_id,profile_id,profile_revision,credential_revision,approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,output_reservation,input_tokens,output_tokens,tool_calls,state,reason_code,evidence_receipt_ids_json,started_at,deadline_at,dispatched_at,finished_at FROM research_agent_model_steps;
DROP TABLE research_agent_model_steps;
ALTER TABLE research_agent_model_steps_next RENAME TO research_agent_model_steps;

CREATE INDEX research_agent_model_steps_daily ON research_agent_model_steps(account_id,profile_id,started_at);
CREATE INDEX research_agent_model_steps_budget ON research_agent_model_steps(account_id,run_id,state);
CREATE UNIQUE INDEX research_agent_model_steps_one_pending ON research_agent_model_steps(run_id) WHERE state IN ('reserved','dispatched');

CREATE TRIGGER research_agent_model_step_identity BEFORE UPDATE OF run_id,step_id,account_id,profile_id,profile_revision,credential_revision,
  approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,
  output_reservation,evidence_receipt_ids_json,started_at,deadline_at ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step identity is immutable'); END;
CREATE TRIGGER research_agent_model_step_terminal BEFORE UPDATE ON research_agent_model_steps
WHEN OLD.state NOT IN ('reserved','dispatched')
BEGIN SELECT RAISE(ABORT,'research model step outcome is immutable'); END;
CREATE TRIGGER research_agent_model_step_retain BEFORE DELETE ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step admission is retained'); END;
