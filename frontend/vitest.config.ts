import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { pdfAssetsPlugin } from "./pdf-assets-plugin.ts";

export default defineConfig({
  plugins: [react(), pdfAssetsPlugin()],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    restoreMocks: true,
  },
});
