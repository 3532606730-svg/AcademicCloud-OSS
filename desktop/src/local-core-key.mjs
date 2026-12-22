import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

// Only the main process opens this DPAPI-protected key. The Core vault separately binds
// each encrypted credential to its own account, provider, credential revision and origin.
export async function deviceVaultKey(databasePath, storage) {
  await mkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const valid = state => state?.version === 1 && (state.key === null ||
    (typeof state.key === "string" && /^[A-Za-z0-9+/]{43}=$/u.test(state.key) && Buffer.from(state.key, "base64").toString("base64") === state.key));
  const store = new SealedJsonStore(join(dirname(databasePath), "device-vault.key"), storage, 8192, () => ({ version: 1, key: null }), valid);
  const prior = await store.read();
  if (prior.key) return prior.key;
  let key;
  const saved = await store.update(state => {
    key = state.key ?? randomBytes(32).toString("base64");
    state.key = key;
    return true;
  });
  if (!saved) throw new Error("device_vault_unavailable");
  return key;
}
