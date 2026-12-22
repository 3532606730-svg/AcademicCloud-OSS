-- ADR-081 (V1-02 / V1-03 / V1-04):
-- Persistent per-project scholarly memory, evidence stance/conflict tracking,
-- and historical prosopography/entity/relation/timeline tables (strictly account-private).

CREATE TABLE research_project_memory (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  entry_kind TEXT NOT NULL
    CHECK(entry_kind IN ('goal','method','concept','judgment','open_question','scope','glossary','style_rule')),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 16000),
  epistemic_status TEXT NOT NULL DEFAULT 'user_confirmed'
    CHECK(epistemic_status IN ('user_confirmed','hypothesis','ai_inferred')),
  tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(tags_json) AND length(tags_json) <= 8192),
  evidence_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_ids_json) AND length(evidence_ids_json) <= 8192),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_project_memory_proj
  ON research_project_memory(project_id, account_id, archived_at, entry_kind, updated_at DESC);

ALTER TABLE research_project_evidence ADD COLUMN stance TEXT NOT NULL DEFAULT 'neutral'
  CHECK(stance IN ('supporting','refuting','hypothesis','unverified','neutral'));
ALTER TABLE research_project_evidence ADD COLUMN claim_ref TEXT
  CHECK(claim_ref IS NULL OR length(claim_ref) <= 400);
ALTER TABLE research_project_evidence ADD COLUMN conflict_group_id TEXT
  CHECK(conflict_group_id IS NULL OR length(conflict_group_id) <= 128);
ALTER TABLE research_project_evidence ADD COLUMN source_fingerprint TEXT
  CHECK(source_fingerprint IS NULL OR length(source_fingerprint) <= 128);

CREATE TABLE research_project_entities (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL
    CHECK(entity_kind IN ('person','place','office','event','work','institution','concept')),
  canonical_name TEXT NOT NULL CHECK(length(canonical_name) BETWEEN 1 AND 240),
  aliases_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(aliases_json) AND length(aliases_json) <= 8192),
  date_start TEXT CHECK(date_start IS NULL OR length(date_start) <= 80),
  date_end TEXT CHECK(date_end IS NULL OR length(date_end) <= 80),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 8000),
  certainty TEXT NOT NULL DEFAULT 'confirmed'
    CHECK(certainty IN ('confirmed','probable','algorithmic')),
  evidence_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_ids_json) AND length(evidence_ids_json) <= 8192),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT,
  UNIQUE(id, project_id, account_id)
) STRICT;

CREATE INDEX idx_project_entities_proj
  ON research_project_entities(project_id, account_id, archived_at, entity_kind, canonical_name);

CREATE TABLE research_project_entity_relations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  source_entity_id TEXT NOT NULL,
  target_entity_id TEXT NOT NULL,
  relation_type TEXT NOT NULL CHECK(length(relation_type) BETWEEN 1 AND 120),
  date_label TEXT CHECK(date_label IS NULL OR length(date_label) <= 120),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 4000),
  certainty TEXT NOT NULL DEFAULT 'confirmed'
    CHECK(certainty IN ('confirmed','probable','algorithmic')),
  evidence_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_ids_json) AND length(evidence_ids_json) <= 8192),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY(source_entity_id, project_id, account_id)
    REFERENCES research_project_entities(id, project_id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY(target_entity_id, project_id, account_id)
    REFERENCES research_project_entities(id, project_id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_project_entity_relations_proj
  ON research_project_entity_relations(project_id, account_id, archived_at);

CREATE TABLE research_project_timeline_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  historical_date_label TEXT NOT NULL DEFAULT '' CHECK(length(historical_date_label) <= 160),
  ce_year_start INTEGER CHECK(ce_year_start IS NULL OR ce_year_start BETWEEN -5000 AND 3000),
  ce_year_end INTEGER CHECK(ce_year_end IS NULL OR ce_year_end BETWEEN -5000 AND 3000),
  location TEXT NOT NULL DEFAULT '' CHECK(length(location) <= 240),
  summary TEXT NOT NULL DEFAULT '' CHECK(length(summary) <= 8000),
  entity_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(entity_ids_json) AND length(entity_ids_json) <= 8192),
  evidence_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_ids_json) AND length(evidence_ids_json) <= 8192),
  certainty TEXT NOT NULL DEFAULT 'confirmed'
    CHECK(certainty IN ('confirmed','probable','algorithmic')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_project_timeline_proj
  ON research_project_timeline_events(project_id, account_id, archived_at, ce_year_start);
