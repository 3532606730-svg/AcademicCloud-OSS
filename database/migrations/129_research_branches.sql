-- Up to eight independent readings of one question may wait for their replies together, from a model on the device or an online one.
-- Every request still holds its own tokens and money before it is sent. Existing rows keep their lane and their accounting.
ALTER TABLE research_agent_model_steps ADD COLUMN research_branch INTEGER NOT NULL DEFAULT 0
  CHECK (research_branch BETWEEN 0 AND 8);
DROP INDEX research_agent_model_steps_one_pending;
CREATE UNIQUE INDEX research_agent_model_steps_one_pending ON research_agent_model_steps(run_id, local_branch, research_branch)
  WHERE state IN ('reserved','dispatched');
CREATE TRIGGER research_agent_branch_identity BEFORE UPDATE OF research_branch ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research branch is immutable'); END;
DROP TRIGGER research_agent_local_branch_guard;
CREATE TRIGGER research_agent_branch_guard BEFORE INSERT ON research_agent_model_steps
WHEN NEW.state IN ('reserved','dispatched') AND EXISTS (
  SELECT 1 FROM research_agent_model_steps s WHERE s.run_id = NEW.run_id AND s.state IN ('reserved','dispatched')
    AND (NEW.local_branch + NEW.research_branch = 0 OR s.local_branch + s.research_branch = 0
      OR s.lease_epoch <> NEW.lease_epoch OR s.profile_id <> NEW.profile_id))
BEGIN SELECT RAISE(ABORT,'research step already pending'); END;
