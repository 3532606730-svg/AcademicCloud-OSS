-- Account-private usage approvals and bounded run receipts for AI actions.
-- No selection, instruction or reply text is stored. Additive: earlier runtimes ignore both tables.
CREATE TABLE ai_gateway_execution_approvals (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 64 AND 4096),
  daily_run_limit INTEGER NOT NULL CHECK (daily_run_limit BETWEEN 1 AND 500),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  approved_at TEXT NOT NULL CHECK (length(approved_at) > 0),
  revoked_at TEXT CHECK (revoked_at IS NULL OR length(revoked_at) > 0),
  PRIMARY KEY (account_id, profile_id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER ai_gateway_execution_approvals_identity BEFORE UPDATE ON ai_gateway_execution_approvals
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'AI usage approval identity is immutable and its revision only advances'); END;
CREATE TRIGGER ai_gateway_execution_approvals_retain BEFORE DELETE ON ai_gateway_execution_approvals
BEGIN SELECT RAISE(ABORT, 'AI usage approvals are revoked, not deleted'); END;

-- The user's own instructions for reader actions. Private configuration, archived rather than deleted.
CREATE TABLE ai_gateway_presets (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  instruction TEXT NOT NULL CHECK (length(instruction) BETWEEN 1 AND 4000),
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  PRIMARY KEY (account_id, id)
) STRICT;
CREATE TRIGGER ai_gateway_presets_identity BEFORE UPDATE ON ai_gateway_presets
WHEN NEW.account_id != OLD.account_id OR NEW.id != OLD.id OR NEW.created_at != OLD.created_at OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'AI preset identity is immutable and its revision only advances'); END;
CREATE TRIGGER ai_gateway_presets_retain BEFORE DELETE ON ai_gateway_presets
BEGIN SELECT RAISE(ABORT, 'AI presets are archived, not deleted'); END;
CREATE TRIGGER ai_gateway_presets_limit BEFORE INSERT ON ai_gateway_presets
WHEN (SELECT count(*) FROM ai_gateway_presets WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI preset limit reached'); END;

CREATE TABLE ai_gateway_execution_runs (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  action TEXT NOT NULL CHECK (action IN ('translate', 'explain', 'summarize', 'preset', 'ask', 'ask_library', 'research')),
  preset_id TEXT,
  preset_revision INTEGER CHECK (preset_revision BETWEEN 1 AND 9007199254740990),
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation', 'ocr', 'vision', 'embedding', 'reranking')),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 64 AND 4096),
  input_chars INTEGER NOT NULL CHECK (input_chars BETWEEN 1 AND 16000 AND (action IN ('ask', 'ask_library') OR input_chars <= 8000)),
  streamed INTEGER NOT NULL CHECK (streamed IN (0, 1)),
  started_at TEXT NOT NULL CHECK (length(started_at) > 0),
  deadline_at TEXT NOT NULL CHECK (deadline_at > started_at),
  finished_at TEXT CHECK (finished_at IS NULL OR finished_at >= started_at),
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'cancelled', 'failed', 'interrupted')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'incomplete_output', 'refused',
    'interrupted', 'source_changed')),
  finish TEXT CHECK (finish IN ('stop', 'length')),
  input_tokens INTEGER CHECK (input_tokens BETWEEN 0 AND 9007199254740990),
  output_tokens INTEGER CHECK (output_tokens BETWEEN 0 AND 9007199254740990),
  output_chars INTEGER CHECK (output_chars BETWEEN 0 AND 1000000),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, preset_id) REFERENCES ai_gateway_presets(account_id, id) ON DELETE RESTRICT,
  CHECK ((action = 'preset') = (preset_id IS NOT NULL AND preset_revision IS NOT NULL)),
  CHECK (preset_id IS NOT NULL OR preset_revision IS NULL),
  CHECK (action NOT IN ('ask', 'ask_library', 'research') OR (preset_id IS NULL AND preset_revision IS NULL)),
  CHECK ((state = 'pending' AND finished_at IS NULL AND reason_code IS NULL AND finish IS NULL)
    OR (state = 'completed' AND finished_at IS NOT NULL AND reason_code IS NULL AND finish IS NOT NULL)
    OR (state IN ('cancelled', 'failed', 'interrupted') AND finished_at IS NOT NULL AND reason_code IS NOT NULL AND finish IS NULL))
) STRICT;
CREATE INDEX ai_gateway_execution_runs_account ON ai_gateway_execution_runs(account_id, started_at DESC, id DESC);
CREATE INDEX ai_gateway_execution_runs_profile ON ai_gateway_execution_runs(account_id, profile_id, started_at);
CREATE INDEX ai_gateway_execution_runs_deadline ON ai_gateway_execution_runs(state, deadline_at);
CREATE TRIGGER ai_gateway_execution_runs_identity BEFORE UPDATE ON ai_gateway_execution_runs
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.profile_revision != OLD.profile_revision
  OR NEW.credential_revision != OLD.credential_revision OR NEW.adapter_version != OLD.adapter_version OR NEW.model_id != OLD.model_id
  OR NEW.action != OLD.action OR NEW.preset_id IS NOT OLD.preset_id OR NEW.preset_revision IS NOT OLD.preset_revision
  OR NEW.role != OLD.role OR NEW.max_output_tokens != OLD.max_output_tokens OR NEW.input_chars != OLD.input_chars
  OR NEW.streamed != OLD.streamed OR NEW.started_at != OLD.started_at OR NEW.deadline_at != OLD.deadline_at
BEGIN SELECT RAISE(ABORT, 'AI run scope is immutable'); END;
CREATE TRIGGER ai_gateway_execution_runs_terminal BEFORE UPDATE ON ai_gateway_execution_runs
WHEN OLD.state != 'pending'
BEGIN SELECT RAISE(ABORT, 'AI run receipts cannot be replayed'); END;
CREATE TRIGGER ai_gateway_execution_runs_pending_retain BEFORE DELETE ON ai_gateway_execution_runs
WHEN OLD.state = 'pending'
BEGIN SELECT RAISE(ABORT, 'Pending AI runs cannot be pruned'); END;
CREATE TRIGGER ai_gateway_execution_runs_limit BEFORE INSERT ON ai_gateway_execution_runs
WHEN (SELECT count(*) FROM ai_gateway_execution_runs WHERE account_id = NEW.account_id) >= 10000
BEGIN SELECT RAISE(ABORT, 'AI run history limit reached'); END;
