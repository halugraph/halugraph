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
import { TUTORIAL_STORAGE_KEY, dismissTutorialInvitation, startProject, uiLoadProblem, type FailedRequest, type FakeAgentsOptions, type VgProject } from './project';

export type { ClientResult, FakeAgentsOptions, LaunchRecord, VgApi, VgProject } from './project';
export { TUTORIAL_STORAGE_KEY, startProject } from './project';

export interface VgOptions {
  /**
   * Show the first-visit tutorial invitation (default false: the fixture's context marks it dismissed
   * on the UI origin, unless the page already stored tutorial progress). Specs about the invitation or
   * the tour opt in with `test.use({ tutorialInvitation: true })`.
   */
  tutorialInvitation: boolean;
  /**
   * *(M5)* Fake `claude` / `codex` CLIs on the server's PATH for the agent launcher (default null: none —
   * the machine's real PATH). `test.use({ fakeAgents: {} })` installs both (default versions);
   * `{ claude: false }` leaves Claude Code missing; `{ codex: '0.1.2504251709' }` is the obsolete Codex.
   * Launches are logged: `vg.fakeAgents!.launches()`.
   */
  fakeAgents: FakeAgentsOptions | null;
}

export const test = base.extend<VgOptions & { vg: VgProject }>({
  tutorialInvitation: [false, { option: true }],
  fakeAgents: [null, { option: true }],
  vg: async ({ fakeAgents }, use, testInfo) => {
    const uiDir = process.env.VIBEGRAPH_E2E_UI_DIR;
    if (!uiDir) throw new Error('VIBEGRAPH_E2E_UI_DIR is not set — add globalSetup: "./e2e/global-setup.ts" to playwright.config.ts');
    // label: named by the end-of-run leftover check (global-setup.ts) if anything this test started outlives it
    const label = `${testInfo.file.split(/[\\/]/).pop()}:${testInfo.line} › ${testInfo.title}`;
    const project = await startProject({ uiDir, label, ...(fakeAgents ? { fakeAgents } : {}) });
    try {
      await use(project);
    } finally {
      await project.dispose();
    }
  },
  // Every page of the test's context (also ones opened with context.newPage()) gets the init script.
  // Depending on `vg` also closes the browser context before the server stops.
  // It also records the browser's failed requests: when the test failed and the page ran without the
  // app's own files (a stylesheet that never arrived: no layout, a click times out far away), the reason
  // is added as a second error (uiLoadProblem in project.ts).
  context: async ({ context, vg, tutorialInvitation }, use, testInfo) => {
    if (!tutorialInvitation) {
      await context.addInitScript(dismissTutorialInvitation, { origin: new URL(vg.url).origin, key: TUTORIAL_STORAGE_KEY });
    }
    const failed: FailedRequest[] = [];
    context.on('requestfailed', (request) => failed.push({ url: request.url(), failure: request.failure()?.errorText ?? null }));
    await use(context);
    const problem = testInfo.status !== testInfo.expectedStatus ? uiLoadProblem(vg.url, failed) : null;
    if (problem) throw new Error(problem);
  },
});

export { expect };
