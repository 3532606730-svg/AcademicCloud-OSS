-- Desktop OCR retention starts with a metadata-only request. Text rows exist only
-- after explicit approval and an atomic upload from the originating account.
CREATE TABLE desktop_ocr_retention_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  auth_revision INTEGER NOT NULL CHECK (auth_revision >= 0),
  client_request_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL CHECK (length(manifest_json) <= 2048 AND json_valid(manifest_json)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'withdrawn', 'stored')),
  reviewer_account_id TEXT REFERENCES accounts(id) ON DELETE RESTRICT,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  reviewed_at TEXT,
  withdrawn_at TEXT,
  stored_at TEXT,
  upload_digest TEXT CHECK (upload_digest IS NULL OR length(upload_digest) = 64),
  UNIQUE (account_id, client_request_id),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK ((reviewed_at IS NULL) = (reviewer_account_id IS NULL)),
  CHECK (state NOT IN ('approved', 'rejected', 'stored') OR reviewed_at IS NOT NULL),
  CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  CHECK ((state = 'stored') = (stored_at IS NOT NULL) AND (stored_at IS NULL) = (upload_digest IS NULL))
) STRICT;

CREATE INDEX desktop_ocr_retention_requests_owner_queue
  ON desktop_ocr_retention_requests(state, id, expires_at);
CREATE INDEX desktop_ocr_retention_requests_account_source
  ON desktop_ocr_retention_requests(account_id, file_id, source_id, id);

CREATE TABLE desktop_ocr_retained_pages (
  request_id TEXT NOT NULL REFERENCES desktop_ocr_retention_requests(id) ON DELETE RESTRICT,
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 16000),
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  PRIMARY KEY (request_id, physical_page)
) STRICT;
