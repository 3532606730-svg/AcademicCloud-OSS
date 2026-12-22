-- Preserve the existing account clocks, receipts and cursor signing key while extending the kind constraint.
CREATE TEMP TABLE prior_workstation_versions AS SELECT * FROM workstation_sync_versions;
DROP TABLE workstation_sync_versions;
CREATE TABLE workstation_sync_versions (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  kind TEXT NOT NULL CHECK(kind IN ('project','memory','evidence','manuscript')),
  entity_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(account_id,kind,entity_id),
  UNIQUE(account_id,version)
) STRICT;
INSERT INTO workstation_sync_versions SELECT * FROM prior_workstation_versions;
DROP TABLE prior_workstation_versions;

WITH high AS (SELECT account_id, MAX(version) AS version FROM workstation_sync_versions GROUP BY account_id)
INSERT INTO workstation_sync_versions
SELECT m.account_id, 'manuscript', m.id, m.project_id,
       COALESCE(high.version,0) + ROW_NUMBER() OVER (PARTITION BY m.account_id ORDER BY m.id)
FROM research_manuscripts m LEFT JOIN high ON high.account_id=m.account_id;

CREATE TRIGGER sync_manuscript_insert AFTER INSERT ON research_manuscripts BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'manuscript',NEW.id,NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_manuscript_update AFTER UPDATE ON research_manuscripts BEGIN
  INSERT INTO workstation_sync_versions VALUES (NEW.account_id,'manuscript',NEW.id,NEW.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=NEW.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER sync_manuscript_delete AFTER DELETE ON research_manuscripts BEGIN
  INSERT INTO workstation_sync_versions VALUES (OLD.account_id,'manuscript',OLD.id,OLD.project_id,
    (SELECT COALESCE(MAX(version),0)+1 FROM workstation_sync_versions WHERE account_id=OLD.account_id))
  ON CONFLICT(account_id,kind,entity_id) DO UPDATE SET version=excluded.version;
END;
