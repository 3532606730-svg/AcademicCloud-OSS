-- Versioned per-owner, per-edition authority. No row means no delegation.
CREATE TABLE ocr_review_policies (
  owner_id TEXT NOT NULL REFERENCES accounts(id), auth_revision INTEGER NOT NULL,
  file_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), profile_id TEXT NOT NULL, model_id TEXT NOT NULL,
  max_changes INTEGER NOT NULL CHECK(max_changes BETWEEN 1 AND 10),
  budget_micros INTEGER NOT NULL CHECK(budget_micros BETWEEN 0 AND 1000000000),
  max_calls INTEGER NOT NULL CHECK(max_calls BETWEEN 1 AND 10000), created_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,file_id,source_id,revision),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;
CREATE TABLE ocr_contribution_reviews (
  contribution_id TEXT NOT NULL REFERENCES ocr_contributions(id),
  owner_id TEXT NOT NULL, file_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL,
  source_page_digest TEXT NOT NULL, image_digest TEXT NOT NULL, review_id TEXT UNIQUE NOT NULL,
  outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)), finished_at TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(contribution_id),
  FOREIGN KEY(owner_id,file_id,source_id,revision) REFERENCES ocr_review_policies(owner_id,file_id,source_id,revision)
) STRICT;
CREATE INDEX ocr_review_usage ON ocr_contribution_reviews(owner_id,file_id,source_id,revision);

-- Restoration creates an attributed successor without changing a revoked record.
ALTER TABLE ocr_contributions ADD COLUMN restored_from TEXT REFERENCES ocr_contributions(id);
CREATE UNIQUE INDEX ocr_contribution_restored ON ocr_contributions(restored_from) WHERE restored_from IS NOT NULL;
CREATE TRIGGER ocr_contribution_restoration_immutable BEFORE UPDATE OF restored_from ON ocr_contributions
BEGIN SELECT RAISE(ABORT,'restoration origin is immutable'); END;
