-- Refresh the existing shared index during initialization and each private
-- correction under its own account on first use (same lifecycle as 062).
INSERT OR IGNORE INTO derived_page_text_dirty (page_rowid) SELECT rowid FROM derived_page_text;
INSERT OR IGNORE INTO personal_ocr_correction_dirty (result_rowid)
  SELECT rowid FROM personal_local_ocr_results WHERE corrected_text IS NOT NULL;
