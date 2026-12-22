import { randomUUID } from "node:crypto";
import { lstat, open, rename, unlink } from "node:fs/promises";

export class SealedJsonStore {
  #writes = Promise.resolve();

  constructor(path, storage, maxBytes, empty, valid, onCommit) {
    this.onCommit = onCommit;
    this.path = path;
    this.storage = storage;
    this.maxBytes = maxBytes;
    this.empty = empty;
    this.valid = valid;
  }

  decode(bytes) {
    if (bytes.length > this.maxBytes) throw new Error("Invalid sealed file");
    const state = JSON.parse(this.storage.decryptString(bytes));
    if (!this.valid(state)) throw new Error("Invalid sealed data");
    return state;
  }

  async #load() {
    let file;
    try {
      const leaf = await lstat(this.path);
      if (!leaf.isFile() || leaf.size > this.maxBytes) throw new Error("Invalid sealed file");
      file = await open(this.path, "r");
      const stat = await file.stat();
      if (stat.ino !== leaf.ino || stat.dev !== leaf.dev || stat.size !== leaf.size) throw new Error("Invalid sealed file");
      return this.decode(await file.readFile());
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      return this.empty();
    } finally { await file?.close(); }
  }

  whenIdle() { return this.#writes; }

  async read() {
    await this.#writes;
    return this.#load();
  }

  update(edit, stillAuthorized, bindStage) {
    const operation = this.#writes.then(async () => {
      if (!this.storage.isEncryptionAvailable() || this.storage.getSelectedStorageBackend?.() === "basic_text") return false;
      const state = await this.#load();
      if (!(await edit(state))) return false;
      const stage = this.path + "." + randomUUID() + ".tmp";
      try {
        const file = await open(stage, "wx", 0o600);
        try {
          if (bindStage) await bindStage(state,await file.stat({bigint:true}));
          const bytes = this.storage.encryptString(JSON.stringify(state));
          if (bytes.length > this.maxBytes) return false;
          await file.writeFile(bytes);
          await file.sync();
        }
        finally { await file.close(); }
        if (stillAuthorized && !await stillAuthorized()) return false;
        await rename(stage, this.path);
        this.onCommit?.();
        return true;
      } finally { await unlink(stage).catch(() => {}); }
    });
    this.#writes = operation.catch(() => {});
    return operation.catch(() => false);
  }
}
