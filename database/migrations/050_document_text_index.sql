PRAGMA foreign_keys = ON;

-- ADR-052 Stage 1a, verbatim: rebuildable machine-derived page text, one row per producer revision.
CREATE TABLE derived_page_text (
  id                TEXT PRIMARY KEY,
  file_id           TEXT NOT NULL,
  source_id         TEXT NOT NULL,
  physical_page     INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  derivation        TEXT NOT NULL CHECK (derivation IN ('native_text','ocr_machine','donated_transcription')),
  engine_id         TEXT,
  engine_version    TEXT,
  model_version     TEXT,
  producer_revision TEXT NOT NULL,
  text              TEXT NOT NULL CHECK (length(text) <= 200000),
  text_digest       TEXT NOT NULL CHECK (length(text_digest) = 64),
  line_geometry     TEXT CHECK (line_geometry IS NULL OR json_valid(line_geometry)),
  confidence        REAL,
  truncated         INTEGER NOT NULL CHECK (truncated IN (0,1)),
  recorded_at       TEXT NOT NULL,
  UNIQUE (file_id, source_id, physical_page, derivation, producer_revision),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

-- ADR-059 §3: rows are appended, never rewritten; donated transcriptions are authored work.
CREATE TRIGGER derived_page_text_append_only BEFORE UPDATE ON derived_page_text
BEGIN SELECT RAISE(ABORT, 'derived page text is append-only'); END;
CREATE TRIGGER derived_page_text_keep_donations BEFORE DELETE ON derived_page_text WHEN OLD.derivation = 'donated_transcription'
BEGIN SELECT RAISE(ABORT, 'donated transcription is authored work'); END;

CREATE TABLE document_text_extractions (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^A-Za-z0-9_-]*'),
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  -- ADR-062 widens this unreleased table in place: shared machine OCR jobs share the queue with native extraction.
  extractor TEXT NOT NULL CHECK (extractor IN ('pdfjs-native-text-v1', 'paddle-ocr-shared-v1')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  attempt_id TEXT CHECK (attempt_id IS NULL OR (length(attempt_id) BETWEEN 1 AND 128 AND attempt_id NOT GLOB '*[^A-Za-z0-9_-]*')),
  worker_id TEXT CHECK (worker_id IS NULL OR (length(worker_id) BETWEEN 1 AND 128 AND worker_id NOT GLOB '*[^A-Za-z0-9_.-]*')),
  lease_expires_at TEXT,
  page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 0 AND 1000000),
  pages_indexed INTEGER CHECK (pages_indexed IS NULL OR pages_indexed BETWEEN 0 AND 500),
  pages_with_text INTEGER CHECK (pages_with_text IS NULL OR pages_with_text BETWEEN 0 AND 500),
  error_code TEXT CHECK (error_code IS NULL OR error_code IN ('invalid_pdf', 'encrypted_pdf', 'source_unavailable', 'timeout', 'limit_exceeded', 'internal_error',
    'engine_unavailable')),
  retry_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (file_id, source_id, extractor),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'running') = (attempt_id IS NOT NULL AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (state != 'succeeded' OR (page_count IS NOT NULL AND pages_indexed IS NOT NULL AND pages_with_text IS NOT NULL AND error_code IS NULL AND finished_at IS NOT NULL)),
  CHECK (state != 'failed' OR (error_code IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK (state IN ('queued', 'running') OR finished_at IS NOT NULL)
) STRICT;

CREATE INDEX document_text_extractions_queue_idx
  ON document_text_extractions(state, created_at, id)
  WHERE state IN ('queued', 'failed', 'running');

CREATE TRIGGER document_text_extractions_transition BEFORE UPDATE OF state ON document_text_extractions
WHEN OLD.state <> NEW.state
BEGIN
  SELECT CASE
    WHEN OLD.state IN ('queued', 'failed') AND NEW.state = 'running' AND NEW.attempts = OLD.attempts + 1 THEN NULL
    WHEN OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed') THEN NULL
    ELSE RAISE(ABORT, 'invalid text extraction transition')
  END;
END;

-- Contentless index over JavaScript-tokenized terms; a dirty table carries rows still to index (ADR-059 §3, §6).
CREATE VIRTUAL TABLE derived_page_text_fts USING fts5(terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');

CREATE TABLE derived_page_text_dirty (page_rowid INTEGER PRIMARY KEY) STRICT;

CREATE TRIGGER derived_page_text_mark_dirty AFTER INSERT ON derived_page_text
BEGIN INSERT OR IGNORE INTO derived_page_text_dirty(page_rowid) VALUES (NEW.rowid); END;

CREATE TRIGGER derived_page_text_unindex AFTER DELETE ON derived_page_text
BEGIN
  DELETE FROM derived_page_text_fts WHERE rowid = OLD.rowid;
  DELETE FROM derived_page_text_dirty WHERE page_rowid = OLD.rowid;
END;
