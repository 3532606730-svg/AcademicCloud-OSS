-- Private metadata-only OCR observations. No image, recognized text, secret,
-- signed URL or arbitrary engine exception is retained in these event tables.
CREATE TABLE personal_local_ocr_request_events (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  job_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 3),
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK(physical_page BETWEEN 1 AND 1000000),
  state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed','cancelled')),
  error_code TEXT,
  attempt_id TEXT,
  result_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(account_id,job_id,sequence),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;
CREATE INDEX personal_local_ocr_request_events_account_time
  ON personal_local_ocr_request_events(account_id,recorded_at,job_id);
CREATE TRIGGER personal_local_ocr_request_event_immutable BEFORE UPDATE ON personal_local_ocr_request_events
BEGIN SELECT RAISE(ABORT,'OCR diagnostic events cannot be rewritten'); END;
-- Completed single-page task metadata has bounded retention in its repository.
-- Deleting an old diagnostic history never deletes the OCR result/source.

CREATE TABLE personal_local_ocr_book_events (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  job_id TEXT NOT NULL REFERENCES personal_local_ocr_book_jobs(id),
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 2048),
  event_kind TEXT NOT NULL CHECK(event_kind IN ('snapshot','created','state_changed','page_saved')),
  state TEXT NOT NULL CHECK(state IN ('queued','running','paused','failed','cancelled','succeeded')),
  error_code TEXT,
  failed_physical_page INTEGER,
  physical_page INTEGER,
  attempt_id TEXT,
  result_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(account_id,job_id,sequence)
) STRICT;
CREATE INDEX personal_local_ocr_book_events_job_head ON personal_local_ocr_book_events(job_id,sequence);
CREATE TRIGGER personal_local_ocr_book_event_immutable BEFORE UPDATE ON personal_local_ocr_book_events
BEGIN SELECT RAISE(ABORT,'OCR book events cannot be rewritten'); END;
CREATE TRIGGER personal_local_ocr_book_event_retain BEFORE DELETE ON personal_local_ocr_book_events
BEGIN SELECT RAISE(ABORT,'OCR book event history is retained'); END;

-- Existing tasks have a current snapshot, never an invented historical trace.
INSERT INTO personal_local_ocr_book_events
SELECT account_id,id,1,'snapshot',state,error_code,failed_physical_page,NULL,attempt_id,NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM personal_local_ocr_book_jobs;

CREATE TRIGGER personal_local_ocr_book_event_created AFTER INSERT ON personal_local_ocr_book_jobs
BEGIN
  INSERT INTO personal_local_ocr_book_events VALUES
    (NEW.account_id,NEW.id,1,'created',NEW.state,NEW.error_code,NEW.failed_physical_page,NULL,NEW.attempt_id,NULL,NEW.updated_at);
END;
CREATE TRIGGER personal_local_ocr_book_event_changed AFTER UPDATE ON personal_local_ocr_book_jobs
WHEN NEW.state IS NOT OLD.state OR NEW.error_code IS NOT OLD.error_code
  OR NEW.failed_physical_page IS NOT OLD.failed_physical_page OR NEW.attempt_id IS NOT OLD.attempt_id
BEGIN
  INSERT INTO personal_local_ocr_book_events
  SELECT NEW.account_id,NEW.id,COALESCE(max(sequence),0)+1,'state_changed',NEW.state,NEW.error_code,
    NEW.failed_physical_page,NULL,COALESCE(NEW.attempt_id,OLD.attempt_id),NULL,NEW.updated_at
  FROM personal_local_ocr_book_events WHERE job_id=NEW.id HAVING COALESCE(max(sequence),0)<2048;
END;
CREATE TRIGGER personal_local_ocr_book_event_page AFTER INSERT ON personal_local_ocr_book_page_receipts
BEGIN
  INSERT INTO personal_local_ocr_book_events
  SELECT j.account_id,j.id,(SELECT COALESCE(max(sequence),0)+1 FROM personal_local_ocr_book_events WHERE job_id=j.id),
    'page_saved',j.state,NULL,NULL,NEW.physical_page,NEW.accepted_attempt_id,NEW.result_id,NEW.created_at
  FROM personal_local_ocr_book_jobs j WHERE j.id=NEW.job_id
    AND (SELECT count(*) FROM personal_local_ocr_book_events WHERE job_id=j.id)<2048;
END;
