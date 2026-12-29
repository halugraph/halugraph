/**
 * Test-only program: `testLockHolder.ts <dir> <rounds> <processes>` (files.test.ts). In each round all processes meet, find the same
 * stale lock `lock-<round>` and take it; `in <pid>` and `out <pid>` go to `log` while it is held.
 */
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock } from './files';

const [dir, rounds, processes] = process.argv.slice(2);
const log = path.join(dir, 'log');
for (let r = 0; r < Number(rounds); r++) {
  const lock = path.join(dir, `lock-${r}`);
  const meet = path.join(dir, `meet-${r}`);
  fs.mkdirSync(meet, { recursive: true });
  // complete at once, and only the first makes it: a pid that never runs
  const stale = path.join(meet, `.stale-${process.pid}`);
  fs.writeFileSync(stale, '4242424');
  try {
    fs.linkSync(stale, path.join(meet, '.first'));
    fs.linkSync(stale, lock);
  } catch {
    // another process was first
  }
  fs.writeFileSync(path.join(meet, String(process.pid)), '');
  while (fs.readdirSync(meet).filter((n) => /^\d+$/.test(n)).length < Number(processes) || !fs.existsSync(path.join(meet, '.first'))) await new Promise((f) => setImmediate(f));
  await withFileLock(
    lock,
    async () => {
      fs.appendFileSync(log, `in ${process.pid}\n`);
      await new Promise((f) => setTimeout(f, 2));
      fs.appendFileSync(log, `out ${process.pid}\n`);
    },
    { timeoutMs: 60_000 },
  );
}
