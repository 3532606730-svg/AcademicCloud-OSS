/** Only the pinned deterministic Compute module is reachable through this private worker protocol. */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const port = process.parentPort ?? null;
const send = value => port ? port.postMessage(value) : process.send?.(value);
const candidates = [new URL("../compute-runtime/local-research.js", import.meta.url),
  new URL("../../compute/dist/local-research.js", import.meta.url)];
const candidate = candidates.find(url => existsSync(fileURLToPath(url)));
let started = false;

async function handle(raw) {
  const message = raw?.data ?? raw;
  if (started) return;
  started = true;
  const protocolVersion = "academiccloud-local-research-v1";
  const base = { jobId: message?.jobId, protocolVersion };
  if (!message || message.type !== "execute" || message.protocolVersion !== protocolVersion
    || typeof message.jobId !== "string" || !/^[a-f0-9-]{36}$/u.test(message.jobId)) {
    send({ ...base, ok: false, code: "protocol_mismatch" });
    return;
  }
  if (!candidate) { send({ ...base, ok: false, code: "runtime_unavailable" }); return; }
  try {
    const { executeLocalResearch, LOCAL_RESEARCH_MANIFEST, LOCAL_RESEARCH_LIMITS } = await import(candidate.href);
    if (LOCAL_RESEARCH_MANIFEST.protocolVersion !== protocolVersion) {
      send({ ...base, ok: false, code: "protocol_mismatch" });
      return;
    }
    const start = performance.now();
    if (Buffer.byteLength(JSON.stringify(message.request), "utf8") > LOCAL_RESEARCH_LIMITS.requestBytes) {
      send({ ...base, ok: false, code: "invalid_input" });
      return;
    }
    const value = executeLocalResearch(message.request);
    const reply = { ...base, ok: true, engineVersion: LOCAL_RESEARCH_MANIFEST.engineVersion,
      operation: message.request.operation, value,
      execution: { placement: "device_local", transport: process.type === "utility" ? "electron_utility_process" : "node_child_process",
        workerPid: process.pid, durationMs: Math.round((performance.now() - start) * 100) / 100,
        network: false, persisted: false, sourceAuthority: false } };
    if (Buffer.byteLength(JSON.stringify(reply), "utf8") > LOCAL_RESEARCH_LIMITS.responseBytes) {
      send({ ...base, ok: false, code: "result_too_large" });
      return;
    }
    send(reply);
  } catch (error) {
    send({ ...base, ok: false, code: error?.code === "invalid_input" ? "invalid_input" : "worker_failed" });
  }
}
if (port) port.on("message", handle);
else process.on("message", handle);
