-- Generated from reviewed migrations 001-066. Do not edit directly.

CREATE TABLE personal_collection_parents (
  account_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  PRIMARY KEY (account_id, collection_id),
  CHECK (collection_id != parent_id),
  FOREIGN KEY (account_id, collection_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, parent_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_tags (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (account_id, id)
) STRICT;

CREATE TABLE personal_resource_tags (
  account_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, tag_id, file_id),
  FOREIGN KEY (account_id, tag_id) REFERENCES personal_tags(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE library_resource_relations (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  parent_file_id TEXT NOT NULL,
  parent_source_id TEXT NOT NULL,
  child_file_id TEXT NOT NULL,
  child_source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('attachment', 'alternate_scan', 'edition', 'translation', 'transcription', 'version')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  detached_at TEXT CHECK (detached_at IS NULL OR length(detached_at) > 0),
  CHECK (parent_file_id != child_file_id),
  FOREIGN KEY (parent_file_id, parent_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (child_file_id, child_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ai_gateway_role_bindings (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation', 'ocr', 'vision', 'embedding', 'reranking')),
  profile_id TEXT,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  PRIMARY KEY (account_id, role),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ai_gateway_probe_capabilities (
  capability TEXT PRIMARY KEY CHECK (length(capability) BETWEEN 1 AND 32 AND capability NOT GLOB '*[^a-z_]*')
) STRICT;

CREATE TABLE ai_gateway_execution_approvals (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 64 AND 4096),
  daily_run_limit INTEGER NOT NULL CHECK (daily_run_limit BETWEEN 1 AND 500),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  approved_at TEXT NOT NULL CHECK (length(approved_at) > 0),
  revoked_at TEXT CHECK (revoked_at IS NULL OR length(revoked_at) > 0),
  PRIMARY KEY (account_id, profile_id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ai_gateway_presets (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  instruction TEXT NOT NULL CHECK (length(instruction) BETWEEN 1 AND 4000),
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  PRIMARY KEY (account_id, id)
) STRICT;

CREATE TABLE ai_gateway_execution_runs (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  action TEXT NOT NULL CHECK (action IN ('translate', 'explain', 'summarize', 'preset', 'ask', 'ask_library', 'research')),
  preset_id TEXT,
  preset_revision INTEGER CHECK (preset_revision BETWEEN 1 AND 9007199254740990),
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation', 'ocr', 'vision', 'embedding', 'reranking')),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 64 AND 4096),
  input_chars INTEGER NOT NULL CHECK (input_chars BETWEEN 1 AND 16000 AND (action IN ('ask', 'ask_library') OR input_chars <= 8000)),
  streamed INTEGER NOT NULL CHECK (streamed IN (0, 1)),
  started_at TEXT NOT NULL CHECK (length(started_at) > 0),
  deadline_at TEXT NOT NULL CHECK (deadline_at > started_at),
  finished_at TEXT CHECK (finished_at IS NULL OR finished_at >= started_at),
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'cancelled', 'failed', 'interrupted')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'incomplete_output', 'refused',
    'interrupted', 'source_changed')),
  finish TEXT CHECK (finish IN ('stop', 'length')),
  input_tokens INTEGER CHECK (input_tokens BETWEEN 0 AND 9007199254740990),
  output_tokens INTEGER CHECK (output_tokens BETWEEN 0 AND 9007199254740990),
  output_chars INTEGER CHECK (output_chars BETWEEN 0 AND 1000000),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, preset_id) REFERENCES ai_gateway_presets(account_id, id) ON DELETE RESTRICT,
  CHECK ((action = 'preset') = (preset_id IS NOT NULL AND preset_revision IS NOT NULL)),
  CHECK (preset_id IS NOT NULL OR preset_revision IS NULL),
  CHECK (action NOT IN ('ask', 'ask_library', 'research') OR (preset_id IS NULL AND preset_revision IS NULL)),
  CHECK ((state = 'pending' AND finished_at IS NULL AND reason_code IS NULL AND finish IS NULL)
    OR (state = 'completed' AND finished_at IS NOT NULL AND reason_code IS NULL AND finish IS NOT NULL)
    OR (state IN ('cancelled', 'failed', 'interrupted') AND finished_at IS NOT NULL AND reason_code IS NOT NULL AND finish IS NULL))
) STRICT;

CREATE TABLE research_source_definitions (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  origin TEXT NOT NULL CHECK (origin GLOB 'https://*' AND length(origin) BETWEEN 9 AND 2048),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json) AND length(manifest_json) BETWEEN 2 AND 32768),
  template_key TEXT CHECK (template_key IS NULL OR template_key IN ('crossref_works', 'openalex_works')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (account_id, id)
) STRICT;

CREATE TABLE research_source_accounts (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  definition_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('none', 'configured', 'revoked')),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, definition_id) REFERENCES research_source_definitions(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_source_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  PRIMARY KEY (account_id, source_account_id),
  FOREIGN KEY (account_id, source_account_id) REFERENCES research_source_accounts(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_source_searches (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  source_account_id TEXT NOT NULL,
  definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 60000),
  status TEXT NOT NULL CHECK (status IN ('ok', 'no_results', 'auth_failed', 'rate_limited', 'unavailable', 'timeout',
    'invalid_response', 'egress_denied', 'circuit_open', 'cancelled')),
  result_count INTEGER NOT NULL CHECK (result_count BETWEEN 0 AND 100),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, source_account_id) REFERENCES research_source_accounts(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE derived_page_text (
  id                TEXT PRIMARY KEY,
  file_id           TEXT NOT NULL,
  source_id         TEXT NOT NULL,
  physical_page     INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  derivation        TEXT NOT NULL CHECK (derivation IN ('native_text','ocr_machine','donated_transcription')),
  engine_id         TEXT,
  engine_version    TEXT,
  model_version     TEXT,
  producer_revision TEXT NOT NULL,
  text              TEXT NOT NULL CHECK (length(text) <= 200000),
  text_digest       TEXT NOT NULL CHECK (length(text_digest) = 64),
  line_geometry     TEXT CHECK (line_geometry IS NULL OR json_valid(line_geometry)),
  confidence        REAL,
  truncated         INTEGER NOT NULL CHECK (truncated IN (0,1)),
  recorded_at       TEXT NOT NULL,
  UNIQUE (file_id, source_id, physical_page, derivation, producer_revision),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE document_text_extractions (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^A-Za-z0-9_-]*'),
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  -- ADR-062 widens this unreleased table in place: shared machine OCR jobs share the queue with native extraction.
  extractor TEXT NOT NULL CHECK (extractor IN ('pdfjs-native-text-v1', 'paddle-ocr-shared-v1')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  attempt_id TEXT CHECK (attempt_id IS NULL OR (length(attempt_id) BETWEEN 1 AND 128 AND attempt_id NOT GLOB '*[^A-Za-z0-9_-]*')),
  worker_id TEXT CHECK (worker_id IS NULL OR (length(worker_id) BETWEEN 1 AND 128 AND worker_id NOT GLOB '*[^A-Za-z0-9_.-]*')),
  lease_expires_at TEXT,
  page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 0 AND 1000000),
  pages_indexed INTEGER CHECK (pages_indexed IS NULL OR pages_indexed BETWEEN 0 AND 500),
  pages_with_text INTEGER CHECK (pages_with_text IS NULL OR pages_with_text BETWEEN 0 AND 500),
  error_code TEXT CHECK (error_code IS NULL OR error_code IN ('invalid_pdf', 'encrypted_pdf', 'source_unavailable', 'timeout', 'limit_exceeded', 'internal_error',
    'engine_unavailable')),
  retry_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (file_id, source_id, extractor),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'running') = (attempt_id IS NOT NULL AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (state != 'succeeded' OR (page_count IS NOT NULL AND pages_indexed IS NOT NULL AND pages_with_text IS NOT NULL AND error_code IS NULL AND finished_at IS NOT NULL)),
  CHECK (state != 'failed' OR (error_code IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK (state IN ('queued', 'running') OR finished_at IS NOT NULL)
) STRICT;

CREATE TABLE derived_page_text_dirty (page_rowid INTEGER PRIMARY KEY) STRICT;

CREATE TABLE ai_ask_preferences (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
  text TEXT NOT NULL CHECK (length(text) <= 1000),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
) STRICT;

CREATE TABLE research_agent_conversations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  revision INTEGER NOT NULL CHECK(revision>=1),
  messages_json TEXT NOT NULL CHECK(json_valid(messages_json) AND length(messages_json)<=262144),
  objects_json TEXT NOT NULL CHECK(json_valid(objects_json) AND length(objects_json)<=131072),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;

CREATE TABLE research_agent_runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json) AND length(envelope_json)<=262144),
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_input','waiting_approval','waiting_client','paused','completed','partial','failed','cancelled','expired')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=0),
  lease_expires_at TEXT,
  last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_event_sequence BETWEEN 0 AND 2048),
  evidence_bytes INTEGER NOT NULL DEFAULT 0 CHECK(evidence_bytes>=0),
  operation_receipts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(operation_receipts_json)),
  pending_approvals_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(pending_approvals_json)),
  checkpoint_id TEXT,
  private_checkpoint_json TEXT CHECK(private_checkpoint_json IS NULL OR (json_valid(private_checkpoint_json) AND length(private_checkpoint_json)<=262144)),
  private_output TEXT NOT NULL DEFAULT '' CHECK(length(private_output)<=262144),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(conversation_id,account_id) REFERENCES research_agent_conversations(id,account_id) ON DELETE RESTRICT,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;

CREATE TABLE research_agent_output_chunks (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  offset_units INTEGER NOT NULL CHECK(offset_units>=0),
  length_units INTEGER NOT NULL CHECK(length_units>0),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  PRIMARY KEY(run_id,chunk_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_events (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 2048),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  type TEXT NOT NULL CHECK(type IN ('run_state','tool_state','evidence_state','approval_state')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json)<=8192),
  PRIMARY KEY(run_id,sequence),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_read_calls (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  receipt_count INTEGER NOT NULL CHECK(receipt_count BETWEEN 1 AND 32),
  PRIMARY KEY(run_id,tool_call_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_source_reads (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  read_index INTEGER NOT NULL CHECK(read_index BETWEEN 0 AND 31),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  resource_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES scholarly_artifacts(id) ON DELETE RESTRICT,
  artifact_version_id TEXT NOT NULL REFERENCES scholarly_artifact_versions(id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK(visibility IN ('source_inherited','account_private')),
  origin_json TEXT NOT NULL CHECK(json_valid(origin_json) AND length(origin_json)<=2048),
  location_json TEXT NOT NULL CHECK(json_valid(location_json) AND length(location_json)<=4096),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  content_bytes INTEGER NOT NULL CHECK(content_bytes BETWEEN 0 AND 65536),
  issued_at TEXT NOT NULL,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(resource_id,source_id) REFERENCES document_sources(file_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,tool_call_id) REFERENCES research_agent_read_calls(run_id,tool_call_id) ON DELETE RESTRICT,
  UNIQUE(run_id,tool_call_id,read_index)
) STRICT;

CREATE TABLE personal_local_ocr_request_events (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  job_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 3),
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK(physical_page BETWEEN 1 AND 1000000),
  state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed','cancelled')),
  error_code TEXT,
  attempt_id TEXT,
  result_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(account_id,job_id,sequence),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;

CREATE TABLE personal_local_ocr_book_events (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  job_id TEXT NOT NULL REFERENCES personal_local_ocr_book_jobs(id),
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 2048),
  event_kind TEXT NOT NULL CHECK(event_kind IN ('snapshot','created','state_changed','page_saved')),
  state TEXT NOT NULL CHECK(state IN ('queued','running','paused','failed','cancelled','succeeded')),
  error_code TEXT,
  failed_physical_page INTEGER,
  physical_page INTEGER,
  attempt_id TEXT,
  result_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(account_id,job_id,sequence)
) STRICT;

CREATE TABLE research_agent_proposals (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  operation TEXT NOT NULL CHECK(operation IN ('catalogue_patch','ocr_correction','ocr_retry')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  body_json TEXT NOT NULL CHECK(json_valid(body_json) AND length(body_json)<=262144),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  UNIQUE(run_id,tool_call_id),
  UNIQUE(id,account_id,run_id)
) STRICT;

CREATE TABLE research_agent_human_approvals (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','consumed','revoked')),
  operation_key TEXT,
  approved_at TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  FOREIGN KEY(proposal_id,account_id,run_id) REFERENCES research_agent_proposals(id,account_id,run_id) ON DELETE RESTRICT,
  CHECK((state='pending' AND operation_key IS NULL AND approved_at IS NULL) OR
        (state IN ('approved','consumed') AND operation_key IS NOT NULL AND approved_at IS NOT NULL) OR state='revoked'),
  CHECK((state='consumed' AND consumed_at IS NOT NULL) OR (state!='consumed' AND consumed_at IS NULL)),
  UNIQUE(account_id,operation_key),
  UNIQUE(id,account_id,run_id)
) STRICT;

CREATE TABLE research_agent_operation_receipts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  proposal_tool_call_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL UNIQUE,
  approval_id TEXT NOT NULL UNIQUE,
  operation_key TEXT NOT NULL,
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  operation TEXT NOT NULL CHECK(operation IN ('catalogue_patch','ocr_correction','ocr_retry')),
  target_json TEXT NOT NULL CHECK(json_valid(target_json) AND length(target_json)<=2048),
  before_sha256 TEXT NOT NULL CHECK(length(before_sha256)=64),
  after_sha256 TEXT NOT NULL CHECK(length(after_sha256)=64),
  outcome_json TEXT NOT NULL CHECK(json_valid(outcome_json) AND length(outcome_json)<=2048),
  committed_at TEXT NOT NULL,
  FOREIGN KEY(proposal_id,account_id,run_id) REFERENCES research_agent_proposals(id,account_id,run_id) ON DELETE RESTRICT,
  FOREIGN KEY(approval_id,account_id,run_id) REFERENCES research_agent_human_approvals(id,account_id,run_id) ON DELETE RESTRICT,
  UNIQUE(account_id,operation_key),
  UNIQUE(run_id,tool_call_id)
) STRICT;

CREATE TABLE research_agent_model_step_outputs (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  output_json TEXT NOT NULL CHECK(json_valid(output_json) AND length(output_json)<=262144),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_steps(run_id,step_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_tool_calls (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  registry_version TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_version TEXT NOT NULL,
  effect TEXT NOT NULL CHECK(effect IN ('read','propose','write')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','outcome_unknown')),
  reason_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY(run_id,call_id),
  UNIQUE(run_id,call_id,account_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_tool_private (
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json) AND length(input_json)<=262144),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND length(result_json)<=262144)),
  PRIMARY KEY(run_id,call_id),
  FOREIGN KEY(run_id,call_id,account_id) REFERENCES research_agent_tool_calls(run_id,call_id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_ocr_correction_search (
  result_rowid INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  result_id TEXT NOT NULL UNIQUE REFERENCES personal_local_ocr_results(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1),
  token_counts_json TEXT NOT NULL CHECK(json_valid(token_counts_json)),
  token_count INTEGER NOT NULL CHECK(token_count>=0)
) STRICT;

CREATE TABLE personal_ocr_correction_dirty (result_rowid INTEGER PRIMARY KEY) STRICT;

CREATE TABLE ai_model_providers (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK(protocol IN ('openai_chat','openai_responses','anthropic_messages','google_gemini')),
  execution TEXT NOT NULL CHECK(execution IN ('cloud','member_device')),
  base_url TEXT NOT NULL CHECK(length(base_url) BETWEEN 1 AND 2048),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK(credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK(credential_status IN ('missing','configured','revoked')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  CHECK(execution='cloud' OR protocol='openai_chat'),
  CHECK(archived_at IS NULL OR (enabled=0 AND credential_status!='configured')),
  CHECK(credential_status!='configured' OR (execution='cloud' AND credential_revision>0)),
  UNIQUE(account_id,id)
) STRICT;

CREATE TABLE ai_model_provider_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  aad_format TEXT NOT NULL DEFAULT 'legacy-profile-v1' CHECK(aad_format='legacy-profile-v1'),
  PRIMARY KEY (account_id, provider_id),
  FOREIGN KEY (account_id, provider_id) REFERENCES ai_model_providers(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE "research_agent_model_steps" (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL CHECK(length(step_id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=1),
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=1),
  approval_revision INTEGER NOT NULL CHECK(approval_revision>=1),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  attempt_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  codec_version TEXT NOT NULL,
  token_bound_revision TEXT NOT NULL,
  dialect TEXT NOT NULL CHECK(dialect IN ('openai','anthropic','openai_responses','google_gemini')),
  model_id TEXT NOT NULL,
  streaming INTEGER NOT NULL CHECK(streaming IN (0,1)),
  input_reservation INTEGER NOT NULL CHECK(input_reservation>=1),
  output_reservation INTEGER NOT NULL CHECK(output_reservation BETWEEN 64 AND 4096),
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens BETWEEN 0 AND 1000000000),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens BETWEEN 0 AND 1000000000),
  tool_calls INTEGER NOT NULL DEFAULT 0 CHECK(tool_calls BETWEEN 0 AND 256),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','completed','failed','outcome_unknown')),
  reason_code TEXT,
  evidence_receipt_ids_json TEXT NOT NULL CHECK(json_valid(evidence_receipt_ids_json) AND length(evidence_receipt_ids_json)<=8192),
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  dispatched_at TEXT,
  finished_at TEXT, provider_error_code TEXT
  CHECK (provider_error_code IS NULL OR (length(provider_error_code) BETWEEN 1 AND 64
    AND provider_error_code NOT GLOB '*[^a-z0-9_.]*')),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(account_id,profile_id) REFERENCES ai_gateway_profiles(account_id,id) ON DELETE RESTRICT,
  CHECK(state!='completed' OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK(state NOT IN ('reserved','dispatched') OR finished_at IS NULL)
) STRICT;

CREATE TABLE research_agent_native_continuity (
  handle TEXT PRIMARY KEY CHECK(length(handle)=36),
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  call_id TEXT NOT NULL CHECK(length(call_id) BETWEEN 1 AND 128),
  binding_digest TEXT NOT NULL CHECK(length(binding_digest)=64),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64),
  history_revision INTEGER NOT NULL CHECK(history_revision BETWEEN 1 AND 9007199254740991),
  history_position INTEGER NOT NULL CHECK(history_position BETWEEN 0 AND 63),
  history_digest TEXT NOT NULL CHECK(length(history_digest)=64),
  native_state TEXT NOT NULL CHECK(json_valid(native_state) AND json_type(native_state)='array' AND length(CAST(native_state AS BLOB)) BETWEEN 2 AND 65536),
  UNIQUE(run_id,step_id),
  UNIQUE(run_id,call_id),
  UNIQUE(run_id,history_position),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_step_outputs(run_id,step_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE "ai_gateway_profiles" (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'native_vendor', 'custom_compatible', 'openai_chat', 'openai_responses', 'anthropic_messages', 'google_gemini')),
  execution TEXT NOT NULL CHECK (execution IN ('cloud', 'member_device')),
  base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 2048),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  thinking_control TEXT CHECK (thinking_control IS NULL OR thinking_control IN ('thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('missing', 'configured', 'revoked')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  provider_id TEXT NOT NULL,
  model_revision INTEGER NOT NULL DEFAULT 1 CHECK(model_revision BETWEEN 1 AND 9007199254740991),
  max_output_tokens INTEGER CHECK(max_output_tokens IS NULL OR max_output_tokens BETWEEN 64 AND 4096),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capabilities_json) AND length(capabilities_json)<=2048),
  price_json TEXT CHECK(price_json IS NULL OR (json_valid(price_json) AND length(price_json)<=1024)),
  CHECK (archived_at IS NULL OR (enabled = 0 AND credential_status != 'configured')),
  CHECK (credential_status != 'configured' OR (execution = 'cloud' AND credential_revision > 0)),
  CHECK (thinking_control IS NULL OR (execution = 'cloud' AND (
    (protocol IN ('openai_compatible', 'custom_compatible', 'openai_chat')
      AND thinking_control IN ('thinking_disabled', 'enable_thinking_false', 'reasoning_effort_minimal'))
    OR (protocol IN ('native_vendor', 'anthropic_messages') AND thinking_control IN ('thinking_disabled',
      'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max'))))),
  FOREIGN KEY(account_id,provider_id) REFERENCES ai_model_providers(account_id,id) ON DELETE RESTRICT,
  UNIQUE(account_id,provider_id,model_id),
  UNIQUE (account_id, id)
) STRICT;

CREATE TABLE "ai_gateway_probe_attempts" (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL REFERENCES ai_gateway_probe_capabilities(capability) ON DELETE RESTRICT,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  thinking_control TEXT NOT NULL CHECK (thinking_control IN ('legacy_unrecorded', 'provider_default', 'thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens IN (128, 4096)),
  quoted_at TEXT NOT NULL,
  consent_expires_at TEXT NOT NULL CHECK (consent_expires_at > quoted_at),
  consented_at TEXT,
  deadline_at TEXT,
  dispatched_at TEXT,
  finished_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('quoted', 'pending', 'completed', 'cancelled', 'stale', 'interrupted')),
  outcome TEXT CHECK (outcome IN ('supported', 'unsupported', 'temporary_failure')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'discovery_unavailable', 'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'connection_busy',
    'probe_mismatch', 'incomplete_output', 'refused', 'consent_expired', 'source_changed', 'interrupted', 'stream_not_observed')),
  input_tokens INTEGER CHECK (input_tokens BETWEEN 0 AND 9007199254740990),
  output_tokens INTEGER CHECK (output_tokens BETWEEN 0 AND 9007199254740990),
  proof_json TEXT CHECK (proof_json IS NULL OR CASE WHEN json_valid(proof_json) THEN json_type(proof_json) = 'object' AND length(CAST(proof_json AS BLOB)) <= 512 ELSE 0 END),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, profile_id, id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'quoted' AND consented_at IS NULL AND deadline_at IS NULL AND dispatched_at IS NULL AND finished_at IS NULL AND outcome IS NULL AND reason_code IS NULL)
    OR (state = 'pending' AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NULL AND outcome IS NULL AND reason_code IS NULL)
    OR (state = 'completed' AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NOT NULL AND outcome IS NOT NULL)
    OR (state IN ('cancelled', 'stale', 'interrupted') AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NOT NULL AND outcome IS NULL)),
  CHECK (deadline_at IS NULL OR (deadline_at > consented_at AND deadline_at <= consent_expires_at)),
  CHECK (reason_code IS NULL OR reason_code != 'stream_not_observed' OR (state = 'completed' AND outcome = 'temporary_failure')),
  CHECK (outcome IS NULL OR outcome != 'supported' OR reason_code IS NULL),
  CHECK (outcome IS NULL OR outcome != 'unsupported' OR reason_code = 'probe_mismatch'),
  -- A thinking shape needs the larger ceiling, and a standard shape must not ask for it (the wire enforces the same pairing).
  CHECK (thinking_control = 'legacy_unrecorded' OR (thinking_control IN ('thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max') AND max_output_tokens = 4096)
    OR (thinking_control IN ('provider_default', 'thinking_disabled', 'enable_thinking_false', 'reasoning_effort_minimal') AND max_output_tokens = 128))
) STRICT;

CREATE TABLE "ai_gateway_capability_observations" (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL REFERENCES ai_gateway_probe_capabilities(capability) ON DELETE RESTRICT,
  thinking_control TEXT NOT NULL CHECK (thinking_control IN ('provider_default', 'thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('supported', 'unsupported', 'temporary_failure')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'discovery_unavailable', 'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'connection_busy',
    'probe_mismatch', 'incomplete_output', 'refused', 'consent_expired', 'source_changed', 'interrupted', 'stream_not_observed')),
  checked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > checked_at),
  proof_json TEXT CHECK (proof_json IS NULL OR CASE WHEN json_valid(proof_json) THEN json_type(proof_json) = 'object' AND length(CAST(proof_json AS BLOB)) <= 512 ELSE 0 END),
  CHECK (reason_code IS NULL OR reason_code != 'stream_not_observed' OR status = 'temporary_failure'),
  PRIMARY KEY (account_id, profile_id, capability, thinking_control),
  FOREIGN KEY (account_id, profile_id, attempt_id) REFERENCES "ai_gateway_probe_attempts"(account_id, profile_id, id) ON DELETE RESTRICT
) STRICT;

CREATE VIRTUAL TABLE derived_page_text_fts USING fts5(terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');

CREATE VIRTUAL TABLE personal_ocr_correction_fts USING fts5(
  terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'
);

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (1,'chat');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (2,'stream');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (3,'tools');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (4,'json');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (5,'vision');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (6,'pdf');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (7,'embedding');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (8,'reranking');

INSERT INTO governance_audit_event_kinds (kind, target_type) VALUES
  ('libraries.relation_create', 'library'), ('libraries.relation_update', 'library');

INSERT INTO personal_local_ocr_book_events
SELECT account_id,id,1,'snapshot',state,error_code,failed_physical_page,NULL,attempt_id,NULL,
  strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM personal_local_ocr_book_jobs;

INSERT INTO personal_ocr_correction_dirty SELECT rowid FROM personal_local_ocr_results WHERE corrected_text IS NOT NULL;

CREATE INDEX personal_collection_parents_parent ON personal_collection_parents(account_id, parent_id, collection_id);

CREATE INDEX personal_tags_account ON personal_tags(account_id, created_at DESC, id DESC);

CREATE INDEX personal_resource_tags_resource ON personal_resource_tags(account_id, file_id, tag_id);

CREATE INDEX library_resource_relations_parent ON library_resource_relations(library_id, parent_file_id, id);

CREATE INDEX library_resource_relations_graph ON library_resource_relations(library_id, detached_at, parent_file_id, child_file_id);

CREATE UNIQUE INDEX library_resource_relations_active_unique ON library_resource_relations(
  library_id, parent_file_id, parent_source_id, child_file_id, child_source_id, kind
) WHERE detached_at IS NULL;

CREATE INDEX ai_gateway_execution_runs_account ON ai_gateway_execution_runs(account_id, started_at DESC, id DESC);

CREATE INDEX ai_gateway_execution_runs_profile ON ai_gateway_execution_runs(account_id, profile_id, started_at);

CREATE INDEX ai_gateway_execution_runs_deadline ON ai_gateway_execution_runs(state, deadline_at);

CREATE INDEX research_source_definitions_account ON research_source_definitions(account_id, created_at, id);

CREATE INDEX research_source_accounts_account ON research_source_accounts(account_id, created_at, id);

CREATE INDEX research_source_searches_account ON research_source_searches(account_id, started_at DESC, id DESC);

CREATE INDEX document_text_extractions_queue_idx
  ON document_text_extractions(state, created_at, id)
  WHERE state IN ('queued', 'failed', 'running');

CREATE INDEX research_agent_runs_conversation ON research_agent_runs(account_id,conversation_id,status);

CREATE INDEX research_agent_source_reads_actor ON research_agent_source_reads(account_id,run_id);

CREATE INDEX personal_local_ocr_request_events_account_time
  ON personal_local_ocr_request_events(account_id,recorded_at,job_id);

CREATE INDEX personal_local_ocr_book_events_job_head ON personal_local_ocr_book_events(job_id,sequence);

CREATE INDEX research_agent_operations_run ON research_agent_operation_receipts(account_id,run_id);

CREATE INDEX personal_ocr_correction_account ON personal_ocr_correction_search(account_id,result_id,revision);

CREATE INDEX ai_model_providers_account ON ai_model_providers(account_id,created_at,id);

CREATE INDEX research_agent_model_steps_daily ON research_agent_model_steps(account_id,profile_id,started_at);

CREATE INDEX research_agent_model_steps_budget ON research_agent_model_steps(account_id,run_id,state);

CREATE UNIQUE INDEX research_agent_model_steps_one_pending ON research_agent_model_steps(run_id) WHERE state IN ('reserved','dispatched');

CREATE INDEX research_agent_receipts_recovery ON research_agent_operation_receipts(account_id, operation, committed_at DESC, id DESC);

CREATE INDEX ai_gateway_profiles_account ON ai_gateway_profiles(account_id, created_at, id);

CREATE INDEX ai_gateway_probe_attempts_account ON ai_gateway_probe_attempts(account_id, quoted_at DESC, id DESC);

CREATE INDEX ai_gateway_probe_attempts_deadline ON ai_gateway_probe_attempts(state, deadline_at);

CREATE VIEW ai_gateway_credentials AS SELECT handle,account_id,provider_id AS profile_id,credential_revision,origin,key_version,nonce,ciphertext,tag FROM ai_model_provider_credentials;

CREATE TRIGGER personal_tag_identity BEFORE UPDATE OF id, account_id ON personal_tags
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id
BEGIN SELECT RAISE(ABORT, 'personal tag identity is immutable'); END;

CREATE TRIGGER personal_tags_retain BEFORE DELETE ON personal_tags
BEGIN SELECT RAISE(ABORT, 'personal tags require recoverable archival'); END;

CREATE TRIGGER library_resource_relations_identity_immutable
BEFORE UPDATE ON library_resource_relations
WHEN NEW.id != OLD.id OR NEW.library_id != OLD.library_id
  OR NEW.parent_file_id != OLD.parent_file_id OR NEW.parent_source_id != OLD.parent_source_id
  OR NEW.child_file_id != OLD.child_file_id OR NEW.child_source_id != OLD.child_source_id
  OR NEW.created_by_account_id != OLD.created_by_account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'resource relation identity is immutable'); END;

CREATE TRIGGER library_resource_relations_domain_insert
BEFORE INSERT ON library_resource_relations
WHEN NOT EXISTS (
  SELECT 1 FROM libraries l JOIN files p ON p.owner_domain_id = l.owner_domain_id
    JOIN files c ON c.owner_domain_id = l.owner_domain_id
    JOIN document_current_sources ps ON ps.file_id = p.id AND ps.source_id = NEW.parent_source_id
    JOIN document_current_sources cs ON cs.file_id = c.id AND cs.source_id = NEW.child_source_id
  WHERE l.id = NEW.library_id AND p.id = NEW.parent_file_id AND c.id = NEW.child_file_id
    AND p.state = 'active' AND c.state = 'active'
)
BEGIN SELECT RAISE(ABORT, 'resource relation requires current Library files'); END;

CREATE TRIGGER ai_gateway_roles_identity BEFORE UPDATE ON ai_gateway_role_bindings
WHEN NEW.account_id != OLD.account_id OR NEW.role != OLD.role
BEGIN SELECT RAISE(ABORT, 'AI role identity is immutable'); END;

CREATE TRIGGER ai_gateway_roles_retain BEFORE DELETE ON ai_gateway_role_bindings
BEGIN SELECT RAISE(ABORT, 'AI role revisions require retained tombstones'); END;

CREATE TRIGGER ai_gateway_probe_capabilities_identity BEFORE UPDATE ON ai_gateway_probe_capabilities
BEGIN SELECT RAISE(ABORT, 'AI capability names are immutable'); END;

CREATE TRIGGER ai_gateway_probe_capabilities_retain BEFORE DELETE ON ai_gateway_probe_capabilities
BEGIN SELECT RAISE(ABORT, 'AI capability registry is append-only'); END;

CREATE TRIGGER ai_gateway_execution_approvals_identity BEFORE UPDATE ON ai_gateway_execution_approvals
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'AI usage approval identity is immutable and its revision only advances'); END;

CREATE TRIGGER ai_gateway_execution_approvals_retain BEFORE DELETE ON ai_gateway_execution_approvals
BEGIN SELECT RAISE(ABORT, 'AI usage approvals are revoked, not deleted'); END;

CREATE TRIGGER ai_gateway_presets_identity BEFORE UPDATE ON ai_gateway_presets
WHEN NEW.account_id != OLD.account_id OR NEW.id != OLD.id OR NEW.created_at != OLD.created_at OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'AI preset identity is immutable and its revision only advances'); END;

CREATE TRIGGER ai_gateway_presets_retain BEFORE DELETE ON ai_gateway_presets
BEGIN SELECT RAISE(ABORT, 'AI presets are archived, not deleted'); END;

CREATE TRIGGER ai_gateway_presets_limit BEFORE INSERT ON ai_gateway_presets
WHEN (SELECT count(*) FROM ai_gateway_presets WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI preset limit reached'); END;

CREATE TRIGGER ai_gateway_execution_runs_identity BEFORE UPDATE ON ai_gateway_execution_runs
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.profile_revision != OLD.profile_revision
  OR NEW.credential_revision != OLD.credential_revision OR NEW.adapter_version != OLD.adapter_version OR NEW.model_id != OLD.model_id
  OR NEW.action != OLD.action OR NEW.preset_id IS NOT OLD.preset_id OR NEW.preset_revision IS NOT OLD.preset_revision
  OR NEW.role != OLD.role OR NEW.max_output_tokens != OLD.max_output_tokens OR NEW.input_chars != OLD.input_chars
  OR NEW.streamed != OLD.streamed OR NEW.started_at != OLD.started_at OR NEW.deadline_at != OLD.deadline_at
BEGIN SELECT RAISE(ABORT, 'AI run scope is immutable'); END;

CREATE TRIGGER ai_gateway_execution_runs_terminal BEFORE UPDATE ON ai_gateway_execution_runs
WHEN OLD.state != 'pending'
BEGIN SELECT RAISE(ABORT, 'AI run receipts cannot be replayed'); END;

CREATE TRIGGER ai_gateway_execution_runs_pending_retain BEFORE DELETE ON ai_gateway_execution_runs
WHEN OLD.state = 'pending'
BEGIN SELECT RAISE(ABORT, 'Pending AI runs cannot be pruned'); END;

CREATE TRIGGER ai_gateway_execution_runs_limit BEFORE INSERT ON ai_gateway_execution_runs
WHEN (SELECT count(*) FROM ai_gateway_execution_runs WHERE account_id = NEW.account_id) >= 10000
BEGIN SELECT RAISE(ABORT, 'AI run history limit reached'); END;

CREATE TRIGGER research_source_definitions_identity BEFORE UPDATE ON research_source_definitions
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Research source definition identity is immutable'); END;

CREATE TRIGGER research_source_definitions_revision BEFORE UPDATE ON research_source_definitions
WHEN NEW.revision != OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'Research source definition revision must advance by exactly one'); END;

CREATE TRIGGER research_source_definitions_retain BEFORE DELETE ON research_source_definitions
BEGIN SELECT RAISE(ABORT, 'Research source definitions are archived, not deleted'); END;

CREATE TRIGGER research_source_accounts_identity BEFORE UPDATE ON research_source_accounts
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.definition_id != OLD.definition_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Research source account identity is immutable'); END;

CREATE TRIGGER research_source_accounts_revision BEFORE UPDATE ON research_source_accounts
WHEN NEW.revision != OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'Research source account revision must advance by exactly one'); END;

CREATE TRIGGER research_source_accounts_retain BEFORE DELETE ON research_source_accounts
BEGIN SELECT RAISE(ABORT, 'Research source accounts are archived, not deleted'); END;

CREATE TRIGGER research_source_credentials_identity BEFORE UPDATE ON research_source_credentials
WHEN NEW.account_id != OLD.account_id OR NEW.source_account_id != OLD.source_account_id
BEGIN SELECT RAISE(ABORT, 'Research source credential account identity is immutable'); END;

CREATE TRIGGER research_source_searches_immutable BEFORE UPDATE ON research_source_searches
BEGIN SELECT RAISE(ABORT, 'Research source search receipts are immutable'); END;

CREATE TRIGGER derived_page_text_append_only BEFORE UPDATE ON derived_page_text
BEGIN SELECT RAISE(ABORT, 'derived page text is append-only'); END;

CREATE TRIGGER derived_page_text_keep_donations BEFORE DELETE ON derived_page_text WHEN OLD.derivation = 'donated_transcription'
BEGIN SELECT RAISE(ABORT, 'donated transcription is authored work'); END;

CREATE TRIGGER document_text_extractions_transition BEFORE UPDATE OF state ON document_text_extractions
WHEN OLD.state <> NEW.state
BEGIN
  SELECT CASE
    WHEN OLD.state IN ('queued', 'failed') AND NEW.state = 'running' AND NEW.attempts = OLD.attempts + 1 THEN NULL
    WHEN OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed') THEN NULL
    ELSE RAISE(ABORT, 'invalid text extraction transition')
  END;
END;

CREATE TRIGGER derived_page_text_mark_dirty AFTER INSERT ON derived_page_text
BEGIN INSERT OR IGNORE INTO derived_page_text_dirty(page_rowid) VALUES (NEW.rowid); END;

CREATE TRIGGER derived_page_text_unindex AFTER DELETE ON derived_page_text
BEGIN
  DELETE FROM derived_page_text_fts WHERE rowid = OLD.rowid;
  DELETE FROM derived_page_text_dirty WHERE page_rowid = OLD.rowid;
END;

CREATE TRIGGER research_agent_output_chunk_immutable BEFORE UPDATE ON research_agent_output_chunks
BEGIN SELECT RAISE(ABORT,'research output chunk identity is immutable'); END;

CREATE TRIGGER research_agent_read_call_immutable BEFORE UPDATE ON research_agent_read_calls
BEGIN SELECT RAISE(ABORT,'research read call identity is immutable'); END;

CREATE TRIGGER research_agent_run_identity_immutable
BEFORE UPDATE OF id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json ON research_agent_runs
BEGIN SELECT RAISE(ABORT,'research run identity is immutable'); END;

CREATE TRIGGER research_agent_source_read_immutable BEFORE UPDATE ON research_agent_source_reads
BEGIN SELECT RAISE(ABORT,'research source receipt is immutable'); END;

CREATE TRIGGER research_agent_event_immutable BEFORE UPDATE ON research_agent_events
BEGIN SELECT RAISE(ABORT,'research event is immutable'); END;

CREATE TRIGGER personal_local_ocr_request_event_immutable BEFORE UPDATE ON personal_local_ocr_request_events
BEGIN SELECT RAISE(ABORT,'OCR diagnostic events cannot be rewritten'); END;

CREATE TRIGGER personal_local_ocr_book_event_immutable BEFORE UPDATE ON personal_local_ocr_book_events
BEGIN SELECT RAISE(ABORT,'OCR book events cannot be rewritten'); END;

CREATE TRIGGER personal_local_ocr_book_event_retain BEFORE DELETE ON personal_local_ocr_book_events
BEGIN SELECT RAISE(ABORT,'OCR book event history is retained'); END;

CREATE TRIGGER personal_local_ocr_book_event_created AFTER INSERT ON personal_local_ocr_book_jobs
BEGIN
  INSERT INTO personal_local_ocr_book_events VALUES
    (NEW.account_id,NEW.id,1,'created',NEW.state,NEW.error_code,NEW.failed_physical_page,NULL,NEW.attempt_id,NULL,NEW.updated_at);
END;

CREATE TRIGGER personal_local_ocr_book_event_changed AFTER UPDATE ON personal_local_ocr_book_jobs
WHEN NEW.state IS NOT OLD.state OR NEW.error_code IS NOT OLD.error_code
  OR NEW.failed_physical_page IS NOT OLD.failed_physical_page OR NEW.attempt_id IS NOT OLD.attempt_id
BEGIN
  INSERT INTO personal_local_ocr_book_events
  SELECT NEW.account_id,NEW.id,COALESCE(max(sequence),0)+1,'state_changed',NEW.state,NEW.error_code,
    NEW.failed_physical_page,NULL,COALESCE(NEW.attempt_id,OLD.attempt_id),NULL,NEW.updated_at
  FROM personal_local_ocr_book_events WHERE job_id=NEW.id HAVING COALESCE(max(sequence),0)<2048;
END;

CREATE TRIGGER personal_local_ocr_book_event_page AFTER INSERT ON personal_local_ocr_book_page_receipts
BEGIN
  INSERT INTO personal_local_ocr_book_events
  SELECT j.account_id,j.id,(SELECT COALESCE(max(sequence),0)+1 FROM personal_local_ocr_book_events WHERE job_id=j.id),
    'page_saved',j.state,NULL,NULL,NEW.physical_page,NEW.accepted_attempt_id,NEW.result_id,NEW.created_at
  FROM personal_local_ocr_book_jobs j WHERE j.id=NEW.job_id
    AND (SELECT count(*) FROM personal_local_ocr_book_events WHERE job_id=j.id)<2048;
END;

CREATE TRIGGER research_agent_proposal_immutable BEFORE UPDATE ON research_agent_proposals
BEGIN SELECT RAISE(ABORT,'research proposal is immutable'); END;

CREATE TRIGGER research_agent_approval_identity_immutable
BEFORE UPDATE OF id,proposal_id,account_id,run_id,auth_revision,proposal_digest,expires_at ON research_agent_human_approvals
BEGIN SELECT RAISE(ABORT,'research approval identity is immutable'); END;

CREATE TRIGGER research_agent_approval_transition_guard BEFORE UPDATE ON research_agent_human_approvals
WHEN NOT (
  (OLD.state='pending' AND NEW.state='approved' AND NEW.operation_key IS NOT NULL AND NEW.approved_at IS NOT NULL AND NEW.consumed_at IS NULL) OR
  (OLD.state='pending' AND NEW.state='revoked' AND NEW.operation_key IS NULL AND NEW.approved_at IS NULL AND NEW.consumed_at IS NULL) OR
  (OLD.state='approved' AND NEW.state IN ('consumed','revoked') AND NEW.operation_key IS OLD.operation_key AND NEW.approved_at IS OLD.approved_at) OR
  (NEW.state=OLD.state AND NEW.operation_key IS OLD.operation_key AND NEW.approved_at IS OLD.approved_at AND NEW.consumed_at IS OLD.consumed_at)
)
BEGIN SELECT RAISE(ABORT,'research approval decision is immutable'); END;

CREATE TRIGGER research_agent_operation_receipt_immutable BEFORE UPDATE ON research_agent_operation_receipts
BEGIN SELECT RAISE(ABORT,'research operation receipt is immutable'); END;

CREATE TRIGGER research_agent_model_step_output_immutable BEFORE UPDATE ON research_agent_model_step_outputs
BEGIN SELECT RAISE(ABORT,'research model output is immutable'); END;

CREATE TRIGGER research_agent_tool_identity_immutable
BEFORE UPDATE OF run_id,account_id,call_id,registry_version,tool_name,tool_version,effect,request_digest,started_at ON research_agent_tool_calls
BEGIN SELECT RAISE(ABORT,'research tool call identity is immutable'); END;

CREATE TRIGGER research_agent_tool_input_immutable
BEFORE UPDATE OF run_id,call_id,account_id,input_json ON research_agent_tool_private
BEGIN SELECT RAISE(ABORT,'research tool input identity is immutable'); END;

CREATE TRIGGER research_agent_tool_result_immutable
BEFORE UPDATE OF result_json ON research_agent_tool_private WHEN OLD.result_json IS NOT NULL
BEGIN SELECT RAISE(ABORT,'research tool result is immutable'); END;

CREATE TRIGGER personal_ocr_correction_insert AFTER INSERT ON personal_local_ocr_results
WHEN NEW.corrected_text IS NOT NULL
BEGIN INSERT OR IGNORE INTO personal_ocr_correction_dirty VALUES(NEW.rowid); END;

CREATE TRIGGER personal_ocr_correction_update AFTER UPDATE OF corrected_text,revision ON personal_local_ocr_results
BEGIN INSERT OR IGNORE INTO personal_ocr_correction_dirty VALUES(NEW.rowid); END;

CREATE TRIGGER personal_ocr_correction_delete AFTER DELETE ON personal_local_ocr_results
BEGIN
  DELETE FROM personal_ocr_correction_fts WHERE rowid=OLD.rowid;
  DELETE FROM personal_ocr_correction_search WHERE result_rowid=OLD.rowid;
  DELETE FROM personal_ocr_correction_dirty WHERE result_rowid=OLD.rowid;
END;

CREATE TRIGGER ai_model_providers_identity BEFORE UPDATE ON ai_model_providers
WHEN NEW.id!=OLD.id OR NEW.account_id!=OLD.account_id OR NEW.created_at!=OLD.created_at
BEGIN SELECT RAISE(ABORT,'model provider identity is immutable'); END;

CREATE TRIGGER ai_model_providers_retain BEFORE DELETE ON ai_model_providers
BEGIN SELECT RAISE(ABORT,'model providers require recoverable archival'); END;

CREATE TRIGGER ai_model_providers_limit BEFORE INSERT ON ai_model_providers
WHEN (SELECT count(*) FROM ai_model_providers WHERE account_id=NEW.account_id)>=100
BEGIN SELECT RAISE(ABORT,'model provider limit reached'); END;

CREATE TRIGGER research_agent_model_step_identity BEFORE UPDATE OF run_id,step_id,account_id,profile_id,profile_revision,credential_revision,
  approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,
  output_reservation,evidence_receipt_ids_json,started_at,deadline_at ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step identity is immutable'); END;

CREATE TRIGGER research_agent_model_step_terminal BEFORE UPDATE ON research_agent_model_steps
WHEN OLD.state NOT IN ('reserved','dispatched')
BEGIN SELECT RAISE(ABORT,'research model step outcome is immutable'); END;

CREATE TRIGGER research_agent_model_step_retain BEFORE DELETE ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step admission is retained'); END;

CREATE TRIGGER research_agent_native_continuity_origin BEFORE INSERT ON research_agent_native_continuity
WHEN NOT EXISTS (
  SELECT 1 FROM research_agent_model_steps AS step
  JOIN research_agent_model_step_outputs AS output USING(run_id,step_id,account_id)
  WHERE step.run_id=NEW.run_id AND step.step_id=NEW.step_id AND step.account_id=NEW.account_id AND step.state='completed'
    AND step.dialect IN ('google_gemini','openai_responses')
)
BEGIN SELECT RAISE(ABORT,'research native continuity requires completed origin'); END;

CREATE TRIGGER research_agent_native_continuity_bound BEFORE INSERT ON research_agent_native_continuity
WHEN (SELECT coalesce(sum(length(CAST(native_state AS BLOB))),0) FROM research_agent_native_continuity WHERE run_id=NEW.run_id)
  + length(CAST(NEW.native_state AS BLOB)) > 262144
BEGIN SELECT RAISE(ABORT,'research native continuity limit reached'); END;

CREATE TRIGGER research_agent_native_continuity_immutable BEFORE UPDATE ON research_agent_native_continuity
BEGIN SELECT RAISE(ABORT,'research native continuity is immutable'); END;

CREATE TRIGGER ai_gateway_profiles_identity BEFORE UPDATE ON ai_gateway_profiles
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'AI profile identity is immutable'); END;

