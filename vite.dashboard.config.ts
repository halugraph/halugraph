import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The cloud dashboard and admin page (src/dashboard, spec §13.2), built into dist/dashboard by scripts/build.mjs.
// The gateway serves these files at /_/dash/ (immutable) and the page itself at /<login>/ and /_/admin/, so every
// asset URL is absolute under /_/dash/. The gateway's CSP allows no inline script: no module-preload polyfill
// (modern browsers only) and an index.html without inline scripts (src/dashboard/App.test.tsx checks it).
const root = fileURLToPath(new URL('./src/dashboard', import.meta.url));

export default defineConfig({
  root,
  base: '/_/dash/',
  plugins: [react()],
  build: {
    outDir: '../../dist/dashboard',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    modulePreload: { polyfill: false },
  },
});
