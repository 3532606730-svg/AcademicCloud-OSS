-- A human catalogue import can supersede one pending job without stopping
-- its batch. Keep the original attempt for history and exclude it from claims.
ALTER TABLE derived_compute_jobs ADD COLUMN catalogue_stopped_at TEXT
  CHECK (catalogue_stopped_at IS NULL OR
    (kind='metadata_suggestion' AND state='queued' AND lease_expires_at IS NULL AND compute_worker_id IS NULL));

CREATE TRIGGER catalogue_stopped_retry AFTER UPDATE OF active_attempt_id ON derived_compute_jobs
WHEN OLD.catalogue_stopped_at IS NOT NULL AND NEW.catalogue_stopped_at IS NULL
BEGIN
  UPDATE catalog_existing_jobs SET detached=1 WHERE job_id=NEW.id AND detached=0;
  UPDATE derived_compute_jobs SET catalog_batch_sequence=NULL WHERE id=NEW.id;
END;
