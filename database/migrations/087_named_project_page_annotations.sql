-- Explicit page correspondence on one published holding, between its owner and one named reader.
CREATE TABLE shared_project_page_annotations (
  id TEXT PRIMARY KEY,
  shared_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, reader_account_id TEXT NOT NULL,
  project_source_id TEXT NOT NULL REFERENCES research_project_sources(id),
  file_id TEXT NOT NULL, source_id TEXT NOT NULL, physical_page INTEGER NOT NULL CHECK(physical_page BETWEEN 1 AND 1000000),
  author_account_id TEXT NOT NULL CHECK(author_account_id IN (owner_account_id,reader_account_id)),
  request_id TEXT NOT NULL, parent_id TEXT,
  body TEXT, created_at TEXT NOT NULL, withdrawn_at TEXT, closed_at TEXT,
  CHECK((withdrawn_at IS NULL AND body IS NOT NULL AND length(body) BETWEEN 1 AND 2000) OR (withdrawn_at IS NOT NULL AND body IS NULL)),
  UNIQUE(author_account_id,request_id),
  FOREIGN KEY(shared_id,owner_account_id) REFERENCES shared_project_briefs(id,owner_account_id),
  FOREIGN KEY(shared_id,reader_account_id) REFERENCES shared_project_members(shared_id,member_account_id),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id),
  UNIQUE(id,shared_id,reader_account_id,project_source_id,source_id,physical_page),
  FOREIGN KEY(parent_id,shared_id,reader_account_id,project_source_id,source_id,physical_page)
    REFERENCES shared_project_page_annotations(id,shared_id,reader_account_id,project_source_id,source_id,physical_page)
) STRICT;
CREATE INDEX shared_page_discussion ON shared_project_page_annotations(shared_id,reader_account_id,project_source_id,physical_page)
  WHERE withdrawn_at IS NULL AND closed_at IS NULL;
CREATE INDEX shared_page_discussion_source ON shared_project_page_annotations(project_source_id) WHERE closed_at IS NULL;

CREATE TRIGGER close_shared_pages_on_membership_revocation AFTER UPDATE OF revoked_at ON shared_project_members
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE shared_project_page_annotations SET closed_at=NEW.revoked_at
  WHERE shared_id=NEW.shared_id AND reader_account_id=NEW.member_account_id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_pages_on_material_change AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_project_page_annotations SET closed_at=NEW.updated_at WHERE shared_id=NEW.id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_pages_on_library_revocation AFTER DELETE ON library_memberships BEGIN
  UPDATE shared_project_page_annotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE closed_at IS NULL AND (owner_account_id=OLD.account_id OR reader_account_id=OLD.account_id)
    AND shared_id IN (SELECT id FROM shared_project_briefs WHERE library_id=OLD.library_id);
END;
CREATE TRIGGER close_shared_pages_on_generation_change AFTER UPDATE OF source_id ON document_current_sources
WHEN OLD.source_id!=NEW.source_id BEGIN
  UPDATE shared_project_page_annotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE file_id=OLD.file_id AND source_id=OLD.source_id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_pages_on_source_archive AFTER UPDATE OF archived_at ON research_project_sources
WHEN NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL BEGIN
  UPDATE shared_project_page_annotations SET closed_at=NEW.archived_at WHERE project_source_id=NEW.id AND closed_at IS NULL;
END;
