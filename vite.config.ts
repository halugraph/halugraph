import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { terminalTokenPlugin } from './scripts/viteTerminalToken.mjs';

// The UI lives in src/ui and is built into dist/ui, which the vibegraph server serves at "/".
// In dev (`npm run dev:ui`) API/WebSocket/preview requests are proxied to a running server, and the
// server's terminal token is copied into Vite's index.html (scripts/viteTerminalToken.mjs; spec §11).
const backend = process.env.VIBEGRAPH_BACKEND ?? 'http://127.0.0.1:4747';

export default defineConfig({
  root: 'src/ui',
  base: './',
  plugins: [react(), terminalTokenPlugin({ backend })],
  build: {
    outDir: '../../dist/ui',
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': backend,
      '/preview': backend,
      '/ws': { target: backend.replace(/^http/, 'ws'), ws: true },
    },
  },
});
