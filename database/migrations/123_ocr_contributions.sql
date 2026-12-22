-- Explicit per-page publication review. Personal backups never populate this ledger.
-- Approved text uses the existing immutable derived_page_text + dirty FTS queue.
CREATE TABLE ocr_contributions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  contributor TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  version INTEGER NOT NULL CHECK (version > 0),
  base_id TEXT REFERENCES ocr_contributions(id),
  text TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 200000),
  digest TEXT NOT NULL CHECK (length(digest)=64),
  state TEXT NOT NULL CHECK (state IN ('pending','approved','rejected','revoked','withdrawn')),
  created_at TEXT NOT NULL,
  reviewer_id TEXT REFERENCES accounts(id),
  reviewed_at TEXT,
  revoked_by TEXT REFERENCES accounts(id),
  revoked_at TEXT,
  FOREIGN KEY (file_id,source_id) REFERENCES document_sources(file_id,id) ON DELETE RESTRICT,
  UNIQUE(account_id,client_request_id),
  UNIQUE(file_id,source_id,physical_page,version)
) STRICT;
CREATE INDEX ocr_contribution_active ON ocr_contributions(file_id,source_id,physical_page,version DESC) WHERE state='approved';
CREATE INDEX ocr_contribution_mine ON ocr_contributions(account_id,created_at DESC,id);
CREATE INDEX ocr_contribution_review ON ocr_contributions(created_at DESC,id);
CREATE VIEW active_ocr_contributions AS
  SELECT c.id,c.file_id,c.source_id,c.physical_page,c.contributor,c.version
  FROM ocr_contributions c WHERE c.state='approved' AND NOT EXISTS (
    SELECT 1 FROM ocr_contributions newer WHERE newer.file_id=c.file_id AND newer.source_id=c.source_id
      AND newer.physical_page=c.physical_page AND newer.state='approved' AND newer.version>c.version);
CREATE TRIGGER ocr_contribution_immutable BEFORE UPDATE OF id,account_id,contributor,client_request_id,library_id,
  file_id,source_id,physical_page,version,base_id,text,digest,created_at ON ocr_contributions
BEGIN SELECT RAISE(ABORT,'contribution content is immutable'); END;
CREATE TRIGGER ocr_contribution_transition BEFORE UPDATE OF state ON ocr_contributions
WHEN NOT ((OLD.state='pending' AND NEW.state IN ('approved','rejected','withdrawn')) OR
          (OLD.state='approved' AND NEW.state='revoked'))
BEGIN SELECT RAISE(ABORT,'invalid contribution review transition'); END;
