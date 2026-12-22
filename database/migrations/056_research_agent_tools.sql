PRAGMA foreign_keys = ON;

-- Operational identity is text-free. Input/result JSON belongs to the same
-- account-private research plane as conversation history, never shared audit.
CREATE TABLE research_agent_tool_calls (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  registry_version TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_version TEXT NOT NULL,
  effect TEXT NOT NULL CHECK(effect IN ('read','propose','write')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','outcome_unknown')),
  reason_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY(run_id,call_id),
  UNIQUE(run_id,call_id,account_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;
CREATE TABLE research_agent_tool_private (
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json) AND length(input_json)<=262144),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND length(result_json)<=262144)),
  PRIMARY KEY(run_id,call_id),
  FOREIGN KEY(run_id,call_id,account_id) REFERENCES research_agent_tool_calls(run_id,call_id,account_id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER research_agent_tool_identity_immutable
BEFORE UPDATE OF run_id,account_id,call_id,registry_version,tool_name,tool_version,effect,request_digest,started_at ON research_agent_tool_calls
BEGIN SELECT RAISE(ABORT,'research tool call identity is immutable'); END;
CREATE TRIGGER research_agent_tool_input_immutable
BEFORE UPDATE OF run_id,call_id,account_id,input_json ON research_agent_tool_private
BEGIN SELECT RAISE(ABORT,'research tool input identity is immutable'); END;
CREATE TRIGGER research_agent_tool_result_immutable
BEFORE UPDATE OF result_json ON research_agent_tool_private WHEN OLD.result_json IS NOT NULL
BEGIN SELECT RAISE(ABORT,'research tool result is immutable'); END;
