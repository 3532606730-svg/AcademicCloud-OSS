-- Wording and authorship remain in the existing immutable passage history.
CREATE TABLE shared_passage_suggestions (
  version_id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL,
  decision TEXT CHECK(decision IN ('accepted','rejected')),
  reviewer_id TEXT REFERENCES accounts(id), decision_request TEXT,
  reviewed_revision INTEGER CHECK(reviewed_revision>0), reviewed_at TEXT, applied_id TEXT,
  FOREIGN KEY(passage_id,version_id) REFERENCES shared_passage_versions(passage_id,id),
  FOREIGN KEY(passage_id,applied_id) REFERENCES shared_passage_versions(passage_id,id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE(reviewer_id,decision_request), UNIQUE(applied_id),
  CHECK((decision IS NULL AND reviewer_id IS NULL AND decision_request IS NULL AND reviewed_revision IS NULL AND reviewed_at IS NULL AND applied_id IS NULL)
     OR (decision IS NOT NULL AND reviewer_id IS NOT NULL AND decision_request IS NOT NULL AND reviewed_revision IS NOT NULL AND reviewed_at IS NOT NULL
       AND ((decision='accepted' AND applied_id IS NOT NULL) OR (decision='rejected' AND applied_id IS NULL))))
) STRICT;
CREATE INDEX current_passage_suggestions ON shared_passage_suggestions(passage_id) WHERE decision IS NULL;
CREATE TRIGGER shared_suggestion_requires_draft BEFORE INSERT ON shared_passage_suggestions
WHEN NEW.decision IS NOT NULL OR NOT EXISTS(SELECT 1 FROM shared_passage_versions WHERE id=NEW.version_id AND passage_id=NEW.passage_id AND revision IS NULL AND merged_id IS NULL AND restored_id IS NULL)
BEGIN SELECT RAISE(ABORT,'suggestion requires an authored proposal'); END;
CREATE TRIGGER shared_suggestion_decision BEFORE UPDATE ON shared_passage_suggestions
WHEN OLD.decision IS NOT NULL OR NEW.version_id!=OLD.version_id OR NEW.passage_id!=OLD.passage_id OR NEW.decision IS NULL
  OR NOT EXISTS(SELECT 1 FROM shared_passage_versions v JOIN shared_manuscript_passages p ON p.id=v.passage_id
    WHERE v.id=OLD.version_id AND p.closed_at IS NULL AND NEW.reviewer_id IN(p.owner_account_id,p.reader_account_id) AND NEW.reviewer_id!=v.author_id)
  OR (NEW.applied_id IS NOT NULL AND EXISTS(SELECT 1 FROM shared_passage_versions WHERE id=NEW.applied_id))
BEGIN SELECT RAISE(ABORT,'invalid suggestion decision'); END;
-- The deferred FK permits recording consent first. Older edit handlers cannot consume a suggestion as a competing draft.
CREATE TRIGGER require_review_for_suggested_version BEFORE INSERT ON shared_passage_versions
WHEN (EXISTS(SELECT 1 FROM shared_passage_suggestions WHERE version_id=NEW.merged_id)
   OR EXISTS(SELECT 1 FROM shared_passage_suggestions WHERE applied_id=NEW.id))
  AND NOT EXISTS(SELECT 1 FROM shared_passage_suggestions s WHERE s.version_id=NEW.merged_id AND s.passage_id=NEW.passage_id
    AND s.decision='accepted' AND s.applied_id=NEW.id AND s.reviewer_id=NEW.author_id
    AND s.reviewed_revision=NEW.base_revision AND NEW.revision=NEW.base_revision+1)
BEGIN SELECT RAISE(ABORT,'suggested wording requires co-author review'); END;
CREATE TRIGGER retain_shared_suggestion BEFORE DELETE ON shared_passage_suggestions
BEGIN SELECT RAISE(ABORT,'retain the attributed decision'); END;
