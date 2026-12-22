-- Each directly shared manuscript has one active collaborative edition and its own grants.
-- The preserving rebuild leaves existing revisions and suggestions referencing the original table name.
CREATE TABLE shared_manuscript_editions_next (
  id TEXT PRIMARY KEY,
  shared_id TEXT,
  owner_account_id TEXT NOT NULL,
  source_manuscript_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 300),
  document_json TEXT NOT NULL CHECK(json_valid(document_json) AND length(document_json) <= 8388608),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(shared_id, owner_account_id) REFERENCES shared_project_briefs(id, owner_account_id) ON DELETE RESTRICT,
  FOREIGN KEY(source_manuscript_id, owner_account_id) REFERENCES research_manuscripts(id, account_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO shared_manuscript_editions_next
  (id, shared_id, owner_account_id, source_manuscript_id, title, document_json, revision, status, created_at, updated_at)
SELECT id, shared_id, owner_account_id, source_manuscript_id, title, document_json, revision, status, created_at, updated_at
FROM shared_manuscript_editions;
DROP TABLE shared_manuscript_editions;
ALTER TABLE shared_manuscript_editions_next RENAME TO shared_manuscript_editions;

CREATE INDEX idx_shared_manuscript_editions_share
  ON shared_manuscript_editions(shared_id, status, updated_at DESC);
CREATE UNIQUE INDEX active_direct_manuscript_edition
  ON shared_manuscript_editions(source_manuscript_id, owner_account_id) WHERE shared_id IS NULL AND status = 'active';

CREATE TABLE shared_manuscript_members (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES shared_manuscript_editions(id) ON DELETE RESTRICT,
  member_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  permission TEXT NOT NULL CHECK(permission IN ('view', 'comment', 'edit')),
  granted_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;

CREATE UNIQUE INDEX active_direct_manuscript_member
  ON shared_manuscript_members(edition_id, member_account_id) WHERE revoked_at IS NULL;

CREATE INDEX shared_manuscript_members_inbox
  ON shared_manuscript_members(member_account_id, edition_id) WHERE revoked_at IS NULL;

CREATE TRIGGER validate_direct_manuscript_member BEFORE INSERT ON shared_manuscript_members
WHEN NOT EXISTS (SELECT 1 FROM shared_manuscript_editions e
  WHERE e.id = NEW.edition_id AND e.shared_id IS NULL AND e.status = 'active' AND e.owner_account_id != NEW.member_account_id)
BEGIN SELECT RAISE(ABORT, 'invalid direct manuscript grant'); END;

-- Restoring a project or account must not reopen an old invitation.
CREATE TRIGGER revoke_direct_manuscripts_on_project_archive AFTER UPDATE OF archived_at, status ON research_projects
WHEN NEW.archived_at IS NOT NULL OR NEW.status = 'archived' BEGIN
  UPDATE shared_manuscript_editions SET status = 'revoked', updated_at = NEW.updated_at
  WHERE shared_id IS NULL AND owner_account_id = NEW.account_id AND status = 'active'
    AND source_manuscript_id IN (SELECT id FROM research_manuscripts WHERE project_id = NEW.id AND account_id = NEW.account_id);
END;

CREATE TRIGGER close_direct_manuscript_grants AFTER UPDATE OF status ON shared_manuscript_editions
WHEN NEW.shared_id IS NULL AND NEW.status != 'active' BEGIN
  UPDATE shared_manuscript_members SET revoked_at = NEW.updated_at WHERE edition_id = NEW.id AND revoked_at IS NULL;
END;

CREATE TRIGGER revoke_direct_manuscripts_on_account_disable AFTER UPDATE OF state, archived_at ON accounts
WHEN NEW.state != 'active' OR NEW.archived_at IS NOT NULL BEGIN
  UPDATE shared_manuscript_editions SET status = 'revoked', updated_at = CURRENT_TIMESTAMP
  WHERE shared_id IS NULL AND owner_account_id = NEW.id AND status = 'active';
  UPDATE shared_manuscript_members SET revoked_at = CURRENT_TIMESTAMP
  WHERE member_account_id = NEW.id AND revoked_at IS NULL;
END;
