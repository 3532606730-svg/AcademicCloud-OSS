import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { pdfAssetsPlugin } from "./pdf-assets-plugin.ts";

// The connector must match the current source and the current pairing policy.
function memberConnector(): Plugin {
  const filename = "local-ocr-connector.zip";
  function compile() {
    const script = fileURLToPath(new URL("../compute/scripts/build-member-ocr-kit.mjs", import.meta.url));
    execFileSync(process.execPath, [script], { windowsHide: true });
    return readFileSync(new URL("../output/vnext/member-local-ocr-connector/local-ocr-connector.zip", import.meta.url));
  }
  return {
    name: "academiccloud-member-connector",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: filename, source: compile() });
    },
    configureServer(server) {
      const archive = compile();
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split("?")[0];
        if (path !== server.config.base + filename || !["HEAD", "GET"].includes(request.method ?? "")) return next();
        response.setHeader("Content-Type", "application/zip");
        response.setHeader("Content-Length", archive.length);
        response.end(request.method === "HEAD" ? undefined : archive);
      });
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL("./workstation", import.meta.url)),
  base: "/workstation/",
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  plugins: [react(), pdfAssetsPlugin(), memberConnector()],
  build: {
    outDir: fileURLToPath(new URL("./dist-workstation", import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
            { name: "vendor-editor", test: /node_modules[\\/](?:@tiptap|prosemirror-[^\\/]+)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5174,
    fs: { allow: [fileURLToPath(new URL("../", import.meta.url))] },
    proxy: { "/api": "http://127.0.0.1:3000" },
  },
});
