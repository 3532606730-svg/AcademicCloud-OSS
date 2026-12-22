import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { pdfAssetsPlugin } from './pdf-assets-plugin.ts';
export default defineConfig({
  plugins: [react(), pdfAssetsPlugin(), { name: 'prototype-entry', configureServer(server) { server.middlewares.use((req, _res, next) => { if (req.url === '/') req.url = '/zotero.html'; next(); }); } }],
  build: { outDir: '../output/zotero-prototype/dist', emptyOutDir: true, rollupOptions: { input: 'zotero.html' } },
  server: { host: '127.0.0.1', port: 4342, strictPort: true, proxy: { '/api': 'http://127.0.0.1:4339' } },
});
