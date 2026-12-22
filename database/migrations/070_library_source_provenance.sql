-- Human review applies to a particular immutable generation in the Library.
CREATE TABLE library_provenance_reviews (
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  confidence TEXT NOT NULL CHECK (confidence IN ('unreviewed', 'provisional', 'verified_edition', 'contested', 'corrupted_scan')),
  edition_label TEXT NOT NULL CHECK (length(edition_label) <= 240),
  source_note TEXT NOT NULL CHECK (length(source_note) <= 1000),
  reviewed_by_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  reviewed_at TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (library_id, file_id, source_id),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK (confidence <> 'verified_edition' OR (length(trim(edition_label)) > 0 AND length(trim(source_note)) > 0))
) STRICT;

CREATE TRIGGER library_provenance_review_current_source
BEFORE INSERT ON library_provenance_reviews
WHEN NOT EXISTS (
  SELECT 1 FROM libraries l JOIN files f ON f.owner_domain_id = l.owner_domain_id
  JOIN document_current_sources current ON current.file_id = f.id
  WHERE l.id = NEW.library_id AND f.id = NEW.file_id AND f.state = 'active' AND current.source_id = NEW.source_id
)
BEGIN SELECT RAISE(ABORT, 'provenance review requires a current Library source'); END;

CREATE TRIGGER library_provenance_review_pin_immutable
BEFORE UPDATE OF library_id, file_id, source_id ON library_provenance_reviews
WHEN NEW.library_id != OLD.library_id OR NEW.file_id != OLD.file_id OR NEW.source_id != OLD.source_id
BEGIN SELECT RAISE(ABORT, 'provenance source identity is immutable'); END;

CREATE INDEX library_resource_relations_active_child ON library_resource_relations(library_id, child_file_id, id)
WHERE detached_at IS NULL;

INSERT INTO governance_audit_event_kinds (kind, target_type) VALUES ('libraries.provenance_review', 'library');
