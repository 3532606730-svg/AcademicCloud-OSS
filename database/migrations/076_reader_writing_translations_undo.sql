-- ADR-081 (V1-03 / V1-04):
-- Physical<->printed<->citation page mappings, account-private bilingual translations,
-- Word-level manuscript comments & track changes, and unified reversible change history.

CREATE TABLE document_page_mappings (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  library_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_start INTEGER NOT NULL CHECK(physical_start BETWEEN 1 AND 1000000),
  physical_end INTEGER NOT NULL CHECK(physical_end BETWEEN 1 AND 1000000 AND physical_end >= physical_start),
  printed_start_number INTEGER NOT NULL DEFAULT 1 CHECK(printed_start_number BETWEEN -1000 AND 1000000),
  numbering_style TEXT NOT NULL DEFAULT 'arabic'
    CHECK(numbering_style IN ('arabic','roman_lower','roman_upper','chinese_folio','custom')),
  citation_prefix TEXT NOT NULL DEFAULT '' CHECK(length(citation_prefix) <= 80),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note) <= 1000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
) STRICT;

CREATE INDEX idx_doc_page_mappings_lookup
  ON document_page_mappings(account_id, library_id, file_id, source_id, archived_at, physical_start);

CREATE TABLE document_translations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  library_id TEXT,
  file_id TEXT,
  source_id TEXT,
  project_id TEXT,
  physical_page INTEGER CHECK(physical_page IS NULL OR physical_page BETWEEN 1 AND 1000000),
  scope_kind TEXT NOT NULL DEFAULT 'selection'
    CHECK(scope_kind IN ('selection','paragraph','page','document')),
  source_language TEXT NOT NULL DEFAULT 'auto' CHECK(length(source_language) BETWEEN 1 AND 32),
  target_language TEXT NOT NULL DEFAULT 'zh-CN' CHECK(length(target_language) BETWEEN 1 AND 32),
  source_text TEXT NOT NULL CHECK(length(source_text) BETWEEN 1 AND 60000),
  translated_text TEXT NOT NULL CHECK(length(translated_text) BETWEEN 1 AND 60000),
  uncertain_notes_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(uncertain_notes_json) AND length(uncertain_notes_json) <= 16384),
  glossary_snapshot_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(glossary_snapshot_json) AND length(glossary_snapshot_json) <= 16384),
  provenance_kind TEXT NOT NULL DEFAULT 'human'
    CHECK(provenance_kind IN ('human','ai_draft','ai_human_revised')),
  model_label TEXT CHECK(model_label IS NULL OR length(model_label) <= 120),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
) STRICT;

CREATE INDEX idx_doc_translations_lookup
  ON document_translations(account_id, file_id, physical_page, archived_at, updated_at DESC);

CREATE TABLE manuscript_comments (
  id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  block_id TEXT NOT NULL CHECK(length(block_id) BETWEEN 1 AND 128),
  anchor_quote TEXT NOT NULL DEFAULT '' CHECK(length(anchor_quote) <= 2000),
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 8000),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','resolved')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  FOREIGN KEY(manuscript_id, account_id) REFERENCES research_manuscripts(id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_manuscript_comments_ms
  ON manuscript_comments(manuscript_id, account_id, archived_at, created_at DESC);

CREATE TABLE manuscript_track_changes (
  id TEXT PRIMARY KEY,
  manuscript_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  block_id TEXT NOT NULL CHECK(length(block_id) BETWEEN 1 AND 128),
  change_kind TEXT NOT NULL CHECK(change_kind IN ('insert','delete','replace')),
  before_text TEXT NOT NULL DEFAULT '' CHECK(length(before_text) <= 20000),
  after_text TEXT NOT NULL DEFAULT '' CHECK(length(after_text) <= 20000),
  author_kind TEXT NOT NULL DEFAULT 'human' CHECK(author_kind IN ('human','agent')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  FOREIGN KEY(manuscript_id, account_id) REFERENCES research_manuscripts(id, account_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_manuscript_track_changes_ms
  ON manuscript_track_changes(manuscript_id, account_id, status, created_at DESC);

CREATE TABLE account_change_history (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  entity_type TEXT NOT NULL CHECK(length(entity_type) BETWEEN 1 AND 64),
  entity_id TEXT NOT NULL CHECK(length(entity_id) BETWEEN 1 AND 128),
  action_kind TEXT NOT NULL CHECK(length(action_kind) BETWEEN 1 AND 64),
  summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 500),
  actor_kind TEXT NOT NULL DEFAULT 'human' CHECK(actor_kind IN ('human','agent')),
  before_json TEXT CHECK(before_json IS NULL OR (json_valid(before_json) AND length(before_json) <= 262144)),
  after_json TEXT CHECK(after_json IS NULL OR (json_valid(after_json) AND length(after_json) <= 262144)),
  reversible INTEGER NOT NULL DEFAULT 1 CHECK(reversible IN (0,1)),
  undone_at TEXT,
  undo_of_id TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_account_change_history_acc
  ON account_change_history(account_id, created_at DESC);
