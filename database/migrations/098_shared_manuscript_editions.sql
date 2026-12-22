-- Whole-manuscript explicit collaborative editing, immutable revision history,
-- contribution ledger, and attributed inline suggestions/comments (ADR-014 & ADR-083).

CREATE TABLE shared_manuscript_editions (
  id TEXT PRIMARY KEY,
  shared_id TEXT NOT NULL,
  owner_account_id TEXT NOT NULL,
  source_manuscript_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 300),
  document_json TEXT NOT NULL CHECK(json_valid(document_json) AND length(document_json) <= 8388608),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived','revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(shared_id, owner_account_id) REFERENCES shared_project_briefs(id, owner_account_id) ON DELETE RESTRICT,
  FOREIGN KEY(source_manuscript_id, owner_account_id) REFERENCES research_manuscripts(id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_shared_manuscript_editions_share
  ON shared_manuscript_editions(shared_id, status, updated_at DESC);

CREATE TABLE shared_manuscript_revisions (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES shared_manuscript_editions(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  author_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  summary TEXT NOT NULL DEFAULT '' CHECK(length(summary) <= 500),
  document_json TEXT NOT NULL CHECK(json_valid(document_json) AND length(document_json) <= 8388608),
  diff_summary_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(diff_summary_json) AND length(diff_summary_json) <= 32768),
  restored_from_revision INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(edition_id, revision)
) STRICT;

CREATE TRIGGER immutable_shared_manuscript_revisions BEFORE UPDATE ON shared_manuscript_revisions
BEGIN SELECT RAISE(ABORT, 'shared manuscript revision history is immutable'); END;

CREATE TRIGGER retain_shared_manuscript_revisions BEFORE DELETE ON shared_manuscript_revisions
BEGIN SELECT RAISE(ABORT, 'shared manuscript revision history is immutable'); END;

CREATE TABLE shared_manuscript_suggestions (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES shared_manuscript_editions(id) ON DELETE RESTRICT,
  author_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  block_id TEXT NOT NULL CHECK(length(block_id) BETWEEN 1 AND 128),
  kind TEXT NOT NULL CHECK(kind IN ('comment','replace','insert','delete')),
  quote_text TEXT NOT NULL DEFAULT '' CHECK(length(quote_text) <= 4000),
  proposed_text TEXT NOT NULL DEFAULT '' CHECK(length(proposed_text) <= 8000),
  rationale TEXT NOT NULL DEFAULT '' CHECK(length(rationale) <= 2000),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','accepted','rejected','withdrawn')),
  resolved_by_account_id TEXT REFERENCES accounts(id) ON DELETE RESTRICT,
  resolved_at TEXT,
  base_revision INTEGER NOT NULL CHECK(base_revision >= 1),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_shared_manuscript_suggestions_edition
  ON shared_manuscript_suggestions(edition_id, status, created_at DESC);

CREATE TRIGGER revoke_shared_manuscripts_on_archive AFTER UPDATE OF archived_at ON research_manuscripts
WHEN OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL BEGIN
  UPDATE shared_manuscript_editions SET status = 'revoked', updated_at = NEW.archived_at
  WHERE source_manuscript_id = NEW.id AND status = 'active';
END;
