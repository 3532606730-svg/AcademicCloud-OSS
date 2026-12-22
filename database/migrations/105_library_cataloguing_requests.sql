-- The cursor and summary resume the traversal. Work and results remain in derived_jobs and suggestion_runs.
CREATE TABLE library_cataloguing_requests (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  filter TEXT NOT NULL CHECK(filter IN ('uncatalogued','incomplete')),
  cursor TEXT,
  submitted INTEGER NOT NULL CHECK(submitted IN (0,1)),
  counts_json TEXT NOT NULL CHECK(json_valid(counts_json))
) STRICT;
