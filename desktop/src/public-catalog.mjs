import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let runtime;

export function createPublicCatalogRuntime() {
  return {
    async execute(input, { signal }) {
      const packaged = new URL("../research-runtime/public-catalog.cjs", import.meta.url);
      const local = new URL("../out/research-runtime/public-catalog.cjs", import.meta.url);
      const source = existsSync(packaged) ? packaged : local;
      if (!existsSync(source)) return { ok: false, code: "runtime_unavailable" };
      runtime ??= require(fileURLToPath(source));
      return runtime.searchPublicCatalog(input, signal);
    },
    close() {},
  };
}
