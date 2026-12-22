import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { pdfAssetsPlugin } from "./pdf-assets-plugin.ts";

export default defineConfig({
  plugins: [react(), pdfAssetsPlugin()],
  build: { outDir: "../output/zotero-workbench/dist", emptyOutDir: true, rollupOptions: { input: "workbench.html" } },
});
