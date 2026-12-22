-- Existing receipts cover the entire library. Selected requests bind the same receipt to an exact set of editions.
ALTER TABLE library_text_processing_batches ADD COLUMN selection_json TEXT CHECK(selection_json IS NULL OR json_valid(selection_json));
ALTER TABLE library_cataloguing_requests ADD COLUMN selection_json TEXT CHECK(selection_json IS NULL OR json_valid(selection_json));
