/**
 * Playwright fixtures for halugraph end-to-end tests.
 *
 * `hlg` gives every test its own world — a temp project, a temp `HALUGRAPH_HOME`, a deterministic git
 * environment and a real server process on a free port — stopped and deleted afterwards (see
 * project.ts). The UI build comes from global-setup.ts (`HALUGRAPH_E2E_UI_DIR`).
 *
 *   import { test, expect } from './fixtures';
 *   test('…', async ({ page, hlg }) => {
 *     await page.goto(hlg.url);
 *     const res = await hlg.client(['notify', 'hi']);       // the project's python agent client
 *     const state = await hlg.api.get('/api/state');        // UI-side HTTP calls
 *   });
 *
 * Pages start with the first-visit tutorial invitation dismissed (see `tutorialInvitation`), and the new project in the
 * full editor (see `startView`).
 */
import { test as base, expect } from '@playwright/test';
import { PHONE_LAYOUT_STORAGE_KEY, TUTORIAL_STORAGE_KEY, VIEW_STORAGE_KEY, dismissTutorialInvitation, rememberFullEditor, rememberPhoneLayout, startProject, uiLoadProblem, type FailedRequest, type FakeAgentsOptions, type HlgProject } from './project';

export type { ClientResult, FakeAgentsOptions, LaunchRecord, HlgApi, HlgProject } from './project';
export { TUTORIAL_STORAGE_KEY, VIEW_STORAGE_KEY, opencodeAuthPath, startProject } from './project';

export interface HlgOptions {
  /**
   * Show the first-visit tutorial invitation (default false: the fixture's context marks it dismissed
   * on the UI origin, unless the page already stored tutorial progress). Specs about the invitation or
   * the tour opt in with `test.use({ tutorialInvitation: true })`.
   */
  tutorialInvitation: boolean;
  /**
   * *(chat first)* The view the project opens in: `full` (default: as if it had been chosen before), or `null`: what the app
   * decides — the chat for the new project of the fixture. `test.use({ startView: null })` for specs about the chat.
   */
  startView: 'full' | null;
  /**
   * *(mobile first)* **Phone layout**: `auto` (default: the phone form below 768 px and on a phone), or the choice the browser
   * remembers. `test.use({ phoneLayout: 'never' })` for specs about the desktop's own narrow window.
   */
  phoneLayout: 'auto' | 'always' | 'never';
  /**
   * *(M5)* Fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs on the server's PATH for the agent launcher
   * (default null: none — the machine's real PATH). `test.use({ fakeAgents: {} })` installs all three (default
   * versions); `{ claude: false }` leaves Claude Code missing; `{ codex: '0.1.2504251709' }` is the obsolete Codex;
   * `{ opencode: '0.0.55' }` the archived Go `opencode`. Launches are logged: `hlg.fakeAgents!.launches()`.
   * Every server runs with the OpenCode guards and no model set up (project.ts `worldEnv`, `opencodeAuthPath`).
   */
  fakeAgents: FakeAgentsOptions | null;
  /**
   * Extra command-line options for the server (default none). `test.use({ serverArgs: ['--poll'] })`
   * watches files by polling, `['--no-poll']` by native events (e2e/external-changes.spec.ts runs in both).
   */
  serverArgs: string[];
}

export const test = base.extend<HlgOptions & { hlg: HlgProject }>({
  tutorialInvitation: [false, { option: true }],
  startView: ['full', { option: true }],
  phoneLayout: ['auto', { option: true }],
  fakeAgents: [null, { option: true }],
  serverArgs: [[], { option: true }],
  hlg: async ({ fakeAgents, serverArgs }, use, testInfo) => {
    const uiDir = process.env.HALUGRAPH_E2E_UI_DIR;
    if (!uiDir) throw new Error('HALUGRAPH_E2E_UI_DIR is not set — add globalSetup: "./e2e/global-setup.ts" to playwright.config.ts');
    // label: named by the end-of-run leftover check (global-setup.ts) if anything this test started outlives it
    const label = `${testInfo.file.split(/[\\/]/).pop()}:${testInfo.line} › ${testInfo.title}`;
    const project = await startProject({ uiDir, label, ...(fakeAgents ? { fakeAgents } : {}), ...(serverArgs.length ? { extraArgs: serverArgs } : {}) });
    try {
      await use(project);
    } finally {
      await project.dispose();
    }
  },
  // Every page of the test's context (also ones opened with context.newPage()) gets the init script.
  // Depending on `hlg` also closes the browser context before the server stops.
  // It also records the browser's failed requests: when the test failed and the page ran without the
  // app's own files (a stylesheet that never arrived: no layout, a click times out far away), the reason
  // is added as a second error (uiLoadProblem in project.ts).
  context: async ({ context, hlg, tutorialInvitation, startView, phoneLayout }, use, testInfo) => {
    if (!tutorialInvitation) {
      await context.addInitScript(dismissTutorialInvitation, { origin: new URL(hlg.url).origin, key: TUTORIAL_STORAGE_KEY });
    }
    if (startView === 'full') await context.addInitScript(rememberFullEditor, { origin: new URL(hlg.url).origin, key: VIEW_STORAGE_KEY, root: hlg.root });
    if (phoneLayout !== 'auto') await context.addInitScript(rememberPhoneLayout, { origin: new URL(hlg.url).origin, key: PHONE_LAYOUT_STORAGE_KEY, choice: phoneLayout });
    const failed: FailedRequest[] = [];
    context.on('requestfailed', (request) => failed.push({ url: request.url(), failure: request.failure()?.errorText ?? null }));
    await use(context);
    const problem = testInfo.status !== testInfo.expectedStatus ? uiLoadProblem(hlg.url, failed) : null;
    if (problem) throw new Error(problem);
  },
});

export { expect };
