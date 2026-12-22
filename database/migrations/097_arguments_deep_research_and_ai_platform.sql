-- Argument & Counter-Evidence Matrix, Deep Research & Reproducible Records,
-- Reusable Research Skills, and MCP Server Configurations (ADR-014 private per-account).

CREATE TABLE argument_claims (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  project_id TEXT NOT NULL REFERENCES research_projects(id) ON DELETE RESTRICT,
  manuscript_id TEXT REFERENCES research_manuscripts(id) ON DELETE SET NULL,
  claim_text TEXT NOT NULL CHECK(length(claim_text) BETWEEN 1 AND 4000),
  claim_kind TEXT NOT NULL DEFAULT 'sub_claim' CHECK(claim_kind IN ('thesis','sub_claim','hypothesis','historiographical_critique')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','supported','contested','revised')),
  supporting_evidence_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(supporting_evidence_ids_json) AND length(supporting_evidence_ids_json) <= 16384),
  counter_evidence_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(counter_evidence_ids_json) AND length(counter_evidence_ids_json) <= 16384),
  rebuttal_notes TEXT NOT NULL DEFAULT '' CHECK(length(rebuttal_notes) <= 8000),
  confidence_note TEXT NOT NULL DEFAULT '' CHECK(length(confidence_note) <= 2000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_argument_claims_acc
  ON argument_claims(account_id, project_id, updated_at DESC) WHERE archived_at IS NULL;

CREATE TABLE deep_research_runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE RESTRICT,
  topic TEXT NOT NULL CHECK(length(topic) BETWEEN 1 AND 300),
  research_question TEXT NOT NULL CHECK(length(research_question) BETWEEN 1 AND 4000),
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','running','paused','completed','failed','cancelled')),
  plan_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(plan_json) AND length(plan_json) <= 65536),
  steps_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(steps_json) AND length(steps_json) <= 262144),
  findings_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(findings_json) AND length(findings_json) <= 524288),
  provenance_summary_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(provenance_summary_json) AND length(provenance_summary_json) <= 65536),
  report_markdown TEXT NOT NULL DEFAULT '' CHECK(length(report_markdown) <= 524288),
  budget_cap_usd REAL NOT NULL DEFAULT 0.0 CHECK(budget_cap_usd >= 0.0),
  actual_cost_usd REAL NOT NULL DEFAULT 0.0 CHECK(actual_cost_usd >= 0.0),
  reproducibility_hash TEXT NOT NULL DEFAULT '' CHECK(length(reproducibility_hash) <= 128),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;

CREATE INDEX idx_deep_research_runs_acc
  ON deep_research_runs(account_id, updated_at DESC);

CREATE TABLE research_skills (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  slug TEXT NOT NULL CHECK(length(slug) BETWEEN 1 AND 120),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 2000),
  category TEXT NOT NULL DEFAULT 'general' CHECK(category IN ('general','literature_review','collation','citation_audit','cataloging','transcription','argument_analysis','translation')),
  system_guidance TEXT NOT NULL CHECK(length(system_guidance) BETWEEN 1 AND 16000),
  recommended_tools_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(recommended_tools_json) AND length(recommended_tools_json) <= 8192),
  output_template TEXT NOT NULL DEFAULT '' CHECK(length(output_template) <= 8000),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, slug)
) STRICT;

CREATE INDEX idx_research_skills_acc ON research_skills(account_id, enabled) WHERE archived_at IS NULL;

CREATE TABLE mcp_server_configs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  transport TEXT NOT NULL CHECK(transport IN ('stdio','http')),
  endpoint_or_command TEXT NOT NULL CHECK(length(endpoint_or_command) BETWEEN 1 AND 1024),
  args_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(args_json) AND length(args_json) <= 8192),
  allowed_tools_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(allowed_tools_json) AND length(allowed_tools_json) <= 16384),
  approval_policy TEXT NOT NULL DEFAULT 'always_ask' CHECK(approval_policy IN ('always_ask','read_auto_write_ask')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  last_status TEXT NOT NULL DEFAULT 'untested' CHECK(length(last_status) <= 200),
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, name)
) STRICT;
