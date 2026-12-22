const limit = 24;
const localChecks = new Set(["pdf_integrity", "search_rebuild"]);
const knownStates = new Set(["empty", "busy", "changed", "timed_out", "unavailable"]);

function diagnosticStatus(result) {
  if (result?.state === "checked") return result.needsRefresh || result.unreadable ? "attention" : "ok";
  if (result?.state === "ready") return "ok";
  return knownStates.has(result?.state) ? result.state : "unavailable";
}

export class DesktopSessionDiagnostics {
  #events = [];
  #generation = 0;

  constructor(readSession) {
    this.readSession = readSession;
  }

  async #binding() {
    try { return (await this.readSession())?.key ?? null; }
    catch { return null; }
  }

  clear() {
    this.#generation++;
    this.#events = [];
  }

  async track(operation, run) {
    const generation = this.#generation;
    const binding = await this.#binding();
    const started = performance.now();
    let result;
    try {
      result = await run();
      return result;
    } finally {
      const durationMs = Math.round(performance.now() - started);
      const current = binding && await this.#binding();
      if (current && binding === current && generation === this.#generation && localChecks.has(operation)) {
        // Keep operation categories and outcomes only. Raw results can contain private titles.
        const entry = { operation, state: diagnosticStatus(result), at: new Date().toISOString(), durationMs };
        this.#events.unshift({ binding, entry });
        this.#events.splice(limit);
      }
    }
  }

  async recent() {
    const generation = this.#generation;
    const binding = await this.#binding();
    if (!binding || generation !== this.#generation) return null;
    return this.#events.filter(event => event.binding === binding).map(event => ({ ...event.entry }));
  }
}
