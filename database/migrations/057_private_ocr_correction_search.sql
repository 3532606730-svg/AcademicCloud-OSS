PRAGMA foreign_keys = ON;

-- Rebuildable, account-private search projection. No private term enters the
-- shared page index. Ranking uses per-row term counts, never private BM25.
CREATE VIRTUAL TABLE personal_ocr_correction_fts USING fts5(
  terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'
);
CREATE TABLE personal_ocr_correction_search (
  result_rowid INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  result_id TEXT NOT NULL UNIQUE REFERENCES personal_local_ocr_results(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1),
  token_counts_json TEXT NOT NULL CHECK(json_valid(token_counts_json)),
  token_count INTEGER NOT NULL CHECK(token_count>=0)
) STRICT;
CREATE TABLE personal_ocr_correction_dirty (result_rowid INTEGER PRIMARY KEY) STRICT;
INSERT INTO personal_ocr_correction_dirty SELECT rowid FROM personal_local_ocr_results WHERE corrected_text IS NOT NULL;
CREATE TRIGGER personal_ocr_correction_insert AFTER INSERT ON personal_local_ocr_results
WHEN NEW.corrected_text IS NOT NULL
BEGIN INSERT OR IGNORE INTO personal_ocr_correction_dirty VALUES(NEW.rowid); END;
CREATE TRIGGER personal_ocr_correction_update AFTER UPDATE OF corrected_text,revision ON personal_local_ocr_results
BEGIN INSERT OR IGNORE INTO personal_ocr_correction_dirty VALUES(NEW.rowid); END;
CREATE TRIGGER personal_ocr_correction_delete AFTER DELETE ON personal_local_ocr_results
BEGIN
  DELETE FROM personal_ocr_correction_fts WHERE rowid=OLD.rowid;
  DELETE FROM personal_ocr_correction_search WHERE result_rowid=OLD.rowid;
  DELETE FROM personal_ocr_correction_dirty WHERE result_rowid=OLD.rowid;
END;
CREATE INDEX personal_ocr_correction_account ON personal_ocr_correction_search(account_id,result_id,revision);
