-- Attach intake intent to the ordinary resumable upload reservation.
CREATE TABLE personal_research_inbox_uploads (
  file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  resolution TEXT CHECK (resolution IN ('new_record', 'existing_record')),
  existing_library_id TEXT,
  existing_file_id TEXT,
  existing_source_id TEXT,
  FOREIGN KEY (existing_file_id, existing_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK (
    (resolution IS 'existing_record' AND existing_library_id IS NOT NULL AND existing_file_id IS NOT NULL AND existing_source_id IS NOT NULL)
    OR (resolution IS NOT 'existing_record' AND existing_library_id IS NULL AND existing_file_id IS NULL AND existing_source_id IS NULL)
  )
) STRICT;
