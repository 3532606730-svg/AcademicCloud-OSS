-- One explicitly published paragraph per named pair and shared project.
CREATE TABLE shared_manuscript_passages (
  id TEXT PRIMARY KEY, shared_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, reader_account_id TEXT NOT NULL,
  project_source_id TEXT NOT NULL REFERENCES research_project_sources(id), file_id TEXT NOT NULL, source_id TEXT NOT NULL,
  manuscript_id TEXT NOT NULL, manuscript_revision INTEGER NOT NULL CHECK(manuscript_revision>0), block_id TEXT NOT NULL, source_hash TEXT NOT NULL CHECK(length(source_hash)=64),
  publish_request TEXT NOT NULL, created_at TEXT NOT NULL, closed_at TEXT,
  FOREIGN KEY(shared_id,owner_account_id) REFERENCES shared_project_briefs(id,owner_account_id),
  FOREIGN KEY(shared_id,reader_account_id) REFERENCES shared_project_members(shared_id,member_account_id),
  FOREIGN KEY(manuscript_id,owner_account_id) REFERENCES research_manuscripts(id,account_id),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id),
  UNIQUE(owner_account_id,publish_request)
) STRICT;
CREATE UNIQUE INDEX current_shared_passage ON shared_manuscript_passages(shared_id,reader_account_id) WHERE closed_at IS NULL;
CREATE INDEX shared_passage_source ON shared_manuscript_passages(project_source_id) WHERE closed_at IS NULL;
CREATE TABLE shared_passage_versions (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, passage_id TEXT NOT NULL REFERENCES shared_manuscript_passages(id),
  author_id TEXT NOT NULL REFERENCES accounts(id), request_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL CHECK(base_revision>=0), revision INTEGER CHECK(revision=base_revision+1),
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 4000), created_at TEXT NOT NULL,
  restored_id TEXT, merged_id TEXT, UNIQUE(passage_id,id),
  FOREIGN KEY(passage_id,restored_id) REFERENCES shared_passage_versions(passage_id,id),
  FOREIGN KEY(passage_id,merged_id) REFERENCES shared_passage_versions(passage_id,id),
  UNIQUE(passage_id,revision), UNIQUE(author_id,request_id)
) STRICT;
CREATE INDEX shared_passage_history ON shared_passage_versions(passage_id,seq DESC);
CREATE UNIQUE INDEX shared_passage_accepted_merge ON shared_passage_versions(passage_id,merged_id) WHERE merged_id IS NOT NULL AND revision IS NOT NULL;
CREATE TRIGGER immutable_shared_passage_version BEFORE UPDATE ON shared_passage_versions
BEGIN SELECT RAISE(ABORT,'shared passage history is immutable'); END;
CREATE TRIGGER retain_shared_passage_version BEFORE DELETE ON shared_passage_versions
BEGIN SELECT RAISE(ABORT,'shared passage history is immutable'); END;
CREATE TRIGGER retain_shared_passage_withdrawal BEFORE UPDATE OF closed_at ON shared_manuscript_passages
WHEN OLD.closed_at IS NOT NULL AND NEW.closed_at IS NOT OLD.closed_at
BEGIN SELECT RAISE(ABORT,'closed passage cannot be reopened'); END;
CREATE TRIGGER shared_passage_author BEFORE INSERT ON shared_passage_versions WHEN NOT EXISTS
  (SELECT 1 FROM shared_manuscript_passages WHERE id=NEW.passage_id AND closed_at IS NULL AND NEW.author_id IN(owner_account_id,reader_account_id))
BEGIN SELECT RAISE(ABORT,'inactive passage author'); END;
CREATE TRIGGER close_shared_passages_on_manuscript_archive AFTER UPDATE OF archived_at ON research_manuscripts
WHEN OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL BEGIN
  UPDATE shared_manuscript_passages SET closed_at=NEW.archived_at WHERE manuscript_id=NEW.id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_passages_on_membership_revocation AFTER UPDATE OF revoked_at ON shared_project_members
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE shared_manuscript_passages SET closed_at=NEW.revoked_at
  WHERE shared_id=NEW.shared_id AND reader_account_id=NEW.member_account_id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_passages_on_material_change AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_manuscript_passages SET closed_at=NEW.updated_at WHERE shared_id=NEW.id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_passages_on_library_revocation AFTER DELETE ON library_memberships BEGIN
  UPDATE shared_manuscript_passages SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE closed_at IS NULL AND (owner_account_id=OLD.account_id OR reader_account_id=OLD.account_id)
    AND shared_id IN (SELECT id FROM shared_project_briefs WHERE library_id=OLD.library_id);
END;
CREATE TRIGGER close_shared_passages_on_generation_change AFTER UPDATE OF source_id ON document_current_sources
WHEN OLD.source_id!=NEW.source_id BEGIN
  UPDATE shared_manuscript_passages SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE file_id=OLD.file_id AND source_id=OLD.source_id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_passages_on_source_archive AFTER UPDATE OF archived_at ON research_project_sources
WHEN NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL BEGIN
  UPDATE shared_manuscript_passages SET closed_at=NEW.archived_at WHERE project_source_id=NEW.id AND closed_at IS NULL;
END;
