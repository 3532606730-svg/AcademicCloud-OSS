-- ADR-014 / ADR-078. Private triage over a pinned source. No file ownership.
CREATE TABLE personal_research_inbox (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'project', 'archived', 'discarded')),
  project_id TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, library_id, file_id, source_id),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (project_id, account_id) REFERENCES research_projects(id, account_id) ON DELETE RESTRICT,
  CHECK ((state = 'project') = (project_id IS NOT NULL))
) STRICT;

CREATE INDEX personal_research_inbox_newest
  ON personal_research_inbox (account_id, created_at DESC, id DESC);
