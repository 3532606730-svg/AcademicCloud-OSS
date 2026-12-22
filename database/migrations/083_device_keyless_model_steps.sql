-- Preserve historical cloud steps and record the actual zero revision of a keyless member-device provider.
CREATE TABLE research_agent_model_steps_next (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL CHECK(length(step_id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=1),
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=0),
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
  output_reservation INTEGER NOT NULL CHECK(output_reservation BETWEEN 1 AND 1048576),
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens BETWEEN 0 AND 1000000000),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens BETWEEN 0 AND 1000000000),
  tool_calls INTEGER NOT NULL DEFAULT 0 CHECK(tool_calls BETWEEN 0 AND 256),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','completed','failed','outcome_unknown')),
  reason_code TEXT,
  evidence_receipt_ids_json TEXT NOT NULL CHECK(json_valid(evidence_receipt_ids_json) AND length(evidence_receipt_ids_json)<=1048576),
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  dispatched_at TEXT,
  finished_at TEXT, provider_error_code TEXT
  CHECK (provider_error_code IS NULL OR (length(provider_error_code) BETWEEN 1 AND 64
    AND provider_error_code NOT GLOB '*[^a-z0-9_.]*')),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(account_id,profile_id) REFERENCES ai_gateway_profiles(account_id,id) ON DELETE RESTRICT,
  CHECK(state!='completed' OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK(state NOT IN ('reserved','dispatched') OR finished_at IS NULL)
) STRICT;
INSERT INTO research_agent_model_steps_next(run_id,step_id,account_id,profile_id,profile_revision,credential_revision,approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,output_reservation,input_tokens,output_tokens,tool_calls,state,reason_code,evidence_receipt_ids_json,started_at,deadline_at,dispatched_at,finished_at,provider_error_code) SELECT run_id,step_id,account_id,profile_id,profile_revision,credential_revision,approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,output_reservation,input_tokens,output_tokens,tool_calls,state,reason_code,evidence_receipt_ids_json,started_at,deadline_at,dispatched_at,finished_at,provider_error_code FROM research_agent_model_steps;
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

CREATE TRIGGER research_agent_model_step_keyless BEFORE INSERT ON research_agent_model_steps
WHEN NEW.credential_revision=0 AND NOT EXISTS (
  SELECT 1 FROM ai_gateway_profiles p WHERE p.account_id=NEW.account_id AND p.id=NEW.profile_id
    AND p.execution='member_device' AND p.enabled=1 AND p.archived_at IS NULL AND p.credential_revision=0
    AND p.revision=NEW.profile_revision AND p.model_id=NEW.model_id AND p.credential_status!='configured'
    AND p.base_url IN ('http://127.0.0.1:11434/v1','http://127.0.0.1:1234/v1') AND NEW.dialect='openai')
BEGIN SELECT RAISE(ABORT,'keyless device profile required'); END;
