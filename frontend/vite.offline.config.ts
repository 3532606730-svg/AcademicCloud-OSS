import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { pdfAssetsPlugin } from "./pdf-assets-plugin.ts";

export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [react(), pdfAssetsPlugin()],
  build: { outDir: "dist-offline", rolldownOptions: { input: fileURLToPath(new URL("./offline.html", import.meta.url)) } },
});
