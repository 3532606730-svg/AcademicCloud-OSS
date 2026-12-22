import { AI_THINKING_MODES, type AiThinkingControl, type AiThinkingMode } from "../ai-gateway/contracts.js";

/** The saved shape (or null for the provider default) a mode asks the wire for; `null` mode means the profile's saved shape governs. */
export const thinkingModeShape = (mode: AiThinkingMode | null, saved: AiThinkingControl | null): AiThinkingControl | null =>
  mode === null ? saved : AI_THINKING_MODES[mode];
