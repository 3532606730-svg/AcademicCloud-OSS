-- Explicit links between existing holdings; no artifact, file or source is moved.
INSERT INTO governance_audit_event_kinds (kind, target_type) VALUES
  ('libraries.relation_create', 'library'), ('libraries.relation_update', 'library');
CREATE TABLE library_resource_relations (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  parent_file_id TEXT NOT NULL,
  parent_source_id TEXT NOT NULL,
  child_file_id TEXT NOT NULL,
  child_source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('attachment', 'alternate_scan', 'edition', 'translation', 'transcription', 'version')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  detached_at TEXT CHECK (detached_at IS NULL OR length(detached_at) > 0),
  CHECK (parent_file_id != child_file_id),
  FOREIGN KEY (parent_file_id, parent_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (child_file_id, child_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX library_resource_relations_parent ON library_resource_relations(library_id, parent_file_id, id);
CREATE INDEX library_resource_relations_graph ON library_resource_relations(library_id, detached_at, parent_file_id, child_file_id);
CREATE UNIQUE INDEX library_resource_relations_active_unique ON library_resource_relations(
  library_id, parent_file_id, parent_source_id, child_file_id, child_source_id, kind
) WHERE detached_at IS NULL;
-- Pins and provenance cannot be rebound by an edit or a restored link.
CREATE TRIGGER library_resource_relations_identity_immutable
BEFORE UPDATE ON library_resource_relations
WHEN NEW.id != OLD.id OR NEW.library_id != OLD.library_id
  OR NEW.parent_file_id != OLD.parent_file_id OR NEW.parent_source_id != OLD.parent_source_id
  OR NEW.child_file_id != OLD.child_file_id OR NEW.child_source_id != OLD.child_source_id
  OR NEW.created_by_account_id != OLD.created_by_account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'resource relation identity is immutable'); END;
-- Existing file lifecycle changes remain independent; only new links are guarded.
CREATE TRIGGER library_resource_relations_domain_insert
BEFORE INSERT ON library_resource_relations
WHEN NOT EXISTS (
  SELECT 1 FROM libraries l JOIN files p ON p.owner_domain_id = l.owner_domain_id
    JOIN files c ON c.owner_domain_id = l.owner_domain_id
    JOIN document_current_sources ps ON ps.file_id = p.id AND ps.source_id = NEW.parent_source_id
    JOIN document_current_sources cs ON cs.file_id = c.id AND cs.source_id = NEW.child_source_id
  WHERE l.id = NEW.library_id AND p.id = NEW.parent_file_id AND c.id = NEW.child_file_id
    AND p.state = 'active' AND c.state = 'active'
)
BEGIN SELECT RAISE(ABORT, 'resource relation requires current Library files'); END;
