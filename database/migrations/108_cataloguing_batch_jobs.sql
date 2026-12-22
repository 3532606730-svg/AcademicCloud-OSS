-- A batch exists from submission, even before the worker writes its first book.
CREATE TABLE catalog_history_batches (
  sequence INTEGER PRIMARY KEY,
  actor_id TEXT NOT NULL REFERENCES accounts(id),
  library_id TEXT NOT NULL REFERENCES libraries(id),
  batch_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  stopped_at TEXT,
  UNIQUE (actor_id, library_id, batch_id)
) STRICT;
INSERT INTO catalog_history_batches(sequence,actor_id,library_id,batch_id,created_at)
  SELECT MAX(change_id),actor_id,library_id,batch_id,MAX(applied_at) FROM catalog_batch_changes
  GROUP BY actor_id,library_id,batch_id ORDER BY MAX(change_id);
CREATE INDEX catalog_history_pages ON catalog_history_batches(actor_id,library_id,sequence DESC);
ALTER TABLE derived_compute_jobs ADD COLUMN catalog_batch_sequence INTEGER REFERENCES catalog_history_batches(sequence);
CREATE INDEX derived_catalog_batch_jobs ON derived_compute_jobs(catalog_batch_sequence,state) WHERE catalog_batch_sequence IS NOT NULL;
-- A worker reclaim continues the same user's request. A fresh retry of a terminal job belongs to its new submitter.
CREATE TRIGGER derived_catalog_new_submission AFTER UPDATE OF active_attempt_id ON derived_compute_jobs
WHEN OLD.state='failed' AND NEW.state='queued' AND OLD.catalog_batch_sequence IS NOT NULL
BEGIN UPDATE derived_compute_jobs SET catalog_batch_sequence=NULL WHERE id=NEW.id; END;

-- A reviewed suggestion can be reopened only while undoing its exact accepted change.
ALTER TABLE catalog_batch_changes ADD COLUMN accepted_run_id TEXT;
ALTER TABLE catalog_batch_changes ADD COLUMN accepted_from_status TEXT
  CHECK ((accepted_run_id IS NULL AND accepted_from_status IS NULL)
    OR (accepted_run_id IS NOT NULL AND accepted_from_status IS NOT NULL AND accepted_from_status IN ('ready','ambiguous')));
DROP TRIGGER scholarly_metadata_suggestion_runs_status_guard_update;
CREATE TRIGGER scholarly_metadata_suggestion_runs_status_guard_update BEFORE UPDATE OF status ON scholarly_metadata_suggestion_runs
WHEN NEW.status <> OLD.status AND NOT (
  (NEW.status='accepted' AND OLD.status IN ('ready','ambiguous'))
  OR (NEW.status='stale' AND OLD.status IN ('ready','ambiguous','no_suggestions','ocr_deferred','unsupported'))
  OR (OLD.status='accepted' AND EXISTS (SELECT 1 FROM catalog_batch_changes c
    WHERE c.domain_id=OLD.owner_domain_id AND c.record_id=OLD.record_id AND c.undo_state='restoring'
      AND c.accepted_run_id=OLD.id AND c.accepted_from_status=NEW.status)))
BEGIN SELECT RAISE(ABORT,'invalid suggestion run status transition'); END;
