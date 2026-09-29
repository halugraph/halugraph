/**
 * Test-only helper (never imported by the server or the CLI, so never bundled): spawn a Node process
 * that never outlives the process that spawned it — the test runner — even when that runner is
 * SIGKILLed (a tool or CI timeout) and no `afterAll` runs.
 *
 * Same protection as the e2e harness (`launchServer` in e2e/project.ts, e2e/AGENTS.md rule 9): the child
 * gets a stdin pipe nobody writes to plus the `e2e/parent-watch.mjs` preload. The OS closes that pipe
 * when the runner dies, however it dies; the child then stops gracefully with SIGTERM (like a test's own
 * teardown), forced after 10 s; a child still starting (no SIGTERM handler yet) exits at once.
 *
 * Used by every test that starts a real server: src/server/cli.test.ts, src/server/scripts.test.ts,
 * client/tests/client-server.test.ts.
 * Keep stdin a pipe (a child that reads stdin cannot use this) and never spawn a server around it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** `node --import <this>` stops the process once its stdin pipe ends. */
export const PARENT_WATCH_URL = pathToFileURL(path.join(REPO, 'e2e', 'parent-watch.mjs')).href;

export interface WatchedSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** A folder the child removes when it stops because the runner died (a temp project). */
  removeOnOrphan?: string;
  /** Own process group (a test signals the whole group like a terminal's Ctrl+C). */
  detached?: boolean;
}

/** `node --import parent-watch <args…>` with stdio pipes (stdin: the parent-death signal, never written). */
export function spawnNodeWatched(args: readonly string[], opts: WatchedSpawnOptions = {}): ChildProcess {
  const env = { ...(opts.env ?? process.env) };
  if (opts.removeOnOrphan) env.VIBEGRAPH_E2E_ORPHAN_RM = opts.removeOnOrphan;
  else delete env.VIBEGRAPH_E2E_ORPHAN_RM;
  const child = spawn(process.execPath, ['--import', PARENT_WATCH_URL, ...args], { cwd: opts.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: opts.detached ?? false });
  child.stdin!.on('error', () => {}); // never written; only its end matters (to the child)
  return child;
}
