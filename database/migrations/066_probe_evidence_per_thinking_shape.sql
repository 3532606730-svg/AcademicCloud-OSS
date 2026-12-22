-- 066: probe evidence is per thinking shape, so one mode's probe never licenses another (ADR-073 §Evidence per mode, 8 November 2026).
-- A probe that passed with thinking off says nothing about a thinking-on request, and an effort level is its own request shape. Both the
-- attempt (the consent scope) and the observation (the evidence) therefore carry `thinking_control`, and the observation's key grows the
-- column so the same capability can hold one row per shape.
--
-- Earlier probes used the saved profile shape but did not store it in the attempt. Recover that shape only when both revisions
-- and the old token ceiling match. Keep other attempts as historical receipts with an unrecorded shape. Such receipts cannot
-- authorize another request or serve as current capability evidence.
--
-- Rebuild follows 047/064: parent and child together, because dropping only the parent leaves the child's triggers pointing at a dropped
-- table. Columns, row order and every other constraint are preserved exactly.
CREATE TABLE ai_gateway_probe_attempts_next (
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

CREATE TABLE ai_gateway_capability_observations_next (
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
  FOREIGN KEY (account_id, profile_id, attempt_id) REFERENCES ai_gateway_probe_attempts_next(account_id, profile_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO ai_gateway_probe_attempts_next
  (id, account_id, profile_id, capability, profile_revision, credential_revision, adapter_version, thinking_control, max_output_tokens,
   quoted_at, consent_expires_at, consented_at, deadline_at, dispatched_at, finished_at, state, outcome, reason_code, input_tokens, output_tokens, proof_json)
SELECT a.id, a.account_id, a.profile_id, a.capability, a.profile_revision, a.credential_revision, a.adapter_version,
   CASE WHEN p.id IS NOT NULL AND a.max_output_tokens = CASE
     WHEN p.thinking_control IN ('thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max') THEN 4096 ELSE 128 END
   THEN COALESCE(p.thinking_control, 'provider_default') ELSE 'legacy_unrecorded' END,
   a.max_output_tokens, a.quoted_at, a.consent_expires_at, a.consented_at, a.deadline_at, a.dispatched_at, a.finished_at,
   a.state, a.outcome, a.reason_code, a.input_tokens, a.output_tokens, a.proof_json
FROM ai_gateway_probe_attempts a
LEFT JOIN ai_gateway_profiles p ON p.account_id = a.account_id AND p.id = a.profile_id
  AND p.revision = a.profile_revision AND p.credential_revision = a.credential_revision;
INSERT INTO ai_gateway_capability_observations_next
  (account_id, profile_id, capability, thinking_control, profile_revision, credential_revision, adapter_version, attempt_id, status, reason_code,
   checked_at, expires_at, proof_json)
SELECT o.account_id, o.profile_id, o.capability, a.thinking_control, o.profile_revision, o.credential_revision, o.adapter_version,
   o.attempt_id, o.status, o.reason_code, o.checked_at, o.expires_at, o.proof_json
FROM ai_gateway_capability_observations o
JOIN ai_gateway_probe_attempts_next a ON a.account_id = o.account_id AND a.profile_id = o.profile_id AND a.id = o.attempt_id
WHERE a.thinking_control != 'legacy_unrecorded';
DROP TABLE ai_gateway_capability_observations;
DROP TABLE ai_gateway_probe_attempts;
-- SQLite updates the replacement child's foreign key while renaming its parent.
ALTER TABLE ai_gateway_probe_attempts_next RENAME TO ai_gateway_probe_attempts;
ALTER TABLE ai_gateway_capability_observations_next RENAME TO ai_gateway_capability_observations;

CREATE INDEX ai_gateway_probe_attempts_account ON ai_gateway_probe_attempts(account_id, quoted_at DESC, id DESC);
CREATE INDEX ai_gateway_probe_attempts_deadline ON ai_gateway_probe_attempts(state, deadline_at);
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

-- Evidence must come from a completed attempt of the same account, profile, capability, revisions, adapter and shape.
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
