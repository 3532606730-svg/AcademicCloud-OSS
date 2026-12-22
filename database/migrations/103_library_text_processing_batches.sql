-- Extraction counters describe the entire PDF. window_end bounds work on the current lease.
CREATE TABLE document_text_extractions_next (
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
  pages_indexed INTEGER CHECK (pages_indexed IS NULL OR pages_indexed BETWEEN 0 AND 1000000),
  pages_with_text INTEGER CHECK (pages_with_text IS NULL OR pages_with_text BETWEEN 0 AND 1000000),
  error_code TEXT CHECK (error_code IS NULL OR error_code IN ('invalid_pdf', 'encrypted_pdf', 'source_unavailable', 'timeout', 'limit_exceeded', 'internal_error',
    'engine_unavailable')),
  retry_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  window_end INTEGER CHECK (window_end IS NULL OR window_end BETWEEN 1 AND 1000000),
  UNIQUE (file_id, source_id, extractor),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'running') = (attempt_id IS NOT NULL AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (state != 'succeeded' OR (page_count IS NOT NULL AND pages_indexed IS NOT NULL AND pages_with_text IS NOT NULL AND error_code IS NULL AND finished_at IS NOT NULL)),
  CHECK (state != 'failed' OR (error_code IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK (state IN ('queued', 'running') OR finished_at IS NOT NULL)
) STRICT;


INSERT INTO document_text_extractions_next (id,file_id,source_id,extractor,state,attempts,attempt_id,worker_id,lease_expires_at,page_count,pages_indexed,pages_with_text,error_code,retry_after,created_at,updated_at,finished_at) SELECT id,file_id,source_id,extractor,state,attempts,attempt_id,worker_id,lease_expires_at,page_count,pages_indexed,pages_with_text,error_code,retry_after,created_at,updated_at,finished_at FROM document_text_extractions;
DROP TABLE document_text_extractions;
ALTER TABLE document_text_extractions_next RENAME TO document_text_extractions;

-- Old Core recorded the real PDF length but considered its first 500 native pages complete.
-- Keep retained pages, OCR results and job IDs. Reopen only these incomplete source generations.
-- Fence active OCR leases as well: an old worker could otherwise finish before native extraction resumes.
UPDATE document_text_extractions AS o SET state='queued',attempts=0,finished_at=NULL,attempt_id=NULL,worker_id=NULL,lease_expires_at=NULL
  WHERE o.extractor='paddle-ocr-shared-v1' AND o.state IN ('succeeded','running') AND EXISTS
    (SELECT 1 FROM document_text_extractions n WHERE n.file_id=o.file_id AND n.source_id=o.source_id
     AND n.extractor='pdfjs-native-text-v1' AND n.state='succeeded' AND n.page_count>n.pages_indexed);
UPDATE document_text_extractions SET state='queued',attempts=0,finished_at=NULL
  WHERE extractor='pdfjs-native-text-v1' AND state='succeeded' AND page_count>pages_indexed;

CREATE INDEX document_text_extractions_queue_idx
  ON document_text_extractions(state, created_at, id)
  WHERE state IN ('queued', 'failed', 'running');

CREATE TRIGGER document_text_extractions_transition BEFORE UPDATE OF state ON document_text_extractions
WHEN OLD.state <> NEW.state
BEGIN
  SELECT CASE
    WHEN OLD.state IN ('queued', 'failed') AND NEW.state = 'running' AND NEW.attempts = OLD.attempts + 1 THEN NULL
    WHEN OLD.state = 'running' AND NEW.state='queued' AND NEW.attempts=0 THEN NULL
    WHEN OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed') THEN NULL
    ELSE RAISE(ABORT, 'invalid text extraction transition')
  END;
END;

-- Account-scoped receipts for shared Library text processing. Actual jobs, pages and leases
-- remain in document_text_extractions and derived_page_text.
CREATE TABLE library_text_processing_batches (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX library_text_processing_by_account ON library_text_processing_batches(account_id, library_id, created_at DESC, id DESC);
CREATE TABLE library_text_processing_items (
  batch_id TEXT NOT NULL REFERENCES library_text_processing_batches(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  PRIMARY KEY(batch_id,resource_id)
) STRICT;
