/**
 * Node preload (`node --import <this file> …`) for every server the e2e harness launches
 * (`launchServer` in project.ts). It makes sure a server never outlives the process that started it.
 *
 * The harness gives the server a stdin pipe it never writes to. That pipe ends only when the harness
 * process is gone, and the OS closes it even when that process was SIGKILLed (a tool or CI timeout kills
 * a Playwright worker, so no fixture teardown runs). The server then stops gracefully, with the same
 * SIGTERM that `dispose()` sends, and is forced to exit after 10 s. A server that is still starting
 * (no SIGTERM handler yet) exits at once. If `VIBEGRAPH_E2E_ORPHAN_RM` names a folder (startProject's
 * temp world), that folder is removed on the way out.
 *
 * Plain JavaScript without imports of the repo: it runs before tsx in the server process.
 */
import { rmSync } from 'node:fs';

const orphanRm = process.env.VIBEGRAPH_E2E_ORPHAN_RM;
delete process.env.VIBEGRAPH_E2E_ORPHAN_RM; // not for git or anything else the server spawns
let orphaned = false;

function onParentGone() {
  if (orphaned) return;
  orphaned = true;
  // nobody reads our output any more: a write must not crash the graceful stop with EPIPE
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  // still starting (the CLI installs its SIGTERM handler once listening): a SIGTERM would kill us without
  // 'exit' handlers, so exit directly; otherwise the graceful stop, like dispose()
  if (process.listenerCount('SIGTERM') === 0) process.exit(1);
  process.kill(process.pid, 'SIGTERM');
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('exit', () => {
  if (orphaned && orphanRm) rmSync(orphanRm, { recursive: true, force: true });
});

const stdin = process.stdin;
stdin.on('end', onParentGone);
stdin.on('close', onParentGone);
stdin.on('error', onParentGone);
stdin.resume();
// never keeps the server alive by itself (a stopped server must still exit right away)
if (typeof stdin.unref === 'function') stdin.unref();
