-- One group links to an explicitly published project. Direct conversations retain their existing authority.
ALTER TABLE discussion_members ADD COLUMN grant_id TEXT;
ALTER TABLE discussion_members ADD COLUMN visible_after_seq INTEGER NOT NULL DEFAULT 0 CHECK(visible_after_seq>=0);
ALTER TABLE discussion_messages ADD COLUMN reply_to TEXT REFERENCES discussion_messages(id);
CREATE TABLE project_discussion_groups (
  discussion_id TEXT PRIMARY KEY REFERENCES member_discussions(id),
  shared_id TEXT NOT NULL, owner_id TEXT NOT NULL,
  FOREIGN KEY(shared_id,owner_id) REFERENCES shared_project_briefs(id,owner_account_id)
) STRICT;
CREATE INDEX project_discussion_lookup ON project_discussion_groups(shared_id);
CREATE TABLE project_discussion_invitations (
  id TEXT PRIMARY KEY, discussion_id TEXT NOT NULL REFERENCES project_discussion_groups(discussion_id),
  account_id TEXT NOT NULL REFERENCES accounts(id), request_id TEXT NOT NULL, invited_at TEXT NOT NULL,
  accepted_at TEXT, ended_at TEXT, UNIQUE(discussion_id,request_id)
) STRICT;
CREATE UNIQUE INDEX one_live_group_invitation ON project_discussion_invitations(discussion_id,account_id) WHERE ended_at IS NULL;
CREATE INDEX project_discussion_invitee ON project_discussion_invitations(account_id,discussion_id) WHERE ended_at IS NULL;
CREATE TRIGGER end_group_invitation_membership AFTER UPDATE OF ended_at ON project_discussion_invitations
WHEN OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL BEGIN
  UPDATE discussion_members SET left_at=NEW.ended_at WHERE discussion_id=NEW.discussion_id AND account_id=NEW.account_id AND grant_id=NEW.id AND left_at IS NULL;
END;
CREATE TRIGGER group_project_member_revoked AFTER UPDATE OF revoked_at ON shared_project_members
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE project_discussion_invitations SET ended_at=NEW.revoked_at WHERE account_id=NEW.member_account_id AND ended_at IS NULL AND discussion_id IN
    (SELECT discussion_id FROM project_discussion_groups WHERE shared_id=NEW.shared_id);
END;
CREATE TRIGGER close_project_discussion_for_archive AFTER UPDATE OF status,archived_at ON research_projects
WHEN NEW.status='archived' OR NEW.archived_at IS NOT NULL BEGIN
  UPDATE member_discussions SET closed_at=NEW.updated_at,closed_by=NEW.account_id WHERE closed_at IS NULL AND id IN
    (SELECT g.discussion_id FROM project_discussion_groups g JOIN shared_project_briefs s ON s.id=g.shared_id WHERE s.project_id=NEW.id);
END;
CREATE TRIGGER close_project_discussions_for_inactive_account AFTER UPDATE OF state,archived_at ON accounts
WHEN NEW.state<>'active' OR NEW.archived_at IS NOT NULL BEGIN
  UPDATE member_discussions SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),closed_by=NEW.id
    WHERE closed_at IS NULL AND id IN (SELECT discussion_id FROM project_discussion_groups WHERE owner_id=NEW.id);
  UPDATE project_discussion_invitations SET ended_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE account_id=NEW.id AND ended_at IS NULL;
END;
CREATE TRIGGER end_invitations_on_group_close AFTER UPDATE OF closed_at ON member_discussions
WHEN OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL BEGIN
  UPDATE project_discussion_invitations SET ended_at=NEW.closed_at WHERE discussion_id=NEW.id AND ended_at IS NULL;
END;
