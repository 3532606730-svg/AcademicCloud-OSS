import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function localCoreDatabasePath(rootDir, origin, accountId) {
  const partition = createHash("sha256").update(JSON.stringify([origin, accountId])).digest("hex");
  return join(rootDir, "local-core-v1", partition, "core.sqlite");
}

export function localCoreFailureCode(code) {
  return ["device_core_busy", "device_upgrade_in_progress", "device_upgrade_space", "device_upgrade_temp_space", "device_upgrade_backup_failed"].includes(code)
    ? code : "device_core_unavailable";
}

const repo = fileURLToPath(new URL("../../", import.meta.url));

// In a package, all three paths are supplied by Electron main using immutable packaged resources.
export class DesktopLocalCoreProcess {
  #child;
  #next = 0;
  #pending = new Map();
  #hostCalls = new Map();
  #closed = false;
  #opening;
  #upgrade = false;
  #waiting;

  constructor({ nodePath = process.execPath, entryPath = join(repo, "backend/dist/local-runtime/entry.js"),
    databaseAssets = join(repo, "database"), openTimeoutMs = 90_000, databasePath, accountId, loginName, accountOrigin, vaultKey, modelPolicies = [],
    authorizeModel = async () => false, authorizeOcrModel = async () => false, loadDirectory = async () => null, deviceEvidence = async () => null }) {
    if (!nodePath || (process.versions.electron && nodePath === process.execPath)) throw new Error("device_node_unavailable");
    const env = {};
    for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP", "LANG"]) if (process.env[key]) env[key] = process.env[key];
    this.#child = fork(entryPath, [], { execPath: nodePath, cwd: dirname(entryPath), execArgv: [], env,
      windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json" });
    this.#child.on("error", () => this.close());
    this.#child.once("disconnect", () => this.close());
    this.#child.once("exit", () => this.close());
    this.#child.on("message", reply => {
      if (reply?.type === "cancel-host") {
        this.#hostCalls.get(reply.nonce)?.abort();
        this.#hostCalls.delete(reply.nonce);
        return;
      }
      const authorize = reply?.type === "authorize-ocr-model" ? authorizeOcrModel : reply?.type === "authorize-model" ? authorizeModel : null;
      if ((authorize || ["get-directory","get-device-evidence"].includes(reply?.type)) && Number.isSafeInteger(reply.nonce)) {
        const controller = new AbortController();
        this.#hostCalls.set(reply.nonce,controller);
        void Promise.resolve().then(async () => {
          if (authorize) return {type:"model-authority",allowed:await authorize(controller.signal) === true};
          if (reply.type === "get-directory") return {type:"directory",directory:await loadDirectory(reply.accountId,reply.kind === "capability-matrix",reply.input === true,controller.signal)};
          return {type:"device-evidence",directory:await deviceEvidence(reply.accountId,reply.kind,reply.input,controller.signal)};
        }).catch(() => authorize ? {type:"model-authority",allowed:false}
          : {type:reply.type === "get-directory" ? "directory" : "device-evidence",directory:null}).then(result => {
          this.#hostCalls.delete(reply.nonce);
          if (!controller.signal.aborted && !this.#closed && this.#child.connected) this.#child.send({...result,nonce:reply.nonce},()=>{});
        });
        return;
      }
      const call = this.#pending.get(reply?.id);
      if (!call) return;
      if (reply.type === "upgrade-started" && reply.id === 1) { this.#upgrade = true; return; }
      this.#pending.delete(reply.id);
      if (reply.ok === true) call.resolve(reply.value);
      else call.reject(new Error(localCoreFailureCode(reply.code)));
    });
    // Bound the caller's wait, not an active SQLite snapshot or migration.
    // The next request observes the same open result, including late failures.
    const slow = Promise.withResolvers();
    const timer = setTimeout(() => {
      if (this.#upgrade) slow.reject(new Error("device_upgrade_in_progress"));
      else this.close();
    },openTimeoutMs);
    this.#opening = this.call("open", { databaseAssets, databasePath, accountId, loginName, accountOrigin, vaultKey, modelPolicies })
      .finally(()=>{ clearTimeout(timer); this.#waiting=null; });
    this.#waiting = Promise.race([this.#opening,slow.promise]);
  }

  get upgrading() { return this.#upgrade && !!this.#waiting; }

  get ready() { return this.#waiting ?? this.#opening; }

  get closed() { return this.#closed; }

  call(action, input) {
    if (this.#closed) return Promise.reject(new Error("device_core_unavailable"));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try { this.#child.send({ id, action, input }, error => { if (error) this.close(); }); }
      catch { this.close(); }
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const {reject} of this.#pending.values()) reject(new Error("device_core_unavailable"));
    this.#pending.clear();
    for (const controller of this.#hostCalls.values()) controller.abort();
    this.#hostCalls.clear();
    if (this.#child.connected) this.#child.disconnect();
    if (this.#child.exitCode === null) this.#child.kill();
  }
}
