-- A follower observes a submission, not all future attempts for the same PDF.
-- Keep the link for history. Only a terminal retry transfers the work.
ALTER TABLE catalog_existing_jobs ADD COLUMN detached INTEGER NOT NULL DEFAULT 0 CHECK(detached IN (0,1));

-- Preserve earlier links. Batch creation order does not tell us when a paged
-- scan reached this job. Lease recovery also rotates the attempt ID.
CREATE TRIGGER catalog_followed_job_retry AFTER UPDATE OF active_attempt_id ON derived_compute_jobs
WHEN OLD.state='failed' AND NEW.state='queued' AND NEW.kind='metadata_suggestion'
BEGIN
  UPDATE catalog_existing_jobs SET detached=1 WHERE job_id=NEW.id AND detached=0;
END;
