const denied = () => ({ ok: false, code: "not_authorized" });
const validRequestId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);

export class DesktopLocalResearchHost {
  #active = null;
  #generation = 0;

  constructor({ runtime, access, trustedFrame, authorize }) {
    this.runtime = runtime;
    this.access = access;
    this.trustedFrame = trustedFrame;
    this.authorize = authorize ?? (() => this.#authority());
  }

  async #authority() {
    const binding = await this.access.sessionKey();
    if (!binding) return null;
    const state = await this.access.available();
    // Offline work reuses the existing bounded source lease; a cookie alone
    // cannot turn a failed or expired login into local research authority.
    if (state.state !== "online" && !(state.state === "offline" && state.entries.length > 0)) return null;
    return await this.access.isCurrentBinding(binding.key) ? binding.key : null;
  }

  async capabilities(event) {
    if (!this.trustedFrame(event)) return null;
    const generation = this.#generation;
    try {
      const binding = await this.authorize();
      if (!binding || generation !== this.#generation || !this.trustedFrame(event)) return null;
      const value = await this.runtime.capabilities();
      return generation === this.#generation && this.trustedFrame(event) && await this.access.isCurrentBinding(binding) ? value : null;
    } catch { return null; }
  }

  async execute(event, requestId, request) {
    if (!this.trustedFrame(event)) return denied();
    if (!validRequestId(requestId)) return { ok: false, code: "invalid_input" };
    if (this.#active) return { ok: false, code: "busy" };
    const active = { requestId, sender: event.sender, frame: event.senderFrame,
      controller: new AbortController(), generation: this.#generation, binding: null };
    this.#active = active;
    try {
      active.binding = await this.authorize();
      if (!active.binding || active.generation !== this.#generation || !this.trustedFrame(event)) return denied();
      if (active.controller.signal.aborted) return { ok: false, code: "aborted" };
      const value = await this.runtime.execute(request, { signal: active.controller.signal });
      if (active.generation !== this.#generation || !this.trustedFrame(event) ||
        !await this.access.isCurrentBinding(active.binding)) return denied();
      return value;
    } catch { return { ok: false, code: "worker_failed" }; }
    finally { if (this.#active === active) this.#active = null; }
  }

  async cancel(event, requestId) {
    const active = this.#active;
    if (!this.trustedFrame(event) || !active || active.requestId !== requestId ||
      active.sender !== event.sender || active.frame !== event.senderFrame) return false;
    if (active.binding && !await this.access.isCurrentBinding(active.binding)) return false;
    active.controller.abort();
    return true;
  }

  invalidate() {
    this.#generation++;
    this.#active?.controller.abort();
  }

  close() {
    this.invalidate();
    this.runtime.close();
  }
}
