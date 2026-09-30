import { defineConfig, devices } from '@playwright/test';
import { BROWSER_ARGS } from './e2e/project';

// End-to-end tests drive the real built app (dist/) against throwaway projects.
// Each test file starts its own vibegraph server on a free port via e2e/fixtures.ts,
// so files run fully in parallel.
export default defineConfig({
  testDir: 'e2e',
  // builds the UI once per run into a temp dir (see e2e/global-setup.ts)
  globalSetup: './e2e/global-setup.ts',
  // traces / screenshots of failures. Parallel runs in one checkout must not share it (each run wipes
  // it at start): PW_OUTPUT_DIR=<private dir> or `--output <private dir>` (see e2e/README.md).
  outputDir: process.env.PW_OUTPUT_DIR || 'test-results',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 6,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    // fake sound output, never the machine's (a stalled sound server delayed `playing`: e2e/project.ts)
    launchOptions: { args: [...BROWSER_ARGS] },
    viewport: { width: 1600, height: 1000 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
