-- Preserve immutable046 history, all private state and keys; the runner wraps this in one immediate transaction with foreign_keys ON.
-- Append-only domain registration does not grant probe execution or evidence.
CREATE TABLE ai_gateway_probe_capabilities (
  capability TEXT PRIMARY KEY CHECK (length(capability) BETWEEN 1 AND 32 AND capability NOT GLOB '*[^a-z_]*')
) STRICT;
INSERT INTO ai_gateway_probe_capabilities(capability) VALUES ('chat'), ('stream'), ('tools'), ('json'), ('vision'), ('pdf'), ('embedding'), ('reranking');
CREATE TRIGGER ai_gateway_probe_capabilities_identity BEFORE UPDATE ON ai_gateway_probe_capabilities
BEGIN SELECT RAISE(ABORT, 'AI capability names are immutable'); END;
CREATE TRIGGER ai_gateway_probe_capabilities_retain BEFORE DELETE ON ai_gateway_probe_capabilities
BEGIN SELECT RAISE(ABORT, 'AI capability registry is append-only'); END;

CREATE TABLE ai_gateway_probe_attempts_next (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL REFERENCES ai_gateway_probe_capabilities(capability) ON DELETE RESTRICT,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens = 128),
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
  CHECK (outcome IS NULL OR outcome != 'unsupported' OR reason_code = 'probe_mismatch')
) STRICT;

CREATE TABLE ai_gateway_capability_observations_next (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL REFERENCES ai_gateway_probe_capabilities(capability) ON DELETE RESTRICT,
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
  PRIMARY KEY (account_id, profile_id, capability),
  FOREIGN KEY (account_id, profile_id, attempt_id) REFERENCES ai_gateway_probe_attempts_next(account_id, profile_id, id) ON DELETE RESTRICT
) STRICT;

-- Both replacements coexist with the old pair until every private row is copied.
INSERT INTO ai_gateway_probe_attempts_next
  (id, account_id, profile_id, capability, profile_revision, credential_revision, adapter_version, max_output_tokens,
   quoted_at, consent_expires_at, consented_at, deadline_at, dispatched_at, finished_at, state, outcome, reason_code, input_tokens, output_tokens, proof_json)
SELECT id, account_id, profile_id, capability, profile_revision, credential_revision, adapter_version, max_output_tokens,
   quoted_at, consent_expires_at, consented_at, deadline_at, dispatched_at, finished_at, state, outcome, reason_code, input_tokens, output_tokens, NULL
FROM ai_gateway_probe_attempts;
INSERT INTO ai_gateway_capability_observations_next
  (account_id, profile_id, capability, profile_revision, credential_revision, adapter_version, attempt_id, status, reason_code, checked_at, expires_at, proof_json)
SELECT account_id, profile_id, capability, profile_revision, credential_revision, adapter_version, attempt_id, status, reason_code, checked_at, expires_at, NULL
FROM ai_gateway_capability_observations;
DROP TABLE ai_gateway_capability_observations;
DROP TABLE ai_gateway_probe_attempts;
-- SQLite updates the replacement child's FK while renaming its parent.
ALTER TABLE ai_gateway_probe_attempts_next RENAME TO ai_gateway_probe_attempts;
ALTER TABLE ai_gateway_capability_observations_next RENAME TO ai_gateway_capability_observations;

CREATE INDEX ai_gateway_probe_attempts_account ON ai_gateway_probe_attempts(account_id, quoted_at DESC, id DESC);
CREATE INDEX ai_gateway_probe_attempts_deadline ON ai_gateway_probe_attempts(state, deadline_at);
CREATE TRIGGER ai_gateway_probe_attempts_identity BEFORE UPDATE ON ai_gateway_probe_attempts
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability
  OR NEW.profile_revision != OLD.profile_revision OR NEW.credential_revision != OLD.credential_revision OR NEW.adapter_version != OLD.adapter_version
  OR NEW.max_output_tokens != OLD.max_output_tokens OR NEW.quoted_at != OLD.quoted_at OR NEW.consent_expires_at != OLD.consent_expires_at
BEGIN SELECT RAISE(ABORT, 'AI probe consent scope is immutable'); END;
CREATE TRIGGER ai_gateway_probe_attempts_lifecycle BEFORE UPDATE ON ai_gateway_probe_attempts
WHEN NOT ((OLD.state = 'quoted' AND NEW.state = 'pending') OR (OLD.state = 'pending' AND NEW.state IN ('pending', 'completed', 'cancelled', 'stale', 'interrupted')))
  OR (OLD.consented_at IS NOT NULL AND (NEW.consented_at IS NOT OLD.consented_at OR NEW.deadline_at IS NOT OLD.deadline_at))
  OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at)
BEGIN SELECT RAISE(ABORT, 'AI probe terminal receipts cannot be replayed'); END;
CREATE TRIGGER ai_gateway_probe_attempts_limit BEFORE INSERT ON ai_gateway_probe_attempts
WHEN (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id) >= 1024
  OR (NEW.state = 'quoted' AND (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id AND state = 'quoted') >= 16)
BEGIN SELECT RAISE(ABORT, 'AI probe history limit reached'); END;

CREATE TRIGGER ai_gateway_probe_observation_insert BEFORE INSERT ON ai_gateway_capability_observations
WHEN NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
  AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
  AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.state = 'completed'
  AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at AND a.proof_json IS NEW.proof_json)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;
CREATE TRIGGER ai_gateway_probe_observation_update BEFORE UPDATE ON ai_gateway_capability_observations
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability
  OR NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
    AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
    AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.state = 'completed'
    AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at AND a.proof_json IS NEW.proof_json)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;
