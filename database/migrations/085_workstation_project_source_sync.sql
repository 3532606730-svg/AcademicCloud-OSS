-- Append project-source heads after existing cursor positions. Keep receipts and signing key.
ALTER TABLE research_project_sources ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1);
-- Devices retain a verified historical alias alongside the exact wire generation.
ALTER TABLE research_project_sources ADD COLUMN legacy_source_id TEXT;
CREATE TEMP TABLE prior_sync_heads AS SELECT * FROM workstation_sync_versions;
DROP TABLE workstation_sync_versions;
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('project','memory','evidence','manuscript','page_note','highlight','reader_progress','project_source')),
  entity_id TEXT NOT NULL, project_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(account_id,kind,entity_id), UNIQUE(account_id,version)
) STRICT;
INSERT INTO workstation_sync_versions SELECT * FROM prior_sync_heads;
DROP TABLE prior_sync_heads;
WITH tops AS (SELECT account_id,MAX(version) AS top FROM workstation_sync_versions GROUP BY account_id)
INSERT INTO workstation_sync_versions
SELECT s.account_id,'project_source',s.id,s.project_id,COALESCE(t.top,0) + ROW_NUMBER() OVER(PARTITION BY s.account_id ORDER BY s.id)
FROM research_project_sources s LEFT JOIN tops t ON t.account_id=s.account_id;

CREATE INDEX sync_project_source_file ON research_project_sources(file_id) WHERE file_id IS NOT NULL;
CREATE INDEX sync_project_source_membership ON research_project_sources(account_id,library_id) WHERE library_id IS NOT NULL;

CREATE TRIGGER sync_project_source_insert AFTER INSERT ON research_project_sources BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'project_source',NEW.id,NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_project_source_update AFTER UPDATE ON research_project_sources BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'project_source',NEW.id,NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_project_source_delete AFTER DELETE ON research_project_sources BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'project_source',OLD.id,OLD.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

-- Re-project live authority even when the private association did not change.
CREATE TRIGGER sync_project_source_file AFTER UPDATE OF state,owner_domain_id,storage_provider,object_key,size_bytes,checksum_algorithm,checksum ON files
WHEN OLD.state IS NOT NEW.state OR OLD.owner_domain_id IS NOT NEW.owner_domain_id OR OLD.storage_provider IS NOT NEW.storage_provider
  OR OLD.object_key IS NOT NEW.object_key OR OLD.size_bytes IS NOT NEW.size_bytes OR OLD.checksum_algorithm IS NOT NEW.checksum_algorithm OR OLD.checksum IS NOT NEW.checksum
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.id; END;
CREATE TRIGGER sync_project_source_artifact AFTER UPDATE OF attachment_state ON scholarly_artifacts
WHEN OLD.attachment_state IS NOT NEW.attachment_state
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id IN (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id); END;
CREATE TRIGGER sync_project_source_current_insert AFTER INSERT ON document_current_sources
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.file_id; END;
CREATE TRIGGER sync_project_source_current_update AFTER UPDATE ON document_current_sources
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.file_id; END;
CREATE TRIGGER sync_project_source_current_delete AFTER DELETE ON document_current_sources
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id=OLD.file_id; END;
CREATE TRIGGER sync_project_source_version_insert AFTER INSERT ON scholarly_artifact_versions
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id=NEW.stored_file_id; END;
CREATE TRIGGER sync_project_source_version_delete AFTER DELETE ON scholarly_artifact_versions
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND file_id=OLD.stored_file_id; END;
CREATE TRIGGER sync_project_source_membership_insert AFTER INSERT ON library_memberships
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND account_id=NEW.account_id AND library_id=NEW.library_id; END;
CREATE TRIGGER sync_project_source_membership_delete AFTER DELETE ON library_memberships
BEGIN UPDATE research_project_sources SET revision=revision WHERE archived_at IS NULL AND account_id=OLD.account_id AND library_id=OLD.library_id; END;
