-- Bounded account-private keyset scans for execution recovery.
CREATE INDEX research_agent_receipts_recovery ON research_agent_operation_receipts(account_id, operation, committed_at DESC, id DESC);
