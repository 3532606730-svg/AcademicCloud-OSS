PRAGMA foreign_keys = ON;

-- Each admitted model step consumes one account/profile daily request, including
-- reserved, rejected, cancelled and unknown outcomes. Never delete to refund it.
-- This operational ledger contains no prompts, source text, replies or keys.
CREATE TABLE research_agent_model_steps (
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
  dialect TEXT NOT NULL CHECK(dialect IN ('openai','anthropic')),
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
CREATE INDEX research_agent_model_steps_daily ON research_agent_model_steps(account_id,profile_id,started_at);
CREATE INDEX research_agent_model_steps_budget ON research_agent_model_steps(account_id,run_id,state);
CREATE UNIQUE INDEX research_agent_model_steps_one_pending ON research_agent_model_steps(run_id) WHERE state IN ('reserved','dispatched');

-- Model output is private conversation/checkpoint data, never an audit receipt.
CREATE TABLE research_agent_model_step_outputs (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  output_json TEXT NOT NULL CHECK(json_valid(output_json) AND length(output_json)<=262144),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_steps(run_id,step_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER research_agent_model_step_identity BEFORE UPDATE OF run_id,step_id,account_id,profile_id,profile_revision,credential_revision,
  approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,
  output_reservation,evidence_receipt_ids_json,started_at,deadline_at ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step identity is immutable'); END;
CREATE TRIGGER research_agent_model_step_terminal BEFORE UPDATE ON research_agent_model_steps
WHEN OLD.state NOT IN ('reserved','dispatched')
BEGIN SELECT RAISE(ABORT,'research model step outcome is immutable'); END;
CREATE TRIGGER research_agent_model_step_retain BEFORE DELETE ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step admission is retained'); END;
CREATE TRIGGER research_agent_model_step_output_immutable BEFORE UPDATE ON research_agent_model_step_outputs
BEGIN SELECT RAISE(ABORT,'research model output is immutable'); END;
