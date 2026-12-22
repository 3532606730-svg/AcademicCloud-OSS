-- Prior grants may check pages, but publication requires an explicit new grant.
ALTER TABLE ocr_review_policies
  ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0
  CHECK(auto_approve IN (0,1) AND (auto_approve=0 OR enabled=1));
