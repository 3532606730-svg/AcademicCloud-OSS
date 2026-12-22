-- Snapshot of code points whose NFKC + OpenCC projection differs under
-- foldHistoricalVariants, including compatibility forms. Reuse the existing
-- shared initialization and account-scoped private refresh queues.
INSERT OR IGNORE INTO derived_page_text_dirty (page_rowid)
  SELECT rowid FROM derived_page_text WHERE text GLOB '*[偁剳効勅勑圀圗塡寔寳嶋廻彊彜彞敇敍欤歟氊濶畣畧畱畺秊窴筭羗荅菓蘓衞襍躰軆逰邨銕鍳鐡閇隣麤秊隣圗寳]*';
INSERT OR IGNORE INTO personal_ocr_correction_dirty (result_rowid)
  SELECT rowid FROM personal_local_ocr_results
  WHERE corrected_text IS NOT NULL AND corrected_text GLOB '*[偁剳効勅勑圀圗塡寔寳嶋廻彊彜彞敇敍欤歟氊濶畣畧畱畺秊窴筭羗荅菓蘓衞襍躰軆逰邨銕鍳鐡閇隣麤秊隣圗寳]*';
