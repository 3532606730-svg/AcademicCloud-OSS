import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";

const workstationModules = /(?:\/node_modules\/(?:@tiptap\/|prosemirror-|pdfjs-dist\/)|\/src\/(?:App\.tsx|workstation-api-client\.ts|workstation-main\.tsx|v1-workstation-hub\.tsx|scholarly-studio-dialog\.tsx|scholarly-v2-api\.ts|shared-manuscript-collab\.tsx|global-assistant\.tsx|agent-conversation\.tsx|pdf-reader\.tsx|manuscript-workbench\.tsx))/u;

export default defineConfig({
  plugins: [react(), {
    name: "academiccloud-drive-module-boundary",
    generateBundle(_options, bundle) {
      for (const fileName of ["favicon.svg", "theme-bootstrap.css", "theme-bootstrap.js"]) {
        this.emitFile({ type: "asset", fileName, source: readFileSync(new URL(`./public/${fileName}`, import.meta.url)) });
      }
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const workstationModule = Object.keys(output.modules).find(id => workstationModules.test(id.replaceAll("\\", "/")));
        if (workstationModule) this.error(`Drive includes a Workstation dependency: ${workstationModule}`);
      }
    },
  }],
  build: { copyPublicDir: false },
  // Other HTML entries use separate Vite configs and virtual modules.
  optimizeDeps: { entries: ["index.html"] },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3000",
    },
  },
});
