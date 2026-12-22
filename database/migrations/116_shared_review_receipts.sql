-- A workstation's approval and run records stay local. The shared service
-- retains only request fingerprints and the minimal result needed for recovery.
CREATE TABLE shared_review_receipts (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  operation_key TEXT NOT NULL,
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  review_digest TEXT NOT NULL CHECK(length(review_digest)=64),
  target_digest TEXT NOT NULL CHECK(length(target_digest)=64),
  input_digest TEXT NOT NULL CHECK(length(input_digest)=64),
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  result_digest TEXT NOT NULL CHECK(length(result_digest)=64),
  PRIMARY KEY(account_id, operation_key)
) STRICT;
