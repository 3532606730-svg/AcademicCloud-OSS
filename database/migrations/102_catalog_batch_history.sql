CREATE TABLE catalog_batch_changes (
  change_id INTEGER PRIMARY KEY,
  batch_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES accounts(id),
  library_id TEXT NOT NULL REFERENCES libraries(id),
  domain_id TEXT NOT NULL REFERENCES ownership_domains(id),
  resource_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  before_json TEXT NOT NULL CHECK (json_valid(before_json)),
  before_version TEXT NOT NULL,
  after_version TEXT NOT NULL,
  after_name TEXT NOT NULL,
  fields_json TEXT NOT NULL CHECK (json_valid(fields_json)),
  applied_at TEXT NOT NULL,
  undo_state TEXT NOT NULL DEFAULT 'applied' CHECK (undo_state IN ('applied','restoring','undone')),
  undone_at TEXT,
  UNIQUE(actor_id, library_id, batch_id, resource_id)
);
CREATE INDEX catalog_batch_changes_history ON catalog_batch_changes(actor_id, library_id, change_id DESC);
CREATE INDEX catalog_batch_changes_restoring ON catalog_batch_changes(domain_id, record_id) WHERE undo_state = 'restoring';

-- An uncatalogued record must return to its original absence. Only its own
-- guarded undo transaction opens this exception, after checking the post-image.
DROP TRIGGER scholarly_record_metadata_no_delete;
CREATE TRIGGER scholarly_record_metadata_no_delete BEFORE DELETE ON scholarly_record_metadata
WHEN NOT EXISTS (SELECT 1 FROM catalog_batch_changes WHERE domain_id = OLD.owner_domain_id
  AND record_id = OLD.record_id AND undo_state = 'restoring' AND json_type(before_json, '$.metadata') = 'null')
BEGIN SELECT RAISE(ABORT, 'canonical metadata is retained'); END;
DROP TRIGGER scholarly_bibliographic_profiles_no_delete;
CREATE TRIGGER scholarly_bibliographic_profiles_no_delete BEFORE DELETE ON scholarly_bibliographic_profiles
WHEN NOT EXISTS (SELECT 1 FROM catalog_batch_changes WHERE domain_id = OLD.owner_domain_id
  AND record_id = OLD.record_id AND undo_state = 'restoring' AND json_type(before_json, '$.bibliography') = 'null')
BEGIN SELECT RAISE(ABORT, 'bibliographic profile is retained'); END;
