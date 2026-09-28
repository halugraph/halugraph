/**
 * Playwright fixtures for vibegraph end-to-end tests.
 *
 * `vg` gives every test its own world — a temp project, a temp `VIBEGRAPH_HOME`, a deterministic git
 * environment and a real server process on a free port — stopped and deleted afterwards (see
 * project.ts). The UI build comes from global-setup.ts (`VIBEGRAPH_E2E_UI_DIR`).
 *
 *   import { test, expect } from './fixtures';
 *   test('…', async ({ page, vg }) => {
 *     await page.goto(vg.url);
 *     const res = await vg.client(['notify', 'hi']);       // the project's python agent client
 *     const state = await vg.api.get('/api/state');        // UI-side HTTP calls
 *   });
 */
import { test as base, expect } from '@playwright/test';
import { startProject, type VgProject } from './project';

export type { ClientResult, VgApi, VgProject } from './project';
export { startProject } from './project';

export const test = base.extend<{ vg: VgProject }>({
  vg: async ({}, use) => {
    const uiDir = process.env.VIBEGRAPH_E2E_UI_DIR;
    if (!uiDir) throw new Error('VIBEGRAPH_E2E_UI_DIR is not set — add globalSetup: "./e2e/global-setup.ts" to playwright.config.ts');
    const project = await startProject({ uiDir });
    try {
      await use(project);
    } finally {
      await project.dispose();
    }
  },
});

export { expect };
