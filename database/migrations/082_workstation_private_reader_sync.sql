-- Preserve the prior clock, heads, receipts and cursor signing key.
CREATE TEMP TABLE prior_sync_heads AS SELECT * FROM workstation_sync_versions;
DROP TABLE workstation_sync_versions;
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('project','memory','evidence','manuscript','page_note','highlight','reader_progress')),
  entity_id TEXT NOT NULL, project_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  PRIMARY KEY(account_id,kind,entity_id), UNIQUE(account_id,version)
) STRICT;
INSERT INTO workstation_sync_versions SELECT * FROM prior_sync_heads;
DROP TABLE prior_sync_heads;
WITH tops AS (SELECT account_id,MAX(version) AS top FROM workstation_sync_versions GROUP BY account_id),
rows AS (SELECT account_id,'highlight' AS kind,id AS entity FROM personal_text_highlights
         UNION ALL SELECT account_id,'reader_progress',source_id FROM personal_reader_progress)
INSERT INTO workstation_sync_versions
SELECT r.account_id,r.kind,r.entity,r.entity,COALESCE(t.top,0)+ROW_NUMBER() OVER(PARTITION BY r.account_id ORDER BY r.kind,r.entity)
FROM rows r LEFT JOIN tops t ON t.account_id=r.account_id;

-- Resolve an opaque, account-bound wire ID to an existing source without scanning private progress.
CREATE TABLE workstation_progress_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  source_id TEXT NOT NULL, wire_id TEXT NOT NULL,
  PRIMARY KEY(account_id,source_id), UNIQUE(account_id,wire_id)
) STRICT;

-- A device replica has an inert Reader reference instead of an admitted original. Only that
-- replica can evict a clean highlight when access is withdrawn. Canonical highlights retain
-- the original recoverable-deletion constraint.
DROP TRIGGER personal_text_highlights_retain;
CREATE TRIGGER personal_text_highlights_retain BEFORE DELETE ON personal_text_highlights
WHEN NOT EXISTS (SELECT 1 FROM files f JOIN document_sources s ON s.file_id=f.id
  WHERE f.id=OLD.file_id AND s.id=OLD.source_id AND f.state='pending_upload'
    AND f.storage_provider='device-reader-reference' AND s.storage_provider='device-reader-reference'
    AND f.uploaded_by_account_id=OLD.account_id AND s.object_key=s.id
    AND EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table' AND name='device_sync_checkpoint'))
BEGIN SELECT RAISE(ABORT, 'personal highlights require recoverable deletion'); END;

CREATE TRIGGER sync_highlight_insert AFTER INSERT ON personal_text_highlights BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'highlight',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_highlight_update AFTER UPDATE ON personal_text_highlights BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'highlight',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_highlight_delete AFTER DELETE ON personal_text_highlights BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'highlight',OLD.id,OLD.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_reader_progress_insert AFTER INSERT ON personal_reader_progress BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'reader_progress',NEW.source_id,NEW.source_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_reader_progress_update AFTER UPDATE ON personal_reader_progress BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'reader_progress',NEW.source_id,NEW.source_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_reader_progress_delete AFTER DELETE ON personal_reader_progress BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'reader_progress',OLD.source_id,OLD.source_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE INDEX sync_highlights_by_file ON personal_text_highlights(file_id);
CREATE INDEX sync_reader_progress_by_file ON personal_reader_progress(file_id);

DROP TRIGGER sync_note_file_access;
CREATE TRIGGER sync_reader_file_access AFTER UPDATE OF state,owner_domain_id,media_type ON files
WHEN OLD.state IS NOT NEW.state OR OLD.owner_domain_id IS NOT NEW.owner_domain_id OR OLD.media_type IS NOT NEW.media_type
BEGIN UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.id;
  UPDATE personal_text_highlights SET revision=revision WHERE file_id=NEW.id;
  UPDATE personal_reader_progress SET revision=revision WHERE file_id=NEW.id; END;

DROP TRIGGER sync_note_attached_artifact;
CREATE TRIGGER sync_reader_attached_artifact AFTER UPDATE OF attachment_state ON scholarly_artifacts
WHEN OLD.attachment_state IS NOT NEW.attachment_state BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id IN
    (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id);
  UPDATE personal_text_highlights SET revision=revision WHERE file_id IN
    (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id);
  UPDATE personal_reader_progress SET revision=revision WHERE file_id IN
    (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id);
END;

DROP TRIGGER sync_note_document_current_sources_insert;
CREATE TRIGGER sync_reader_document_current_sources_insert AFTER INSERT ON document_current_sources BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.file_id;
  UPDATE personal_text_highlights SET revision=revision WHERE file_id=NEW.file_id;
  UPDATE personal_reader_progress SET revision=revision WHERE file_id=NEW.file_id;
END;

DROP TRIGGER sync_note_document_current_sources_update;
CREATE TRIGGER sync_reader_document_current_sources_update AFTER UPDATE ON document_current_sources BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.file_id;
  UPDATE personal_text_highlights SET revision=revision WHERE file_id=NEW.file_id;
  UPDATE personal_reader_progress SET revision=revision WHERE file_id=NEW.file_id;
END;

DROP TRIGGER sync_note_document_current_sources_delete;
CREATE TRIGGER sync_reader_document_current_sources_delete AFTER DELETE ON document_current_sources BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=OLD.file_id;
  UPDATE personal_text_highlights SET revision=revision WHERE file_id=OLD.file_id;
  UPDATE personal_reader_progress SET revision=revision WHERE file_id=OLD.file_id;
END;

DROP TRIGGER sync_note_library_memberships_insert;
CREATE TRIGGER sync_reader_library_memberships_insert AFTER INSERT ON library_memberships BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE account_id=NEW.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=NEW.library_id);
  UPDATE personal_text_highlights SET revision=revision WHERE account_id=NEW.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=NEW.library_id);
  UPDATE personal_reader_progress SET revision=revision WHERE account_id=NEW.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=NEW.library_id);
END;

DROP TRIGGER sync_note_library_memberships_delete;
CREATE TRIGGER sync_reader_library_memberships_delete AFTER DELETE ON library_memberships BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE account_id=OLD.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=OLD.library_id);
  UPDATE personal_text_highlights SET revision=revision WHERE account_id=OLD.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=OLD.library_id);
  UPDATE personal_reader_progress SET revision=revision WHERE account_id=OLD.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=OLD.library_id);
END;

DROP TRIGGER sync_note_scholarly_artifact_versions_insert;
CREATE TRIGGER sync_reader_scholarly_artifact_versions_insert AFTER INSERT ON scholarly_artifact_versions BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.stored_file_id;
  UPDATE personal_text_highlights SET revision=revision WHERE file_id=NEW.stored_file_id;
  UPDATE personal_reader_progress SET revision=revision WHERE file_id=NEW.stored_file_id;
END;

DROP TRIGGER sync_note_scholarly_artifact_versions_delete;
CREATE TRIGGER sync_reader_scholarly_artifact_versions_delete AFTER DELETE ON scholarly_artifact_versions BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=OLD.stored_file_id;
  UPDATE personal_text_highlights SET revision=revision WHERE file_id=OLD.stored_file_id;
  UPDATE personal_reader_progress SET revision=revision WHERE file_id=OLD.stored_file_id;
END;
