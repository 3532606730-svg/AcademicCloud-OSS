-- Preserve each explicitly published passage and its existing signed revisions.
DROP INDEX current_shared_passage;
CREATE UNIQUE INDEX current_shared_paragraph
  ON shared_manuscript_passages(shared_id, reader_account_id, manuscript_id, block_id)
  WHERE closed_at IS NULL;
CREATE INDEX shared_passage_selection
  ON shared_manuscript_passages(shared_id, reader_account_id, project_source_id, source_id)
  WHERE closed_at IS NULL;
