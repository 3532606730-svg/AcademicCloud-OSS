PRAGMA foreign_keys = ON;

-- Diffs (including private OCR text) stay in account-private proposal storage.
-- Operational receipts/events carry identities, digests and resulting versions.
CREATE TABLE research_agent_proposals (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  operation TEXT NOT NULL CHECK(operation IN ('catalogue_patch','ocr_correction','ocr_retry')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  body_json TEXT NOT NULL CHECK(json_valid(body_json) AND length(body_json)<=262144),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  UNIQUE(run_id,tool_call_id),
  UNIQUE(id,account_id,run_id)
) STRICT;

CREATE TABLE research_agent_human_approvals (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','consumed','revoked')),
  operation_key TEXT,
  approved_at TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  FOREIGN KEY(proposal_id,account_id,run_id) REFERENCES research_agent_proposals(id,account_id,run_id) ON DELETE RESTRICT,
  CHECK((state='pending' AND operation_key IS NULL AND approved_at IS NULL) OR
        (state IN ('approved','consumed') AND operation_key IS NOT NULL AND approved_at IS NOT NULL) OR state='revoked'),
  CHECK((state='consumed' AND consumed_at IS NOT NULL) OR (state!='consumed' AND consumed_at IS NULL)),
  UNIQUE(account_id,operation_key),
  UNIQUE(id,account_id,run_id)
) STRICT;

CREATE TABLE research_agent_operation_receipts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  proposal_tool_call_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL UNIQUE,
  approval_id TEXT NOT NULL UNIQUE,
  operation_key TEXT NOT NULL,
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  operation TEXT NOT NULL CHECK(operation IN ('catalogue_patch','ocr_correction','ocr_retry')),
  target_json TEXT NOT NULL CHECK(json_valid(target_json) AND length(target_json)<=2048),
  before_sha256 TEXT NOT NULL CHECK(length(before_sha256)=64),
  after_sha256 TEXT NOT NULL CHECK(length(after_sha256)=64),
  outcome_json TEXT NOT NULL CHECK(json_valid(outcome_json) AND length(outcome_json)<=2048),
  committed_at TEXT NOT NULL,
  FOREIGN KEY(proposal_id,account_id,run_id) REFERENCES research_agent_proposals(id,account_id,run_id) ON DELETE RESTRICT,
  FOREIGN KEY(approval_id,account_id,run_id) REFERENCES research_agent_human_approvals(id,account_id,run_id) ON DELETE RESTRICT,
  UNIQUE(account_id,operation_key),
  UNIQUE(run_id,tool_call_id)
) STRICT;
CREATE INDEX research_agent_operations_run ON research_agent_operation_receipts(account_id,run_id);

CREATE TRIGGER research_agent_proposal_immutable BEFORE UPDATE ON research_agent_proposals
BEGIN SELECT RAISE(ABORT,'research proposal is immutable'); END;
CREATE TRIGGER research_agent_approval_identity_immutable
BEFORE UPDATE OF id,proposal_id,account_id,run_id,auth_revision,proposal_digest,expires_at ON research_agent_human_approvals
BEGIN SELECT RAISE(ABORT,'research approval identity is immutable'); END;
CREATE TRIGGER research_agent_approval_transition_guard BEFORE UPDATE ON research_agent_human_approvals
WHEN NOT (
  (OLD.state='pending' AND NEW.state='approved' AND NEW.operation_key IS NOT NULL AND NEW.approved_at IS NOT NULL AND NEW.consumed_at IS NULL) OR
  (OLD.state='pending' AND NEW.state='revoked' AND NEW.operation_key IS NULL AND NEW.approved_at IS NULL AND NEW.consumed_at IS NULL) OR
  (OLD.state='approved' AND NEW.state IN ('consumed','revoked') AND NEW.operation_key IS OLD.operation_key AND NEW.approved_at IS OLD.approved_at) OR
  (NEW.state=OLD.state AND NEW.operation_key IS OLD.operation_key AND NEW.approved_at IS OLD.approved_at AND NEW.consumed_at IS OLD.consumed_at)
)
BEGIN SELECT RAISE(ABORT,'research approval decision is immutable'); END;
CREATE TRIGGER research_agent_operation_receipt_immutable BEFORE UPDATE ON research_agent_operation_receipts
BEGIN SELECT RAISE(ABORT,'research operation receipt is immutable'); END;
