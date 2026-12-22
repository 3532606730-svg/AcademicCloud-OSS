-- ADR-069. Private codec state is separate from model events, public output,
-- tool arguments, operation receipts and audits. A handle is never authority.
CREATE TABLE research_agent_native_continuity (
  handle TEXT PRIMARY KEY CHECK(length(handle)=36),
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  call_id TEXT NOT NULL CHECK(length(call_id) BETWEEN 1 AND 128),
  binding_digest TEXT NOT NULL CHECK(length(binding_digest)=64),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64),
  history_revision INTEGER NOT NULL CHECK(history_revision BETWEEN 1 AND 9007199254740991),
  history_position INTEGER NOT NULL CHECK(history_position BETWEEN 0 AND 63),
  history_digest TEXT NOT NULL CHECK(length(history_digest)=64),
  native_state TEXT NOT NULL CHECK(json_valid(native_state) AND json_type(native_state)='array' AND length(CAST(native_state AS BLOB)) BETWEEN 2 AND 65536),
  UNIQUE(run_id,step_id),
  UNIQUE(run_id,call_id),
  UNIQUE(run_id,history_position),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_step_outputs(run_id,step_id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER research_agent_native_continuity_origin BEFORE INSERT ON research_agent_native_continuity
WHEN NOT EXISTS (
  SELECT 1 FROM research_agent_model_steps AS step
  JOIN research_agent_model_step_outputs AS output USING(run_id,step_id,account_id)
  WHERE step.run_id=NEW.run_id AND step.step_id=NEW.step_id AND step.account_id=NEW.account_id AND step.state='completed'
    AND step.dialect IN ('google_gemini','openai_responses')
)
BEGIN SELECT RAISE(ABORT,'research native continuity requires completed origin'); END;

CREATE TRIGGER research_agent_native_continuity_bound BEFORE INSERT ON research_agent_native_continuity
WHEN (SELECT coalesce(sum(length(CAST(native_state AS BLOB))),0) FROM research_agent_native_continuity WHERE run_id=NEW.run_id)
  + length(CAST(NEW.native_state AS BLOB)) > 262144
BEGIN SELECT RAISE(ABORT,'research native continuity limit reached'); END;

CREATE TRIGGER research_agent_native_continuity_immutable BEFORE UPDATE ON research_agent_native_continuity
BEGIN SELECT RAISE(ABORT,'research native continuity is immutable'); END;
