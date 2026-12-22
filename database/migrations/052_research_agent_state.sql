PRAGMA foreign_keys = ON;

-- Private research state. Conversation/output/checkpoint text is deliberately
-- separate from text-free operational events and source-read receipts.
CREATE TABLE research_agent_conversations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  revision INTEGER NOT NULL CHECK(revision>=1),
  messages_json TEXT NOT NULL CHECK(json_valid(messages_json) AND length(messages_json)<=262144),
  objects_json TEXT NOT NULL CHECK(json_valid(objects_json) AND length(objects_json)<=131072),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;

CREATE TABLE research_agent_runs (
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
  last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_event_sequence BETWEEN 0 AND 2048),
  evidence_bytes INTEGER NOT NULL DEFAULT 0 CHECK(evidence_bytes>=0),
  operation_receipts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(operation_receipts_json)),
  pending_approvals_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(pending_approvals_json)),
  checkpoint_id TEXT,
  private_checkpoint_json TEXT CHECK(private_checkpoint_json IS NULL OR (json_valid(private_checkpoint_json) AND length(private_checkpoint_json)<=262144)),
  private_output TEXT NOT NULL DEFAULT '' CHECK(length(private_output)<=262144),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(conversation_id,account_id) REFERENCES research_agent_conversations(id,account_id) ON DELETE RESTRICT,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;
CREATE INDEX research_agent_runs_conversation ON research_agent_runs(account_id,conversation_id,status);

CREATE TABLE research_agent_output_chunks (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  offset_units INTEGER NOT NULL CHECK(offset_units>=0),
  length_units INTEGER NOT NULL CHECK(length_units>0),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  PRIMARY KEY(run_id,chunk_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER research_agent_output_chunk_immutable BEFORE UPDATE ON research_agent_output_chunks
BEGIN SELECT RAISE(ABORT,'research output chunk identity is immutable'); END;

CREATE TABLE research_agent_events (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 2048),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  type TEXT NOT NULL CHECK(type IN ('run_state','tool_state','evidence_state','approval_state')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json)<=8192),
  PRIMARY KEY(run_id,sequence),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_read_calls (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  receipt_count INTEGER NOT NULL CHECK(receipt_count BETWEEN 1 AND 32),
  PRIMARY KEY(run_id,tool_call_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER research_agent_read_call_immutable BEFORE UPDATE ON research_agent_read_calls
BEGIN SELECT RAISE(ABORT,'research read call identity is immutable'); END;

CREATE TABLE research_agent_source_reads (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  read_index INTEGER NOT NULL CHECK(read_index BETWEEN 0 AND 31),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  resource_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES scholarly_artifacts(id) ON DELETE RESTRICT,
  artifact_version_id TEXT NOT NULL REFERENCES scholarly_artifact_versions(id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK(visibility IN ('source_inherited','account_private')),
  origin_json TEXT NOT NULL CHECK(json_valid(origin_json) AND length(origin_json)<=2048),
  location_json TEXT NOT NULL CHECK(json_valid(location_json) AND length(location_json)<=4096),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  content_bytes INTEGER NOT NULL CHECK(content_bytes BETWEEN 0 AND 65536),
  issued_at TEXT NOT NULL,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(resource_id,source_id) REFERENCES document_sources(file_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,tool_call_id) REFERENCES research_agent_read_calls(run_id,tool_call_id) ON DELETE RESTRICT,
  UNIQUE(run_id,tool_call_id,read_index)
) STRICT;
CREATE INDEX research_agent_source_reads_actor ON research_agent_source_reads(account_id,run_id);

CREATE TRIGGER research_agent_run_identity_immutable
BEFORE UPDATE OF id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json ON research_agent_runs
BEGIN SELECT RAISE(ABORT,'research run identity is immutable'); END;
CREATE TRIGGER research_agent_source_read_immutable BEFORE UPDATE ON research_agent_source_reads
BEGIN SELECT RAISE(ABORT,'research source receipt is immutable'); END;
CREATE TRIGGER research_agent_event_immutable BEFORE UPDATE ON research_agent_events
BEGIN SELECT RAISE(ABORT,'research event is immutable'); END;
