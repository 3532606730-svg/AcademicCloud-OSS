import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: fileURLToPath(new URL("../desktop/src/public-catalog-runtime.ts", import.meta.url)),
    outDir: fileURLToPath(new URL("../desktop/out/research-runtime", import.meta.url)),
    target: "node24",
    rolldownOptions: { output: { format: "cjs", entryFileNames: "public-catalog.cjs", codeSplitting: false } },
  },
});
