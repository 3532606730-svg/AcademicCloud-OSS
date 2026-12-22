-- A request can follow work started earlier without gaining the right to stop or undo it.
-- Older receipts contain totals only. Their original job identities cannot be reconstructed.
CREATE TABLE catalog_existing_jobs (
  batch_sequence INTEGER NOT NULL REFERENCES catalog_history_batches(sequence) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES derived_compute_jobs(id) ON DELETE CASCADE,
  PRIMARY KEY (batch_sequence, job_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX catalog_existing_job_batches ON catalog_existing_jobs(job_id);
