/**
 * Playwright global setup: build the web UI ONCE per test run into a unique temp folder and expose it to
 * the workers as `HALUGRAPH_E2E_UI_DIR` (each test's server is started with `--ui-dir` on it, see
 * fixtures.ts). The returned function (global teardown) removes the folder. *(M6)* The logic is
 * project.ts `prepareRun` (unit-tested): a build that fails removes the run's folders before the error goes up.
 *
 * The leftover guard (e2e/AGENTS.md rule 9): every server the workers launch is recorded in a ledger
 * (`HALUGRAPH_E2E_LEDGER`: pid, temp world, the test's title); at the end of the run anything still alive
 * that belongs to one of those worlds — by command line, on Linux by environment (terminal children), on
 * Windows the pseudo console of a gone server (a leaked terminal child holds it), *(M6)* or by a recorded
 * pid (`recordProcess`: the fake MCP agent and its relay) — fails the run, named, after a 10 s grace, and
 * is ended (project.ts `assertNoLeftovers`).
 *
 * To iterate quickly, pre-build once (`npx vite build --outDir /tmp/hlg-ui`) and run with
 * `HALUGRAPH_E2E_UI_DIR=/tmp/hlg-ui npx playwright test` — an existing build is then reused and kept.
 */
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRun } from './project';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The run's folders and their teardown (project.ts `prepareRun`: a failed build leaves nothing behind). */
export default function globalSetup(): Promise<() => Promise<void>> {
  return prepareRun({
    build: (dir) =>
      execFileSync(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', dir, '--emptyOutDir', '--logLevel', 'warn'], {
        cwd: REPO,
        stdio: 'inherit',
      }),
  });
}
