-- Membership can start before a project has a Library attachment.
CREATE TABLE shared_project_briefs_next (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE,
  owner_account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 240),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 4000),
  library_id TEXT REFERENCES libraries(id) ON DELETE RESTRICT,
  file_id TEXT,
  source_id TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at TEXT NOT NULL,
  project_source_id TEXT REFERENCES research_project_sources(id) ON DELETE RESTRICT,
  CHECK (id <> project_id),
  CHECK ((library_id IS NULL AND file_id IS NULL AND source_id IS NULL AND project_source_id IS NULL)
      OR (library_id IS NOT NULL AND file_id IS NOT NULL AND source_id IS NOT NULL)),
  UNIQUE (id,owner_account_id),
  FOREIGN KEY (project_id,owner_account_id) REFERENCES research_projects(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id,source_id) REFERENCES document_sources(file_id,id) ON DELETE RESTRICT
) STRICT;

INSERT INTO shared_project_briefs_next
  (id,project_id,owner_account_id,title,description,library_id,file_id,source_id,revision,updated_at,project_source_id)
SELECT id,project_id,owner_account_id,title,description,library_id,file_id,source_id,revision,updated_at,project_source_id
FROM shared_project_briefs;
DROP TABLE shared_project_briefs;
ALTER TABLE shared_project_briefs_next RENAME TO shared_project_briefs;

CREATE TRIGGER shared_project_brief_identity BEFORE UPDATE OF id,project_id,owner_account_id ON shared_project_briefs
BEGIN SELECT RAISE(ABORT,'shared project identity is immutable'); END;

CREATE TRIGGER close_shared_pages_on_material_change AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_project_page_annotations SET closed_at=NEW.updated_at WHERE shared_id=NEW.id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_passages_on_material_change AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_manuscript_passages SET closed_at=NEW.updated_at WHERE shared_id=NEW.id AND closed_at IS NULL;
END;
CREATE TRIGGER close_shared_quotation_material AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_project_quotations SET closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),quotation=NULL
    WHERE closed_at IS NULL AND shared_id=NEW.id;
END;
CREATE TRIGGER close_tasks_on_material_change AFTER UPDATE OF project_source_id,file_id,source_id ON shared_project_briefs
WHEN OLD.project_source_id IS NOT NEW.project_source_id OR OLD.file_id IS NOT NEW.file_id OR OLD.source_id IS NOT NEW.source_id BEGIN
  UPDATE shared_project_tasks SET closed_at=NEW.updated_at WHERE shared_id=NEW.id AND closed_at IS NULL;
END;
