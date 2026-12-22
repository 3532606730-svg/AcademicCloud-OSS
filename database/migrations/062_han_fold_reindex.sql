-- 062: re-index page text and private OCR corrections after the tokenizer began folding traditional and simplified Han characters
-- (ADR-059 amendment, 8 November 2026). Index terms are computed in JavaScript, so this migration only marks every row dirty:
-- - shared page text: the explicit initializer (db:initialize) re-indexes all dirty pages before the service starts serving;
-- - private corrections: each account's search refreshes its dirty rows, as for any edited correction.
-- No row, text or identity changes. Old terms stay in place until a row is refreshed.
INSERT OR IGNORE INTO derived_page_text_dirty (page_rowid) SELECT rowid FROM derived_page_text;
INSERT OR IGNORE INTO personal_ocr_correction_dirty (result_rowid) SELECT rowid FROM personal_local_ocr_results WHERE corrected_text IS NOT NULL;
