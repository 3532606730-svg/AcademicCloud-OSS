-- Only the named contributor's explicitly confirmed quotation leaves their private evidence card.
CREATE TABLE shared_project_quotations (
  id TEXT PRIMARY KEY, shared_id TEXT NOT NULL, owner_account_id TEXT NOT NULL, reader_account_id TEXT NOT NULL,
  project_source_id TEXT NOT NULL REFERENCES research_project_sources(id),
  contributor_source_id TEXT NOT NULL REFERENCES research_project_sources(id),
  file_id TEXT NOT NULL, source_id TEXT NOT NULL, physical_page INTEGER NOT NULL CHECK(physical_page BETWEEN 1 AND 1000000),
  author_account_id TEXT NOT NULL CHECK(author_account_id IN(owner_account_id,reader_account_id)),
  request_id TEXT NOT NULL, quotation TEXT, confirmed_at TEXT NOT NULL, closed_at TEXT,
  CHECK((closed_at IS NULL AND quotation IS NOT NULL AND length(quotation) BETWEEN 1 AND 4000) OR (closed_at IS NOT NULL AND quotation IS NULL)),
  UNIQUE(author_account_id,request_id),
  FOREIGN KEY(shared_id,owner_account_id) REFERENCES shared_project_briefs(id,owner_account_id),
  FOREIGN KEY(shared_id,reader_account_id) REFERENCES shared_project_members(shared_id,member_account_id),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;
CREATE INDEX shared_quotation_list ON shared_project_quotations(shared_id,reader_account_id,project_source_id) WHERE closed_at IS NULL;
CREATE TRIGGER closed_quotation_stays_closed BEFORE UPDATE ON shared_project_quotations WHEN OLD.closed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'withdrawn quotation cannot be reopened'); END;
CREATE TRIGGER close_shared_quotation_membership AFTER UPDATE OF revoked_at ON shared_project_members
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND shared_id=NEW.shared_id AND reader_account_id=NEW.member_account_id;
END;
CREATE TRIGGER close_shared_quotation_material AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND shared_id=NEW.id;
END;
CREATE TRIGGER close_shared_quotation_library AFTER DELETE ON library_memberships BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND (owner_account_id=OLD.account_id OR reader_account_id=OLD.account_id) AND shared_id IN (SELECT id FROM shared_project_briefs WHERE library_id=OLD.library_id);
END;
CREATE TRIGGER close_shared_quotation_generation AFTER UPDATE OF source_id ON document_current_sources
WHEN OLD.source_id!=NEW.source_id BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND file_id=OLD.file_id AND source_id=OLD.source_id;
END;
CREATE TRIGGER close_shared_quotation_generation_removed AFTER DELETE ON document_current_sources BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND file_id=OLD.file_id AND source_id=OLD.source_id;
END;
CREATE TRIGGER close_shared_quotation_link_change AFTER UPDATE OF project_id,account_id,library_id,file_id,source_id,kind ON research_project_sources
WHEN OLD.project_id IS NOT NEW.project_id OR OLD.account_id IS NOT NEW.account_id OR OLD.library_id IS NOT NEW.library_id OR
  OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id OR OLD.kind IS NOT NEW.kind BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND (project_source_id=NEW.id OR contributor_source_id=NEW.id);
END;
CREATE TRIGGER close_shared_quotation_file AFTER UPDATE OF state,owner_domain_id ON files
WHEN OLD.state='active' AND (NEW.state!='active' OR NEW.owner_domain_id!=OLD.owner_domain_id) BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND file_id=NEW.id;
END;
CREATE TRIGGER close_shared_quotation_account AFTER UPDATE OF state,archived_at ON accounts
WHEN NEW.state!='active' OR NEW.archived_at IS NOT NULL BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND (owner_account_id=NEW.id OR reader_account_id=NEW.id);
END;
CREATE TRIGGER close_shared_quotation_source AFTER UPDATE OF archived_at ON research_project_sources
WHEN OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND (project_source_id=NEW.id OR contributor_source_id=NEW.id);
END;
CREATE TRIGGER close_shared_quotation_project AFTER UPDATE OF archived_at,status ON research_projects
WHEN NEW.archived_at IS NOT NULL OR NEW.status='archived' BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND contributor_source_id IN (SELECT id FROM research_project_sources WHERE project_id=NEW.id AND account_id=NEW.account_id);
END;
