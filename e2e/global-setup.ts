/**
 * Playwright global setup: build the web UI ONCE per test run into a unique temp folder and expose it to
 * the workers as `HALUGRAPH_E2E_UI_DIR` (each test's server is started with `--ui-dir` on it, see
 * fixtures.ts). The returned function (global teardown) removes the folder.
 *
 * The leftover guard (e2e/AGENTS.md rule 9): every server the workers launch is recorded in a ledger
 * (`HALUGRAPH_E2E_LEDGER`: pid, temp world, the test's title); at the end of the run anything still alive
 * that belongs to one of those worlds — by command line, on Linux by environment (terminal children), on
 * Windows the pseudo console of a gone server (a leaked terminal child holds it) — fails the run, named,
 * after a 10 s grace, and is ended (project.ts `assertNoLeftovers`).
 *
 * To iterate quickly, pre-build once (`npx vite build --outDir /tmp/hlg-ui`) and run with
 * `HALUGRAPH_E2E_UI_DIR=/tmp/hlg-ui npx playwright test` — an existing build is then reused and kept.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeTreeSync } from '../src/server/testSpawn';
import { assertNoLeftovers } from './project';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export default async function globalSetup(): Promise<() => Promise<void>> {
  const ledgerDir = mkdtempSync(join(tmpdir(), 'hlg-e2e-ledger-'));
  const ledger = join(ledgerDir, 'servers.jsonl');
  process.env.HALUGRAPH_E2E_LEDGER = ledger;
  const checkLeftovers = async () => {
    try {
      await assertNoLeftovers(ledger);
    } finally {
      removeTreeSync(ledgerDir);
    }
  };
  const given = process.env.HALUGRAPH_E2E_UI_DIR;
  if (given && existsSync(join(given, 'index.html'))) return checkLeftovers;
  const dir = mkdtempSync(join(tmpdir(), 'hlg-e2e-ui-'));
  execFileSync(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', dir, '--emptyOutDir', '--logLevel', 'warn'], {
    cwd: REPO,
    stdio: 'inherit',
  });
  if (!existsSync(join(dir, 'index.html'))) throw new Error(`e2e global setup: the UI build in ${dir} has no index.html`);
  process.env.HALUGRAPH_E2E_UI_DIR = dir;
  return async () => {
    removeTreeSync(dir); // Windows: handles close late (bounded retries)
    await checkLeftovers();
  };
}
