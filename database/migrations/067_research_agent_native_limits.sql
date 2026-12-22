-- Owner decision, 17 November 2026: models run at their native strength. Research-agent rows keep technical ceilings
-- for memory and runaway protection, not usage quotas. Exact preserving rebuild of five tables; every other column,
-- key, index and trigger is copied from Schema 66 unchanged.

-- research_agent_conversations
CREATE TABLE research_agent_conversations_next (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  revision INTEGER NOT NULL CHECK(revision>=1),
  messages_json TEXT NOT NULL CHECK(json_valid(messages_json) AND length(messages_json)<=16777216),
  objects_json TEXT NOT NULL CHECK(json_valid(objects_json) AND length(objects_json)<=131072),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;
INSERT INTO research_agent_conversations_next(id,account_id,request_id,request_digest,revision,messages_json,objects_json,created_at,updated_at) SELECT id,account_id,request_id,request_digest,revision,messages_json,objects_json,created_at,updated_at FROM research_agent_conversations;
DROP TABLE research_agent_conversations;
ALTER TABLE research_agent_conversations_next RENAME TO research_agent_conversations;

-- research_agent_runs
CREATE TABLE research_agent_runs_next (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json) AND length(envelope_json)<=262144),
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_input','waiting_approval','waiting_client','paused','completed','partial','failed','cancelled','expired')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=0),
  lease_expires_at TEXT,
  last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_event_sequence BETWEEN 0 AND 100000),
  evidence_bytes INTEGER NOT NULL DEFAULT 0 CHECK(evidence_bytes>=0),
  operation_receipts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(operation_receipts_json)),
  pending_approvals_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(pending_approvals_json)),
  checkpoint_id TEXT,
  private_checkpoint_json TEXT CHECK(private_checkpoint_json IS NULL OR (json_valid(private_checkpoint_json) AND length(private_checkpoint_json)<=16777216)),
  private_output TEXT NOT NULL DEFAULT '' CHECK(length(private_output)<=4194304),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(conversation_id,account_id) REFERENCES research_agent_conversations(id,account_id) ON DELETE RESTRICT,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;
INSERT INTO research_agent_runs_next(id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json,status,revision,lease_epoch,lease_expires_at,last_event_sequence,evidence_bytes,operation_receipts_json,pending_approvals_json,checkpoint_id,private_checkpoint_json,private_output,created_at,updated_at) SELECT id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json,status,revision,lease_epoch,lease_expires_at,last_event_sequence,evidence_bytes,operation_receipts_json,pending_approvals_json,checkpoint_id,private_checkpoint_json,private_output,created_at,updated_at FROM research_agent_runs;
DROP TABLE research_agent_runs;
ALTER TABLE research_agent_runs_next RENAME TO research_agent_runs;
CREATE INDEX research_agent_runs_conversation ON research_agent_runs(account_id,conversation_id,status);
CREATE TRIGGER research_agent_run_identity_immutable
BEFORE UPDATE OF id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json ON research_agent_runs
BEGIN SELECT RAISE(ABORT,'research run identity is immutable'); END;

-- research_agent_events
CREATE TABLE research_agent_events_next (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 100000),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  type TEXT NOT NULL CHECK(type IN ('run_state','tool_state','evidence_state','approval_state')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json)<=8192),
  PRIMARY KEY(run_id,sequence),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;
INSERT INTO research_agent_events_next(run_id,account_id,sequence,lease_epoch,type,payload_json) SELECT run_id,account_id,sequence,lease_epoch,type,payload_json FROM research_agent_events;
DROP TABLE research_agent_events;
ALTER TABLE research_agent_events_next RENAME TO research_agent_events;
CREATE TRIGGER research_agent_event_immutable BEFORE UPDATE ON research_agent_events
BEGIN SELECT RAISE(ABORT,'research event is immutable'); END;

-- research_agent_model_steps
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

-- research_agent_model_step_outputs
CREATE TABLE research_agent_model_step_outputs_next (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  output_json TEXT NOT NULL CHECK(json_valid(output_json) AND length(output_json)<=16777216),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_steps(run_id,step_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;
INSERT INTO research_agent_model_step_outputs_next(run_id,step_id,account_id,output_json) SELECT run_id,step_id,account_id,output_json FROM research_agent_model_step_outputs;
DROP TABLE research_agent_model_step_outputs;
ALTER TABLE research_agent_model_step_outputs_next RENAME TO research_agent_model_step_outputs;
CREATE TRIGGER research_agent_model_step_output_immutable BEFORE UPDATE ON research_agent_model_step_outputs
BEGIN SELECT RAISE(ABORT,'research model output is immutable'); END;
