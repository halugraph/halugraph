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
 *
 * Pages start with the first-visit tutorial invitation dismissed (see `tutorialInvitation`).
 */
import { test as base, expect } from '@playwright/test';
import { TUTORIAL_STORAGE_KEY, dismissTutorialInvitation, startProject, type VgProject } from './project';

export type { ClientResult, VgApi, VgProject } from './project';
export { TUTORIAL_STORAGE_KEY, startProject } from './project';

export interface VgOptions {
  /**
   * Show the first-visit tutorial invitation (default false: the fixture's context marks it dismissed
   * on the UI origin, unless the page already stored tutorial progress). Specs about the invitation or
   * the tour opt in with `test.use({ tutorialInvitation: true })`.
   */
  tutorialInvitation: boolean;
}

export const test = base.extend<VgOptions & { vg: VgProject }>({
  tutorialInvitation: [false, { option: true }],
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
  // Every page of the test's context (also ones opened with context.newPage()) gets the init script.
  // Depending on `vg` also closes the browser context before the server stops.
  context: async ({ context, vg, tutorialInvitation }, use) => {
    if (!tutorialInvitation) {
      await context.addInitScript(dismissTutorialInvitation, { origin: new URL(vg.url).origin, key: TUTORIAL_STORAGE_KEY });
    }
    await use(context);
  },
});

export { expect };
