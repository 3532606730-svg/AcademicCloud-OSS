-- A library message points to the exact edition. The attachment never grants library access.
CREATE TABLE direct_discussion_holdings (
  message_id TEXT PRIMARY KEY REFERENCES discussion_messages(id) ON DELETE CASCADE,
  library_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_version_id TEXT NOT NULL,
  physical_page INTEGER CHECK(physical_page BETWEEN 1 AND 1000000)
) STRICT;
