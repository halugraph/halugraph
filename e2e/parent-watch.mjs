/**
 * Node preload (`node --import <this file> …`) for every server the e2e harness launches
 * (`launchServer` in project.ts) and every process a test spawns (`spawnNodeWatched`,
 * src/server/testSpawn.ts). It makes sure a server never outlives the process that started it.
 *
 * The harness gives the server a stdin pipe it never writes to. That pipe ends only when the harness
 * process is gone, and the OS closes it even when that process was SIGKILLed (a tool or CI timeout kills
 * a Playwright worker, so no fixture teardown runs) — on Windows too (TerminateProcess closes its
 * handles). The server then stops gracefully: its own stop handler runs, exactly as for the signal a
 * teardown would send (SIGTERM on POSIX; the CLI's SIGINT / SIGBREAK handler on Windows, where no
 * process can signal another one gracefully — so the handler is called in-process, not through
 * `process.kill`, which would terminate the process there). Forced after 10 s. A server that is still
 * starting (no stop handler yet) exits at once. If `HALUGRAPH_E2E_ORPHAN_RM` names a folder
 * (startProject's temp world), that folder is removed on the way out (with retries: Windows keeps
 * handles of just-closed files for a moment).
 *
 * Plain JavaScript without imports of the repo: it runs before tsx in the server process.
 */
import { rmSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

const orphanRm = process.env.HALUGRAPH_E2E_ORPHAN_RM;
delete process.env.HALUGRAPH_E2E_ORPHAN_RM; // not for git or anything else the server spawns
let orphaned = false;

/** Stop handlers in order of preference (SIGTERM: POSIX servers; SIGINT / SIGBREAK: Windows servers). */
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGBREAK', 'SIGHUP'];

function onParentGone() {
  if (orphaned) return;
  orphaned = true;
  // nobody reads our output any more: a write must not crash the graceful stop with EPIPE
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  // still starting (the CLI installs its handlers once listening): exit directly; otherwise run the
  // graceful stop in-process, like the signal a teardown sends
  const signal = STOP_SIGNALS.find((s) => process.listenerCount(s) > 0);
  if (!signal) process.exit(1);
  setTimeout(() => process.exit(1), 10_000).unref();
  process.emit(signal, signal);
}

process.on('exit', () => {
  if (!orphaned || !orphanRm) return;
  try {
    // retried as a whole for at most 10 s (testSpawn.ts removeTree: fs.rm's own maxRetries are per entry)
    const deadline = Date.now() + 10_000;
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(orphanRm, { recursive: true, force: true });
        break;
      } catch (err) {
        const wait = Math.min(25 * 2 ** attempt, 500);
        if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE', 'ENFILE'].includes(err?.code) || Date.now() + wait > deadline) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      }
    }
  } catch {
    // best effort: the runner is gone, nobody could report it
  }
});

// Only the main thread watches: worker threads inherit this preload through execArgv (on Windows
// @lydell/node-pty reads ConPTY output in a Worker), and a Worker's process.stdin ends at once — that is
// not the runner's death, and exiting there would silence every terminal.
if (isMainThread) {
  const stdin = process.stdin;
  stdin.on('end', onParentGone);
  stdin.on('close', onParentGone);
  stdin.on('error', onParentGone);
  stdin.resume();
  // never keeps the server alive by itself (a stopped server must still exit right away)
  if (typeof stdin.unref === 'function') stdin.unref();
}
