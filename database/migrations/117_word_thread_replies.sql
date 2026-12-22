-- Native Word threads live in the edition, not in the accounts or messages
-- tables. Only authenticated replies have membership, notification and audit rows.
ALTER TABLE shared_manuscript_suggestions ADD COLUMN word_parent_key TEXT
  CHECK(word_parent_key IS NULL OR
    (parent_id IS NULL AND kind='comment' AND length(word_parent_key)=69 AND substr(word_parent_key,1,5)='word_'));
