-- Preserve the window used for prompt fitting. NULL retains legacy static fitting.
ALTER TABLE research_agent_model_steps ADD COLUMN context_window_tokens INTEGER
  CHECK (context_window_tokens IS NULL OR context_window_tokens BETWEEN 1 AND 2147483647);
CREATE TRIGGER research_agent_model_step_context_identity
BEFORE UPDATE OF context_window_tokens ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step context window is immutable'); END;
