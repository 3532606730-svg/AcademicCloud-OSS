-- Account-private journal of the latest version of each synchronizable identity.
-- Membership and file/source grants are never replicated by this channel.
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK (kind IN ('project','memory','evidence')),
  entity_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(account_id, kind, entity_id),
  UNIQUE(account_id, version)
) STRICT;

CREATE TABLE workstation_sync_receipts (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  operation_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY(account_id, operation_id)
) STRICT;

CREATE TABLE workstation_sync_identity (id INTEGER PRIMARY KEY CHECK(id = 1), secret BLOB NOT NULL) STRICT;
INSERT INTO workstation_sync_identity VALUES (1, randomblob(32));

INSERT INTO workstation_sync_versions
SELECT account_id, kind, id, project_id,
  row_number() OVER (PARTITION BY account_id ORDER BY ordering, id)
FROM (
  SELECT account_id, 'project' kind, id, id project_id, 1 ordering FROM research_projects
  UNION ALL SELECT account_id, 'memory', id, project_id, 2 FROM research_project_memory
  UNION ALL SELECT account_id, 'evidence', id, project_id, 3 FROM research_project_evidence e
    WHERE e.project_source_id IS NULL AND e.library_id IS NULL AND e.file_id IS NULL AND e.source_id IS NULL AND e.comparison_id IS NULL AND e.source_fingerprint IS NULL
);

CREATE TRIGGER sync_project_insert AFTER INSERT ON research_projects
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'project', NEW.id, NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_project_update AFTER UPDATE ON research_projects
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'project', NEW.id, NEW.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_project_delete AFTER DELETE ON research_projects
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (OLD.account_id, 'project', OLD.id, OLD.id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_memory_insert AFTER INSERT ON research_project_memory
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'memory', NEW.id, NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_memory_update AFTER UPDATE ON research_project_memory
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'memory', NEW.id, NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_memory_delete AFTER DELETE ON research_project_memory
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (OLD.account_id, 'memory', OLD.id, OLD.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_evidence_insert AFTER INSERT ON research_project_evidence WHEN NEW.project_source_id IS NULL AND NEW.library_id IS NULL AND NEW.file_id IS NULL AND NEW.source_id IS NULL AND NEW.comparison_id IS NULL AND NEW.source_fingerprint IS NULL
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'evidence', NEW.id, NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_evidence_update AFTER UPDATE ON research_project_evidence WHEN (OLD.project_source_id IS NULL AND OLD.library_id IS NULL AND OLD.file_id IS NULL AND OLD.source_id IS NULL AND OLD.comparison_id IS NULL AND OLD.source_fingerprint IS NULL) OR (NEW.project_source_id IS NULL AND NEW.library_id IS NULL AND NEW.file_id IS NULL AND NEW.source_id IS NULL AND NEW.comparison_id IS NULL AND NEW.source_fingerprint IS NULL)
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (NEW.account_id, 'evidence', NEW.id, NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

CREATE TRIGGER sync_evidence_delete AFTER DELETE ON research_project_evidence WHEN OLD.project_source_id IS NULL AND OLD.library_id IS NULL AND OLD.file_id IS NULL AND OLD.source_id IS NULL AND OLD.comparison_id IS NULL AND OLD.source_fingerprint IS NULL
BEGIN
  INSERT INTO workstation_sync_versions
  VALUES (OLD.account_id, 'evidence', OLD.id, OLD.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;

-- Recheck child visibility on archive and restore, even if no child content changed.
CREATE TRIGGER sync_project_visibility AFTER UPDATE OF archived_at, status ON research_projects
WHEN (OLD.archived_at IS NULL AND OLD.status <> 'archived') <> (NEW.archived_at IS NULL AND NEW.status <> 'archived')
BEGIN
  INSERT INTO workstation_sync_versions(account_id,kind,entity_id,project_id,version)
  SELECT account_id,kind,entity_id,project_id,
    (SELECT MAX(version) FROM workstation_sync_versions WHERE account_id=NEW.account_id) + row_number() OVER (ORDER BY version)
  FROM workstation_sync_versions WHERE account_id=NEW.account_id AND project_id=NEW.id AND kind <> 'project'
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
