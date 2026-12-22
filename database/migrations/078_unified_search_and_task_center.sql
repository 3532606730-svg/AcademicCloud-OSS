-- ADR-081 (V1-02 / V1-05):
-- Pluggable lightweight semantic vector cache for hybrid reranking and durable Unified Task Center checkpoints.

CREATE TABLE account_semantic_vectors (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('library_holding','page_note','evidence_card','project_memory','manuscript','translation')),
  entity_id TEXT NOT NULL CHECK(length(entity_id) BETWEEN 1 AND 128),
  title TEXT NOT NULL DEFAULT '' CHECK(length(title) <= 400),
  chunk_text TEXT NOT NULL CHECK(length(chunk_text) BETWEEN 1 AND 16000),
  vector_json TEXT NOT NULL CHECK(json_valid(vector_json) AND length(vector_json) <= 65536),
  model_id TEXT NOT NULL CHECK(length(model_id) BETWEEN 1 AND 120),
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, entity_type, entity_id, model_id)
) STRICT;

CREATE INDEX idx_account_semantic_vectors_acc
  ON account_semantic_vectors(account_id, entity_type, updated_at DESC);

CREATE TABLE unified_task_checkpoints (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  task_kind TEXT NOT NULL CHECK(task_kind IN ('agent_run','ocr_book','subscription_check','batch_import','translation_batch')),
  external_ref_id TEXT CHECK(external_ref_id IS NULL OR length(external_ref_id) <= 128),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','running','paused','awaiting_confirmation','completed','failed','cancelled')),
  progress_current INTEGER NOT NULL DEFAULT 0 CHECK(progress_current >= 0),
  progress_total INTEGER NOT NULL DEFAULT 0 CHECK(progress_total >= 0),
  summary TEXT NOT NULL DEFAULT '' CHECK(length(summary) <= 2000),
  error_message TEXT CHECK(error_message IS NULL OR length(error_message) <= 2000),
  estimated_cost_usd REAL NOT NULL DEFAULT 0.0 CHECK(estimated_cost_usd >= 0.0),
  actual_cost_usd REAL NOT NULL DEFAULT 0.0 CHECK(actual_cost_usd >= 0.0),
  budget_cap_usd REAL NOT NULL DEFAULT 0.0 CHECK(budget_cap_usd >= 0.0),
  checkpoint_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(checkpoint_json) AND length(checkpoint_json) <= 131072),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
) STRICT;

CREATE INDEX idx_unified_task_checkpoints_acc
  ON unified_task_checkpoints(account_id, status, updated_at DESC);
