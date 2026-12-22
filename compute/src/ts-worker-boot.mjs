// A worker thread does not inherit the `--import tsx` hooks the dev run starts with, so a `.ts` worker would resolve its
// `./x.js` specifiers literally and fail with ERR_MODULE_NOT_FOUND. Register the same rewrite here, then load the real
// worker, so `compute/src` runs unchanged under tsx while a compiled (`dist/*.js`) run never touches this file.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { workerData } from "node:worker_threads";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".") && specifier.endsWith(".js")) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

await import(workerData.entry);
