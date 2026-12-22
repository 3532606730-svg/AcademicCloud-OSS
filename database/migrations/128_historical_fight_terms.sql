-- Only these three source characters acquire a new search projection.
-- Keep original text and let each account refresh its own corrections.
INSERT OR IGNORE INTO derived_page_text_dirty (page_rowid)
  SELECT rowid FROM derived_page_text WHERE text GLOB '*[鬬鬪鬭]*';
INSERT OR IGNORE INTO personal_ocr_correction_dirty (result_rowid)
  SELECT rowid FROM personal_local_ocr_results
  WHERE corrected_text IS NOT NULL AND corrected_text GLOB '*[鬬鬪鬭]*';
