-- Explicit, cloud-authorized publication from an account-owned private project.
CREATE TABLE shared_project_briefs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE,
  owner_account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 240),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 4000),
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at TEXT NOT NULL,
  CHECK (id <> project_id),
  UNIQUE (id,owner_account_id),
  FOREIGN KEY (project_id,owner_account_id) REFERENCES research_projects(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id,source_id) REFERENCES document_sources(file_id,id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE shared_project_members (
  shared_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  member_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (shared_id,member_account_id),
  CHECK (member_account_id != owner_account_id),
  FOREIGN KEY (shared_id,owner_account_id) REFERENCES shared_project_briefs(id,owner_account_id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX shared_project_inbox ON shared_project_members(member_account_id,shared_id) WHERE revoked_at IS NULL;
CREATE TRIGGER shared_project_brief_identity BEFORE UPDATE OF id,project_id,owner_account_id ON shared_project_briefs
BEGIN SELECT RAISE(ABORT,'shared project identity is immutable'); END;

-- Restoring a private project never restores its former recipients.
CREATE TRIGGER shared_project_archive AFTER UPDATE OF archived_at,status ON research_projects
WHEN (NEW.archived_at IS NOT NULL OR NEW.status='archived') AND OLD.archived_at IS NULL AND OLD.status!='archived'
BEGIN
  UPDATE shared_project_members SET revoked_at=NEW.updated_at WHERE revoked_at IS NULL AND shared_id IN
    (SELECT id FROM shared_project_briefs WHERE project_id=NEW.id AND owner_account_id=NEW.account_id);
  UPDATE shared_project_briefs SET revision=revision+1,updated_at=NEW.updated_at WHERE project_id=NEW.id AND owner_account_id=NEW.account_id;
END;
