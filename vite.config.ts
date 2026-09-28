import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The UI lives in src/ui and is built into dist/ui, which the vibegraph server serves at "/".
// In dev (`npm run dev:ui`) API/WebSocket/preview requests are proxied to a running server.
const backend = process.env.VIBEGRAPH_BACKEND ?? 'http://127.0.0.1:4747';

export default defineConfig({
  root: 'src/ui',
  base: './',
  plugins: [react()],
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
