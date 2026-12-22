-- 065: a settled model step keeps a bounded token saying which provider failure it was (AR2, 8 November 2026).
-- Run 23 spent an approved thinking call and ended as `outcome_unknown` / `provider_failure` after 23 s. Every connection error that is
-- neither a timeout nor a cancellation collapses to that one code, and the step row kept nothing else, so the failure could not be
-- diagnosed from its own evidence without paying for another run.
--
-- The token is provider-neutral and bounded: an AiConnectionError code, `api_<status>` for a provider status, or `error_<name>`. No
-- message, body, header, key, source text or model output is stored here. It is written once, in the same UPDATE that settles the step,
-- and the existing `research_agent_model_step_terminal` trigger already refuses any later update of a settled row.
ALTER TABLE research_agent_model_steps ADD COLUMN provider_error_code TEXT
  CHECK (provider_error_code IS NULL OR (length(provider_error_code) BETWEEN 1 AND 64
    AND provider_error_code NOT GLOB '*[^a-z0-9_.]*'));
