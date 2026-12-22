-- Append genuine legacy notes to the existing per-account clock without changing note content.
CREATE TEMP TABLE prior_sync_heads AS SELECT * FROM workstation_sync_versions;
DROP TABLE workstation_sync_versions;
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('project','memory','evidence','manuscript','page_note')),
  entity_id TEXT NOT NULL, project_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  PRIMARY KEY(account_id,kind,entity_id), UNIQUE(account_id,version)
) STRICT;
INSERT INTO workstation_sync_versions SELECT * FROM prior_sync_heads;
DROP TABLE prior_sync_heads;
WITH tops AS (SELECT account_id,MAX(version) AS top FROM workstation_sync_versions GROUP BY account_id)
INSERT INTO workstation_sync_versions
SELECT n.account_id,'page_note',n.id,n.id,COALESCE(t.top,0)+ROW_NUMBER() OVER(PARTITION BY n.account_id ORDER BY n.id)
FROM personal_page_notes n LEFT JOIN tops t ON t.account_id=n.account_id;

CREATE TRIGGER sync_page_note_insert AFTER INSERT ON personal_page_notes BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'page_note',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_page_note_update AFTER UPDATE ON personal_page_notes BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'page_note',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_page_note_delete AFTER DELETE ON personal_page_notes BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'page_note',OLD.id,OLD.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

-- Visibility can change without a note edit. Touch only the affected notes' sync heads.
-- The canonical note revision and its timestamps stay intact.
CREATE INDEX sync_page_notes_by_file ON personal_page_notes(file_id);
CREATE TRIGGER sync_note_file_access AFTER UPDATE OF state,owner_domain_id,media_type ON files
WHEN OLD.state IS NOT NEW.state OR OLD.owner_domain_id IS NOT NEW.owner_domain_id OR OLD.media_type IS NOT NEW.media_type
BEGIN UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.id; END;

CREATE TRIGGER sync_note_attached_artifact AFTER UPDATE OF attachment_state ON scholarly_artifacts
WHEN OLD.attachment_state IS NOT NEW.attachment_state BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id IN
    (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id);
END;

CREATE TRIGGER sync_note_document_current_sources_insert AFTER INSERT ON document_current_sources BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.file_id;
END;

CREATE TRIGGER sync_note_document_current_sources_update AFTER UPDATE ON document_current_sources BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.file_id;
END;

CREATE TRIGGER sync_note_document_current_sources_delete AFTER DELETE ON document_current_sources BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=OLD.file_id;
END;

CREATE TRIGGER sync_note_library_memberships_insert AFTER INSERT ON library_memberships BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE account_id=NEW.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=NEW.library_id);
END;

CREATE TRIGGER sync_note_library_memberships_delete AFTER DELETE ON library_memberships BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE account_id=OLD.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=OLD.library_id);
END;

CREATE TRIGGER sync_note_scholarly_artifact_versions_insert AFTER INSERT ON scholarly_artifact_versions BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=NEW.stored_file_id;
END;

CREATE TRIGGER sync_note_scholarly_artifact_versions_delete AFTER DELETE ON scholarly_artifact_versions BEGIN
  UPDATE personal_page_notes SET revision=revision WHERE file_id=OLD.stored_file_id;
END;
