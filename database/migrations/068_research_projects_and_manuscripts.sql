-- ADR-076 / Q2 (Research-to-Publication v2.1):
-- Account-private research projects, project sources (linked Library holdings + fileless bibliography entries),
-- structured evidence cards, JSON-first manuscripts, append-only revision history, and export receipts.

CREATE TABLE research_projects (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 4000),
  research_question TEXT NOT NULL DEFAULT '' CHECK(length(research_question) <= 4000),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','drafting','completed','archived')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE(id, account_id)
) STRICT;

CREATE INDEX idx_research_projects_account
  ON research_projects(account_id, archived_at, updated_at DESC);

CREATE TRIGGER research_project_identity_immutable
BEFORE UPDATE OF id, account_id, created_at ON research_projects
BEGIN
  SELECT RAISE(ABORT, 'research project identity is immutable');
END;

CREATE TABLE research_project_sources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('library_holding','fileless_bibliography')),
  library_id TEXT,
  file_id TEXT,
  source_id TEXT,
  bibliography_json TEXT CHECK(bibliography_json IS NULL OR (json_valid(bibliography_json) AND length(bibliography_json) <= 65536)),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note) <= 8000),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT,
  UNIQUE(id, project_id, account_id),
  CHECK(
    (kind = 'library_holding' AND library_id IS NOT NULL AND file_id IS NOT NULL)
    OR (kind = 'fileless_bibliography' AND bibliography_json IS NOT NULL)
  )
) STRICT;

CREATE INDEX idx_research_project_sources_proj
  ON research_project_sources(project_id, account_id, archived_at, created_at DESC);

CREATE TRIGGER research_project_source_identity_immutable
BEFORE UPDATE OF id, project_id, account_id, kind, created_at ON research_project_sources
BEGIN
  SELECT RAISE(ABORT, 'research project source identity is immutable');
END;

CREATE TABLE research_project_evidence (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  project_source_id TEXT,
  library_id TEXT,
  file_id TEXT,
  source_id TEXT,
  physical_page INTEGER CHECK(physical_page IS NULL OR physical_page BETWEEN 1 AND 1000000),
  locator TEXT CHECK(locator IS NULL OR length(locator) <= 200),
  evidence_kind TEXT NOT NULL DEFAULT 'primary_quote'
    CHECK(evidence_kind IN ('primary_quote','translation','secondary_argument','data_point','note')),
  original_text TEXT NOT NULL DEFAULT '' CHECK(length(original_text) <= 40000),
  translation_text TEXT NOT NULL DEFAULT '' CHECK(length(translation_text) <= 40000),
  analysis_note TEXT NOT NULL DEFAULT '' CHECK(length(analysis_note) <= 40000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY(project_source_id, project_id, account_id)
    REFERENCES research_project_sources(id, project_id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_research_project_evidence_proj
  ON research_project_evidence(project_id, account_id, archived_at, updated_at DESC);

CREATE TRIGGER research_project_evidence_identity_immutable
BEFORE UPDATE OF id, project_id, account_id, created_at ON research_project_evidence
BEGIN
  SELECT RAISE(ABORT, 'research project evidence identity is immutable');
END;

CREATE TABLE research_manuscripts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  manuscript_type TEXT NOT NULL DEFAULT 'article'
    CHECK(manuscript_type IN ('article','chapter','report','abstract','outline','notes')),
  citation_style TEXT NOT NULL DEFAULT 'lishi_yanjiu'
    CHECK(citation_style IN ('chicago','lishi_yanjiu','wenshizhe','gbt7714')),
  content_json TEXT NOT NULL CHECK(json_valid(content_json) AND length(content_json) <= 8388608),
  word_count INTEGER NOT NULL DEFAULT 0 CHECK(word_count >= 0),
  footnote_count INTEGER NOT NULL DEFAULT 0 CHECK(footnote_count >= 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT,
  UNIQUE(id, account_id)
) STRICT;

CREATE INDEX idx_research_manuscripts_account
  ON research_manuscripts(account_id, project_id, archived_at, updated_at DESC);

CREATE TRIGGER research_manuscript_identity_immutable
BEFORE UPDATE OF id, project_id, account_id, created_at ON research_manuscripts
BEGIN
  SELECT RAISE(ABORT, 'research manuscript identity is immutable');
END;

CREATE TABLE research_manuscript_revisions (
  id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  content_json TEXT NOT NULL CHECK(json_valid(content_json) AND length(content_json) <= 8388608),
  word_count INTEGER NOT NULL DEFAULT 0 CHECK(word_count >= 0),
  footnote_count INTEGER NOT NULL DEFAULT 0 CHECK(footnote_count >= 0),
  change_summary TEXT NOT NULL DEFAULT '' CHECK(length(change_summary) <= 500),
  created_at TEXT NOT NULL,
  FOREIGN KEY(manuscript_id, account_id) REFERENCES research_manuscripts(id, account_id) ON DELETE RESTRICT,
  UNIQUE(manuscript_id, revision)
) STRICT;

CREATE INDEX idx_research_manuscript_revisions_ms
  ON research_manuscript_revisions(manuscript_id, account_id, revision DESC);

CREATE TRIGGER research_manuscript_revision_immutable
BEFORE UPDATE ON research_manuscript_revisions
BEGIN
  SELECT RAISE(ABORT, 'research manuscript revision is immutable');
END;

CREATE TABLE research_manuscript_exports (
  id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  manuscript_revision INTEGER NOT NULL CHECK(manuscript_revision >= 1),
  format TEXT NOT NULL CHECK(format IN ('docx','html_print','csl_json')),
  engine_version TEXT NOT NULL CHECK(length(engine_version) BETWEEN 1 AND 80),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 255),
  created_at TEXT NOT NULL,
  FOREIGN KEY(manuscript_id, account_id) REFERENCES research_manuscripts(id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_research_manuscript_exports_ms
  ON research_manuscript_exports(manuscript_id, account_id, created_at DESC);

CREATE TRIGGER research_manuscript_export_immutable
BEFORE UPDATE ON research_manuscript_exports
BEGIN
  SELECT RAISE(ABORT, 'research manuscript export receipt is immutable');
END;