CREATE TRIGGER ai_gateway_profiles_retain BEFORE DELETE ON ai_gateway_profiles
BEGIN SELECT RAISE(ABORT, 'AI profiles require recoverable archival'); END;

CREATE TRIGGER ai_gateway_profiles_limit BEFORE INSERT ON ai_gateway_profiles
WHEN (SELECT count(*) FROM ai_gateway_profiles WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI profile limit reached'); END;

CREATE TRIGGER ai_gateway_profile_provider_identity BEFORE UPDATE OF provider_id ON ai_gateway_profiles
WHEN NEW.provider_id!=OLD.provider_id BEGIN SELECT RAISE(ABORT,'model provider ownership is immutable'); END;

CREATE TRIGGER ai_gateway_probe_attempts_identity BEFORE UPDATE ON ai_gateway_probe_attempts
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability
  OR NEW.profile_revision != OLD.profile_revision OR NEW.credential_revision != OLD.credential_revision OR NEW.adapter_version != OLD.adapter_version
  OR NEW.thinking_control != OLD.thinking_control
  OR NEW.max_output_tokens != OLD.max_output_tokens OR NEW.quoted_at != OLD.quoted_at OR NEW.consent_expires_at != OLD.consent_expires_at
BEGIN SELECT RAISE(ABORT, 'AI probe consent scope is immutable'); END;

CREATE TRIGGER ai_gateway_probe_attempts_lifecycle BEFORE UPDATE ON ai_gateway_probe_attempts
WHEN NOT ((OLD.state = 'quoted' AND NEW.state = 'pending' AND OLD.thinking_control != 'legacy_unrecorded') OR (OLD.state = 'pending' AND NEW.state IN ('pending', 'completed', 'cancelled', 'stale', 'interrupted')))
  OR (OLD.consented_at IS NOT NULL AND (NEW.consented_at IS NOT OLD.consented_at OR NEW.deadline_at IS NOT OLD.deadline_at))
  OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at)
