CREATE TABLE canonical_metadata_operation_receipts (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  operation_key TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  proposal_digest TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  metadata_version TEXT NOT NULL,
  PRIMARY KEY (account_id, operation_key)
) STRICT;
