-- Extend the existing per-account clock without invalidating negotiated cursors or receipts.
CREATE TEMP TABLE prior_sync_heads AS SELECT * FROM workstation_sync_versions;
DROP TABLE workstation_sync_versions;
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('project','memory','evidence','manuscript','page_note','highlight','reader_progress','project_source','collection','collection_item','translation')),
  entity_id TEXT NOT NULL, project_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(account_id,kind,entity_id), UNIQUE(account_id,version)
) STRICT;
INSERT INTO workstation_sync_versions SELECT * FROM prior_sync_heads;
DROP TABLE prior_sync_heads;
WITH tops AS (SELECT account_id,MAX(version) top FROM workstation_sync_versions GROUP BY account_id)
INSERT INTO workstation_sync_versions
SELECT t.account_id,'translation',t.id,t.id,COALESCE(tops.top,0)+ROW_NUMBER() OVER(PARTITION BY t.account_id ORDER BY t.id)
FROM document_translations t LEFT JOIN tops ON tops.account_id=t.account_id;

CREATE TRIGGER sync_translation_insert AFTER INSERT ON document_translations BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'translation',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_translation_update AFTER UPDATE ON document_translations BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'translation',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_translation_delete AFTER DELETE ON document_translations BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'translation',OLD.id,OLD.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE INDEX sync_translation_by_file ON document_translations(file_id) WHERE archived_at IS NULL;
CREATE INDEX sync_translation_by_membership ON document_translations(account_id,library_id) WHERE archived_at IS NULL;
CREATE INDEX sync_translation_by_project ON document_translations(account_id,project_id) WHERE archived_at IS NULL;
-- Authority changes must reappear in the delta even when the scholar did not edit the wording.
CREATE TRIGGER sync_translation_file AFTER UPDATE OF state,owner_domain_id,storage_provider,object_key,size_bytes,checksum_algorithm,checksum ON files
WHEN OLD.state IS NOT NEW.state OR OLD.owner_domain_id IS NOT NEW.owner_domain_id OR OLD.storage_provider IS NOT NEW.storage_provider
  OR OLD.object_key IS NOT NEW.object_key OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.checksum_algorithm IS NOT NEW.checksum_algorithm OR OLD.checksum IS NOT NEW.checksum
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.id; END;
CREATE TRIGGER sync_translation_artifact AFTER UPDATE OF attachment_state ON scholarly_artifacts WHEN OLD.attachment_state IS NOT NEW.attachment_state
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id IN (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id); END;
CREATE TRIGGER sync_translation_version_insert AFTER INSERT ON scholarly_artifact_versions
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.stored_file_id; END;
CREATE TRIGGER sync_translation_version_delete AFTER DELETE ON scholarly_artifact_versions
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id=OLD.stored_file_id; END;
CREATE TRIGGER sync_translation_current_insert AFTER INSERT ON document_current_sources
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.file_id; END;
CREATE TRIGGER sync_translation_current_update AFTER UPDATE ON document_current_sources
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.file_id; END;
CREATE TRIGGER sync_translation_current_delete AFTER DELETE ON document_current_sources
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND file_id=OLD.file_id; END;
CREATE TRIGGER sync_translation_member_insert AFTER INSERT ON library_memberships
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND account_id=NEW.account_id AND library_id=NEW.library_id; END;
CREATE TRIGGER sync_translation_member_delete AFTER DELETE ON library_memberships
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND account_id=OLD.account_id AND library_id=OLD.library_id; END;
CREATE TRIGGER sync_translation_project_visibility AFTER UPDATE OF archived_at,status ON research_projects
WHEN (OLD.archived_at IS NULL AND OLD.status <> 'archived') <> (NEW.archived_at IS NULL AND NEW.status <> 'archived')
BEGIN UPDATE document_translations SET revision=revision WHERE archived_at IS NULL AND account_id=NEW.account_id AND project_id=NEW.id; END;