BEGIN SELECT RAISE(ABORT, 'AI probe terminal receipts cannot be replayed'); END;

CREATE TRIGGER ai_gateway_probe_attempts_recorded_shape BEFORE INSERT ON ai_gateway_probe_attempts
WHEN NEW.thinking_control = 'legacy_unrecorded'
BEGIN SELECT RAISE(ABORT, 'new AI probes require a recorded thinking shape'); END;

CREATE TRIGGER ai_gateway_probe_attempts_limit BEFORE INSERT ON ai_gateway_probe_attempts
WHEN (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id) >= 1024
  OR (NEW.state = 'quoted' AND (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id AND state = 'quoted') >= 16)
BEGIN SELECT RAISE(ABORT, 'AI probe history limit reached'); END;

CREATE TRIGGER ai_gateway_probe_observation_insert BEFORE INSERT ON ai_gateway_capability_observations
WHEN NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
  AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
  AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.thinking_control = NEW.thinking_control
  AND a.state = 'completed' AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at AND a.proof_json IS NEW.proof_json)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;

CREATE TRIGGER ai_gateway_probe_observation_update BEFORE UPDATE ON ai_gateway_capability_observations
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability OR NEW.thinking_control != OLD.thinking_control
  OR NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
    AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
    AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.thinking_control = NEW.thinking_control
    AND a.state = 'completed' AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at AND a.proof_json IS NEW.proof_json)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;
