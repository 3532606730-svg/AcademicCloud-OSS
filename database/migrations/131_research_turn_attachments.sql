-- Active and paused runs retain their own attachment. Never join this table
-- into dialogue history, workspace search, public holdings or model prompts.
CREATE TABLE research_turn_attachments (
  run_id TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) > 0),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX research_attachment_account ON research_turn_attachments(account_id);
CREATE TRIGGER research_attachment_cleanup AFTER UPDATE OF status ON research_agent_runs
WHEN NEW.status IN ('completed','partial','failed','cancelled','expired')
BEGIN
  DELETE FROM research_turn_attachments WHERE run_id=NEW.id AND account_id=NEW.account_id;
END;
