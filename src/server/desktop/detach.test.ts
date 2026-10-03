/**
 * `--detach` (spec §14.4; POSIX launchers only): Node spawns itself again without `--detach`, detached (libuv calls
 * `setsid()`: a new session), stdio on the day's log, and the parent exits 0 at once. Asserted by order: the parent
 * exits first while the child waits for a file the test writes only after that; the child's session differs from
 * the test runner's (`ps -o sid=`).
 */
import { spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeTree, spawnNodeWatched } from '../testSpawn';
import { detachCommand, withoutDetach } from './detach';

const WIN = process.platform === 'win32';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmpDirs: string[] = [];
const pids: number[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

describe('withoutDetach and detachCommand (pure)', () => {
  it('drops every --detach, keeps everything else in order', () => {
    expect(withoutDetach(['--desktop', '--detach', 'my folder', '--detach'])).toEqual(['--desktop', 'my folder']);
    expect(withoutDetach([])).toEqual([]);
  });

  it('the same Node, its flags, the same script, the arguments without --detach', () => {
    expect(detachCommand(['--desktop', '--detach', '/p ✨'], { execPath: '/usr/bin/node', execArgv: ['--max-old-space-size=99'], script: '/b/versions/R/bin/halugraph.js' })).toEqual({
      command: '/usr/bin/node',
      args: ['--max-old-space-size=99', '/b/versions/R/bin/halugraph.js', '--desktop', '/p ✨'],
    });
  });
});

function sidOf(pid: number): string {
  return spawnSync('ps', ['-o', 'sid=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function waitFor(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 3000; i++) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(WIN)('detachSelf as real processes (POSIX only: on Windows halugraph.exe already starts Node without a console and returns)', () => {
  it('the child runs in a new session, writes to the log, outlives the parent; the parent exits 0 first', async () => {
    const dir = await tmp('hlg detach ü-');
    const release = path.join(dir, 'release');
    const record = path.join(dir, 'child.json');
    const logFile = path.join(dir, 'h', 'desktop', 'logs', 'desktop-20261003.log');
    const child = path.join(dir, 'child.mjs');
    await fsp.writeFile(
      child,
      `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const sid = execFileSync('ps', ['-o', 'sid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
fs.writeFileSync(${JSON.stringify(record)} + '.tmp', JSON.stringify({ pid: process.pid, sid, argv: process.argv.slice(2), stdinIsTTY: Boolean(process.stdin.isTTY) }));
fs.renameSync(${JSON.stringify(record)} + '.tmp', ${JSON.stringify(record)});
console.log('hello from the detached child');
const started = Date.now();
const wait = () => { if (fs.existsSync(${JSON.stringify(release)}) || Date.now() - started > 120000) process.exit(0); setTimeout(wait, 20); };
wait();
`,
    );
    const parent = path.join(dir, 'parent.ts');
    await fsp.writeFile(
      parent,
      `import { detachSelf } from ${JSON.stringify(pathToFileURL(path.join(REPO, 'src', 'server', 'desktop', 'detach.ts')).href)};
const pid = detachSelf({ argv: ['--desktop', '--detach', 'my folder ✨'], logFile: ${JSON.stringify(logFile)}, execArgv: [], script: ${JSON.stringify(child)} });
process.stdout.write(String(pid));
process.exit(0);
`,
    );
    const tsx = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const p: ChildProcess = spawnNodeWatched(['--import', tsx, parent], { cwd: dir });
    let out = '';
    p.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
    const code = await new Promise<number | null>((r) => p.on('close', (c) => r(c)));
    expect(code).toBe(0);
    const childPid = Number(out.trim());
    pids.push(childPid);
    // the parent is gone; the child has not been released yet, so it must still run
    await waitFor(() => fs.existsSync(record), 'the child record');
    expect(alive(childPid)).toBe(true);
    const rec = JSON.parse(fs.readFileSync(record, 'utf8'));
    expect(rec.pid).toBe(childPid);
    expect(rec.argv).toEqual(['--desktop', 'my folder ✨']);
    expect(rec.sid).toBe(String(childPid)); // a session leader: setsid()
    expect(rec.sid).not.toBe(sidOf(process.pid));
    await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('hello from the detached child'), 'the log line');
    await fsp.writeFile(release, '');
    await waitFor(() => !alive(childPid), 'the child to exit');
  }, 60_000);

  it('appends to an existing log (never truncates it)', async () => {
    const dir = await tmp('hlg-detach-append-');
    const logFile = path.join(dir, 'desktop.log');
    await fsp.writeFile(logFile, 'earlier start\n');
    const child = path.join(dir, 'child.mjs');
    await fsp.writeFile(child, `console.log('second start');\n`);
    const { detachSelf } = await import('./detach');
    const pid = detachSelf({ argv: [], logFile, execArgv: [], script: child });
    pids.push(pid);
    await waitFor(() => fs.readFileSync(logFile, 'utf8').includes('second start'), 'the second line');
    expect(fs.readFileSync(logFile, 'utf8')).toBe('earlier start\nsecond start\n');
  });
});
