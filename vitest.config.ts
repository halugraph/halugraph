import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Tests run in parallel (vitest runs files concurrently across workers by default).
// - "node" project: shared model, server, cloud (M7), templates, python-client integration tests, the desktop
//   packages' native and shell parts (installers, packaging/)
// - "ui" project: React components/stores in jsdom (the project UI and, M7, the cloud dashboard)
export default defineConfig({
  test: {
    globals: true,
    projects: [
      {
        test: {
          name: 'node',
          globals: true,
          environment: 'node',
          include: ['src/shared/**/*.test.ts', 'src/server/**/*.test.ts', 'src/cloud/**/*.test.ts', 'templates/**/*.test.ts', 'client/**/*.test.ts', 'scripts/**/*.test.ts', 'packaging/**/*.test.ts'],
          testTimeout: 30000,
          hookTimeout: 30000,
          pool: 'forks',
        },
      },
      {
        plugins: [react()],
        test: {
          name: 'ui',
          globals: true,
          environment: 'jsdom',
          include: ['src/ui/**/*.test.{ts,tsx}', 'src/dashboard/**/*.test.{ts,tsx}'],
          setupFiles: ['src/ui/test/setup.ts'],
          testTimeout: 30000,
          css: false,
        },
      },
    ],
  },
});
