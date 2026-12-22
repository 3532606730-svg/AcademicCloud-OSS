-- Private bounded consent/receipts and independent chat/strict-JSON evidence.
CREATE TABLE ai_gateway_probe_attempts (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL CHECK (capability IN ('chat', 'json')),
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
    'probe_mismatch', 'incomplete_output', 'refused', 'consent_expired', 'source_changed', 'interrupted')),
  input_tokens INTEGER CHECK (input_tokens BETWEEN 0 AND 9007199254740990),
  output_tokens INTEGER CHECK (output_tokens BETWEEN 0 AND 9007199254740990),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, profile_id, id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'quoted' AND consented_at IS NULL AND deadline_at IS NULL AND dispatched_at IS NULL AND finished_at IS NULL AND outcome IS NULL AND reason_code IS NULL)
    OR (state = 'pending' AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NULL AND outcome IS NULL AND reason_code IS NULL)
    OR (state = 'completed' AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NOT NULL AND outcome IS NOT NULL)
    OR (state IN ('cancelled', 'stale', 'interrupted') AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NOT NULL AND outcome IS NULL)),
  CHECK (deadline_at IS NULL OR (deadline_at > consented_at AND deadline_at <= consent_expires_at)),
  CHECK (outcome IS NULL OR outcome != 'supported' OR reason_code IS NULL),
  CHECK (outcome IS NULL OR outcome != 'unsupported' OR reason_code = 'probe_mismatch')
) STRICT;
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
WHEN (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id) >= 512
  OR (NEW.state = 'quoted' AND (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id AND state = 'quoted') >= 16)
BEGIN SELECT RAISE(ABORT, 'AI probe history limit reached'); END;

CREATE TABLE ai_gateway_capability_observations (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL CHECK (capability IN ('chat', 'json')),
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('supported', 'unsupported', 'temporary_failure')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'discovery_unavailable', 'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'connection_busy',
    'probe_mismatch', 'incomplete_output', 'refused', 'consent_expired', 'source_changed', 'interrupted')),
  checked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > checked_at),
  PRIMARY KEY (account_id, profile_id, capability),
  FOREIGN KEY (account_id, profile_id, attempt_id) REFERENCES ai_gateway_probe_attempts(account_id, profile_id, id) ON DELETE RESTRICT
) STRICT;
CREATE TRIGGER ai_gateway_probe_observation_insert BEFORE INSERT ON ai_gateway_capability_observations
WHEN NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
  AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
  AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.state = 'completed'
  AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;
CREATE TRIGGER ai_gateway_probe_observation_update BEFORE UPDATE ON ai_gateway_capability_observations
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability
  OR NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
    AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
    AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.state = 'completed'
    AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;
