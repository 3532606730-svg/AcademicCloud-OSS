/** Supervised, ephemeral local research execution. No browser session, file grant or cloud fallback. */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const contractCandidates = [
  new URL("../compute-runtime/node_modules/@academiccloud/compute-contracts/dist/local-research.js", import.meta.url),
  new URL("../../compute-contracts/dist/local-research.js", import.meta.url),
];
let contractPromise;
function contract() {
  const candidate = contractCandidates.find(url => existsSync(fileURLToPath(url)));
  if (!candidate) return Promise.reject(new Error("runtime_unavailable"));
  return contractPromise ??= import(candidate.href);
}
const code = value => ["invalid_input", "aborted", "runtime_unavailable", "protocol_mismatch", "result_too_large"].includes(value)
  ? value : "worker_failed";

export class DesktopLocalResearch {
  #active = null;
  #closed = false;

  constructor({ spawnWorker } = {}) {
    this.spawnWorker = spawnWorker;
  }

  async capabilities() {
    try {
      const shared = await contract();
      const runtimePresent = [new URL("../compute-runtime/local-research.js", import.meta.url),
        new URL("../../compute/dist/local-research.js", import.meta.url)].some(url => existsSync(fileURLToPath(url)));
      return { protocolVersion: shared.LOCAL_RESEARCH_PROTOCOL_VERSION, engineVersion: shared.LOCAL_RESEARCH_ENGINE_VERSION,
        operations: ["chronology", "collation"], placement: "device_local", network: false, persisted: false,
        sourceAuthority: false, limits: shared.LOCAL_RESEARCH_LIMITS,
        available: !this.#closed && typeof this.spawnWorker === "function" && runtimePresent };
    } catch { return { available: false, code: "runtime_unavailable" }; }
  }

  async execute(raw, { signal } = {}) {
    if (this.#closed) return { ok: false, code: "closed" };
    if (signal?.aborted) return { ok: false, code: "aborted" };
    if (this.#active) return { ok: false, code: "busy" };
    // Reserve the single slot before asynchronous loading so rapid requests cannot both spawn.
    const active = { cancel: null };
    this.#active = active;
    try {
      let shared, request;
      try {
        shared = await contract();
        request = shared.normalizeLocalResearchRequest(raw);
        if (Buffer.byteLength(JSON.stringify(request), "utf8") > shared.LOCAL_RESEARCH_LIMITS.requestBytes) {
          return { ok: false, code: "invalid_input" };
        }
      } catch (error) { return { ok: false, code: error?.code === "invalid_input" ? "invalid_input" : "runtime_unavailable" }; }
      if (this.#closed) return { ok: false, code: "closed" };
      if (signal?.aborted) return { ok: false, code: "aborted" };
      if (typeof this.spawnWorker !== "function") return { ok: false, code: "runtime_unavailable" };
      const jobId = randomUUID();
      let worker;
      try { worker = this.spawnWorker(fileURLToPath(new URL("./local-research-worker.mjs", import.meta.url))); }
      catch { return { ok: false, code: "runtime_unavailable" }; }
      return await new Promise(resolve => {
        let settled = false;
        const finish = result => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", abort);
          worker.removeListener("message", message);
          worker.removeListener("exit", exit);
          // Keep an error sink until the process exits (e.g. a late IPC callback after cancellation).
          try { worker.kill(); } catch {}
          resolve(result);
        };
        const abort = () => finish({ ok: false, code: "aborted" });
        const exit = () => finish({ ok: false, code: "worker_failed" });
        const message = rawMessage => {
          const reply = rawMessage?.data ?? rawMessage;
          if (!reply || reply.jobId !== jobId) return;
          if (reply.protocolVersion !== shared.LOCAL_RESEARCH_PROTOCOL_VERSION) {
            finish({ ok: false, code: "protocol_mismatch" });
            return;
          }
          if (reply.ok !== true) { finish({ ok: false, code: code(reply.code) }); return; }
          if (reply.engineVersion !== shared.LOCAL_RESEARCH_ENGINE_VERSION || reply.operation !== request.operation
            || !reply.value || typeof reply.value !== "object"
            || reply.value.observation !== (request.operation === "chronology" ? "historical_chronology_conversion" : "textual_witness_collation")
            || reply.execution?.placement !== "device_local" || !Number.isSafeInteger(reply.execution.workerPid)
            || reply.execution.workerPid <= 0 || reply.execution.workerPid === process.pid
            || !["electron_utility_process", "node_child_process"].includes(reply.execution.transport)
            || !Number.isFinite(reply.execution.durationMs) || reply.execution.durationMs < 0
            || reply.execution.network !== false || reply.execution.persisted !== false || reply.execution.sourceAuthority !== false) {
            finish({ ok: false, code: "protocol_mismatch" });
            return;
          }
          if (Buffer.byteLength(JSON.stringify(reply), "utf8") > shared.LOCAL_RESEARCH_LIMITS.responseBytes) {
            finish({ ok: false, code: "result_too_large" });
            return;
          }
          finish(reply);
        };
        active.cancel = abort;
        worker.on("message", message);
        worker.on("exit", exit);
        worker.on("error", exit);
        signal?.addEventListener("abort", abort, { once: true });
        try {
          const payload = { type: "execute", protocolVersion: shared.LOCAL_RESEARCH_PROTOCOL_VERSION, jobId, request };
          if (typeof worker.postMessage === "function") worker.postMessage(payload);
          else worker.send(payload, error => { if (error) exit(); });
        } catch { exit(); }
      });
    } finally { if (this.#active === active) this.#active = null; }
  }

  close() {
    this.#closed = true;
    this.#active?.cancel?.();
  }
}
