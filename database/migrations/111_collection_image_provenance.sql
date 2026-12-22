-- A position in a digitized copy is independent of PDF pagination and the scholar's prose.
ALTER TABLE research_project_evidence ADD COLUMN collection_image_json TEXT
  CHECK (collection_image_json IS NULL OR (
    json_valid(collection_image_json) AND json_type(collection_image_json) = 'object'
    AND length(collection_image_json) <= 4096 AND project_source_id IS NOT NULL
    AND library_id IS NULL AND file_id IS NULL AND source_id IS NULL
    AND physical_page IS NULL AND locator IS NOT NULL AND evidence_kind = 'data_point'
    AND comparison_id IS NULL AND comparison_text_basis IS NULL
  ));

-- Reuse the evidence journal. File-backed excerpts remain outside this sync scope.
DROP TRIGGER sync_evidence_insert;
DROP TRIGGER sync_evidence_update;
DROP TRIGGER sync_evidence_delete;

CREATE TRIGGER sync_evidence_insert AFTER INSERT ON research_project_evidence
WHEN (NEW.project_source_id IS NULL OR NEW.collection_image_json IS NOT NULL)
  AND NEW.library_id IS NULL AND NEW.file_id IS NULL AND NEW.source_id IS NULL
  AND NEW.comparison_id IS NULL AND NEW.source_fingerprint IS NULL
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'evidence', NEW.id, NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_evidence_update AFTER UPDATE ON research_project_evidence
WHEN ((NEW.project_source_id IS NULL OR NEW.collection_image_json IS NOT NULL)
  AND NEW.library_id IS NULL AND NEW.file_id IS NULL AND NEW.source_id IS NULL
  AND NEW.comparison_id IS NULL AND NEW.source_fingerprint IS NULL)
  OR ((OLD.project_source_id IS NULL OR OLD.collection_image_json IS NOT NULL)
  AND OLD.library_id IS NULL AND OLD.file_id IS NULL AND OLD.source_id IS NULL
  AND OLD.comparison_id IS NULL AND OLD.source_fingerprint IS NULL)
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'evidence', NEW.id, NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_evidence_delete AFTER DELETE ON research_project_evidence
WHEN (OLD.project_source_id IS NULL OR OLD.collection_image_json IS NOT NULL)
  AND OLD.library_id IS NULL AND OLD.file_id IS NULL AND OLD.source_id IS NULL
  AND OLD.comparison_id IS NULL AND OLD.source_fingerprint IS NULL
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (OLD.account_id, 'evidence', OLD.id, OLD.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
