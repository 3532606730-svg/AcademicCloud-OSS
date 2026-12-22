-- Explicit assignments between the two participants on a currently shared edition.
CREATE TABLE shared_project_tasks (
  id TEXT PRIMARY KEY, shared_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, reader_account_id TEXT NOT NULL,
  project_source_id TEXT NOT NULL REFERENCES research_project_sources(id), file_id TEXT NOT NULL, source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK(physical_page BETWEEN 1 AND 1000000), title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  author_id TEXT NOT NULL CHECK(author_id IN(owner_account_id,reader_account_id)), request_id TEXT NOT NULL,
  initial_assignee TEXT CHECK(initial_assignee IN(owner_account_id,reader_account_id)), assignee_id TEXT CHECK(assignee_id IN(owner_account_id,reader_account_id)),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 3), created_at TEXT NOT NULL, completed_at TEXT, closed_at TEXT,
  CHECK(completed_at IS NULL OR assignee_id IS NOT NULL), UNIQUE(author_id,request_id),
  FOREIGN KEY(shared_id,owner_account_id) REFERENCES shared_project_briefs(id,owner_account_id),
  FOREIGN KEY(shared_id,reader_account_id) REFERENCES shared_project_members(shared_id,member_account_id),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;
CREATE INDEX named_tasks_by_material ON shared_project_tasks(shared_id,reader_account_id,project_source_id) WHERE closed_at IS NULL;
CREATE INDEX named_tasks_by_source ON shared_project_tasks(file_id,source_id) WHERE closed_at IS NULL;
CREATE TRIGGER close_tasks_on_named_revocation AFTER UPDATE OF revoked_at ON shared_project_members
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE shared_project_tasks SET closed_at=NEW.revoked_at WHERE shared_id=NEW.shared_id AND reader_account_id=NEW.member_account_id AND closed_at IS NULL;
END;
CREATE TRIGGER close_tasks_on_material_change AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_project_tasks SET closed_at=NEW.updated_at WHERE shared_id=NEW.id AND closed_at IS NULL;
END;
CREATE TRIGGER close_tasks_on_library_revocation AFTER DELETE ON library_memberships BEGIN
  UPDATE shared_project_tasks SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE closed_at IS NULL AND (owner_account_id=OLD.account_id OR reader_account_id=OLD.account_id)
    AND shared_id IN (SELECT id FROM shared_project_briefs WHERE library_id=OLD.library_id);
END;
CREATE TRIGGER close_tasks_on_source_change AFTER UPDATE OF source_id ON document_current_sources WHEN OLD.source_id!=NEW.source_id BEGIN
  UPDATE shared_project_tasks SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE file_id=OLD.file_id AND source_id=OLD.source_id AND closed_at IS NULL;
END;
CREATE TRIGGER close_tasks_on_source_archive AFTER UPDATE OF archived_at ON research_project_sources
WHEN NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL BEGIN
  UPDATE shared_project_tasks SET closed_at=NEW.archived_at WHERE project_source_id=NEW.id AND closed_at IS NULL;
END;
