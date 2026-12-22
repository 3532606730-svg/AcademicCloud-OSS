-- One foreground request or up to three keyless local reads under a single lease.
-- Existing rows and their accounting are unchanged. Legacy requests default to lane zero.
ALTER TABLE research_agent_model_steps ADD COLUMN local_branch INTEGER NOT NULL DEFAULT 0
  CHECK (local_branch BETWEEN 0 AND 3 AND (local_branch = 0 OR (credential_revision = 0 AND dialect = 'openai')));
DROP INDEX research_agent_model_steps_one_pending;
CREATE UNIQUE INDEX research_agent_model_steps_one_pending ON research_agent_model_steps(run_id, local_branch)
  WHERE state IN ('reserved','dispatched');
CREATE TRIGGER research_agent_local_branch_identity BEFORE UPDATE OF local_branch ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research branch is immutable'); END;
CREATE TRIGGER research_agent_local_branch_guard BEFORE INSERT ON research_agent_model_steps
WHEN NEW.state IN ('reserved','dispatched') AND EXISTS (
  SELECT 1 FROM research_agent_model_steps s WHERE s.run_id = NEW.run_id AND s.state IN ('reserved','dispatched')
    AND (NEW.local_branch = 0 OR s.local_branch = 0 OR s.lease_epoch <> NEW.lease_epoch OR s.profile_id <> NEW.profile_id))
BEGIN SELECT RAISE(ABORT,'research step already pending'); END;
