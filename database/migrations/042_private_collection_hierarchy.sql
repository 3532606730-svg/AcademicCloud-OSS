-- Optional account-private hierarchy; existing collections remain roots.
CREATE TABLE personal_collection_parents (
  account_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  PRIMARY KEY (account_id, collection_id),
  CHECK (collection_id != parent_id),
  FOREIGN KEY (account_id, collection_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, parent_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX personal_collection_parents_parent ON personal_collection_parents(account_id, parent_id, collection_id);
