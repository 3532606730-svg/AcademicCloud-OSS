-- Dynamic shared academic source manifests distributed via authenticated member directory refresh (ADR-084 / PUBLIC-WORKSTATION-DELIVERY).
CREATE TABLE IF NOT EXISTS shared_source_manifests (
  source_key TEXT PRIMARY KEY,
  handbook_entry_id TEXT,
  handbook_address TEXT,
  display_name TEXT NOT NULL,
  native_name TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'global',
  protocol TEXT NOT NULL,
  auth_model TEXT NOT NULL DEFAULT 'free',
  auth_guidance TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL,
  capability_status TEXT NOT NULL DEFAULT 'live_verified',
  reading_depth TEXT NOT NULL DEFAULT 'bibliographic_metadata',
  description TEXT NOT NULL DEFAULT '',
  licence_json TEXT NOT NULL,
  manifest_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  updated_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shared_source_manifests_status_handbook
  ON shared_source_manifests(status, handbook_entry_id);

CREATE TABLE IF NOT EXISTS shared_source_registry_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  registry_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO shared_source_registry_state (id, registry_version, updated_at)
VALUES (1, 1, '2026-12-06T00:00:00.000Z');
