-- ADR-081 (V1-05):
-- Account-private Academic Subscriptions & Continuous Monitoring with strict zero-surprise budget caps.

CREATE TABLE academic_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 240),
  kind TEXT NOT NULL CHECK(kind IN ('scholar','keyword','journal','publisher','institution','rss_feed','database_query')),
  query_or_url TEXT NOT NULL CHECK(length(query_or_url) BETWEEN 1 AND 2048),
  source_keys_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_keys_json) AND length(source_keys_json) <= 4096),
  check_interval_minutes INTEGER NOT NULL DEFAULT 1440 CHECK(check_interval_minutes BETWEEN 30 AND 43200),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  max_llm_cost_usd REAL NOT NULL DEFAULT 0.0 CHECK(max_llm_cost_usd >= 0.0 AND max_llm_cost_usd <= 10.0),
  target_project_id TEXT,
  last_checked_at TEXT,
  last_status TEXT NOT NULL DEFAULT 'never_run' CHECK(length(last_status) BETWEEN 1 AND 64),
  last_error TEXT CHECK(last_error IS NULL OR length(last_error) <= 500),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE(id, account_id)
) STRICT;

CREATE INDEX idx_academic_subscriptions_acc
  ON academic_subscriptions(account_id, archived_at, active, updated_at DESC);

CREATE TABLE academic_subscription_items (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  dedup_key TEXT NOT NULL CHECK(length(dedup_key) BETWEEN 1 AND 256),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 600),
  creators_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(creators_json) AND length(creators_json) <= 8192),
  published_date TEXT CHECK(published_date IS NULL OR length(published_date) <= 40),
  container TEXT CHECK(container IS NULL OR length(container) <= 400),
  doi TEXT CHECK(doi IS NULL OR length(doi) <= 256),
  url TEXT CHECK(url IS NULL OR length(url) <= 2048),
  snippet TEXT NOT NULL DEFAULT '' CHECK(length(snippet) <= 4000),
  source_label TEXT NOT NULL CHECK(length(source_label) BETWEEN 1 AND 120),
  relevance_note TEXT NOT NULL DEFAULT '' CHECK(length(relevance_note) <= 1000),
  triage_status TEXT NOT NULL DEFAULT 'unread' CHECK(triage_status IN ('unread','inbox','project','dismissed')),
  triaged_inbox_id TEXT,
  triaged_project_source_id TEXT,
  discovered_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(subscription_id, account_id) REFERENCES academic_subscriptions(id, account_id) ON DELETE RESTRICT,
  UNIQUE(subscription_id, dedup_key)
) STRICT;

CREATE INDEX idx_academic_subscription_items_acc
  ON academic_subscription_items(account_id, triage_status, discovered_at DESC);
