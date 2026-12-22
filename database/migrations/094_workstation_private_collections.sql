-- Preserve v2 heads, receipts, HMAC key and negotiated cursors from 085.
CREATE TEMP TABLE prior_sync_heads AS SELECT * FROM workstation_sync_versions;
DROP TABLE workstation_sync_versions;
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('project','memory','evidence','manuscript','page_note','highlight','reader_progress','project_source','collection','collection_item')),
  entity_id TEXT NOT NULL, project_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(account_id,kind,entity_id), UNIQUE(account_id,version)
) STRICT;
INSERT INTO workstation_sync_versions SELECT * FROM prior_sync_heads;
DROP TABLE prior_sync_heads;

-- A removed membership has no canonical row. Retain its account-specific wire identity for CAS and revocation.
CREATE TABLE workstation_collection_keys (
  account_id TEXT NOT NULL REFERENCES accounts(id), entity_id TEXT NOT NULL, wire_id TEXT NOT NULL,
  PRIMARY KEY(account_id,entity_id), UNIQUE(account_id,wire_id)
) STRICT;
WITH tops AS (SELECT account_id,MAX(version) top FROM workstation_sync_versions GROUP BY account_id)
INSERT INTO workstation_sync_versions
SELECT c.account_id,'collection',c.id,c.id,coalesce(t.top,0)+row_number() OVER(PARTITION BY c.account_id ORDER BY c.id)
FROM personal_collections c LEFT JOIN tops t ON t.account_id=c.account_id;
WITH tops AS (SELECT account_id,MAX(version) top FROM workstation_sync_versions GROUP BY account_id)
INSERT INTO workstation_sync_versions
SELECT i.account_id,'collection_item',i.collection_id||':'||i.file_id,i.collection_id,coalesce(t.top,0)+row_number() OVER(PARTITION BY i.account_id ORDER BY i.collection_id,i.file_id)
FROM personal_collection_items i LEFT JOIN tops t ON t.account_id=i.account_id;
CREATE TRIGGER sync_collection_created AFTER INSERT ON personal_collections BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'collection',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_edited AFTER UPDATE OF name,archived_at ON personal_collections WHEN OLD.name IS NOT NEW.name OR OLD.archived_at IS NOT NEW.archived_at BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'collection',NEW.id,NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_parent_insert AFTER INSERT ON personal_collection_parents BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'collection',NEW.collection_id,NEW.collection_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_parent_update AFTER UPDATE ON personal_collection_parents WHEN OLD.parent_id IS NOT NEW.parent_id BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'collection',NEW.collection_id,NEW.collection_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_parent_delete AFTER DELETE ON personal_collection_parents BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'collection',OLD.collection_id,OLD.collection_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_member_insert AFTER INSERT ON personal_collection_items BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'collection_item',NEW.collection_id||':'||NEW.file_id,NEW.collection_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_member_touch AFTER UPDATE ON personal_collection_items BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'collection_item',NEW.collection_id||':'||NEW.file_id,NEW.collection_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_collection_member_delete AFTER DELETE ON personal_collection_items BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'collection_item',OLD.collection_id||':'||OLD.file_id,OLD.collection_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

-- Reproject membership presence when canonical holding authorization changes.
CREATE INDEX collection_items_by_source ON personal_collection_items(file_id,account_id);
CREATE TRIGGER sync_collection_acl_file AFTER UPDATE OF state,owner_domain_id ON files WHEN OLD.state IS NOT NEW.state OR OLD.owner_domain_id IS NOT NEW.owner_domain_id BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id=NEW.id;
END;
CREATE TRIGGER sync_collection_acl_library_join AFTER INSERT ON library_memberships BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE account_id=NEW.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=NEW.library_id);
END;
CREATE TRIGGER sync_collection_acl_library_leave AFTER DELETE ON library_memberships BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE account_id=OLD.account_id AND file_id IN (SELECT f.id FROM files f JOIN libraries l ON l.owner_domain_id=f.owner_domain_id WHERE l.id=OLD.library_id);
END;
CREATE TRIGGER sync_collection_acl_version_insert AFTER INSERT ON scholarly_artifact_versions BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id=NEW.stored_file_id;
END;
CREATE TRIGGER sync_collection_acl_version_delete AFTER DELETE ON scholarly_artifact_versions BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id=OLD.stored_file_id;
END;
CREATE TRIGGER sync_collection_acl_artifact AFTER UPDATE OF attachment_state ON scholarly_artifacts WHEN OLD.attachment_state IS NOT NEW.attachment_state BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id IN (SELECT stored_file_id FROM scholarly_artifact_versions WHERE artifact_id=NEW.id);
END;
CREATE TRIGGER sync_collection_acl_current_insert AFTER INSERT ON document_current_sources BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id=NEW.file_id;
END;
CREATE TRIGGER sync_collection_acl_current_update AFTER UPDATE ON document_current_sources BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id=NEW.file_id;
END;
CREATE TRIGGER sync_collection_acl_current_delete AFTER DELETE ON document_current_sources BEGIN
  UPDATE personal_collection_items SET created_at=created_at WHERE file_id=OLD.file_id;
END;
