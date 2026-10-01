import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pidAlive } from '../../server/terminal/killTree';
import { removeTree } from '../../server/testSpawn';
import { killTree, readJsonLine, waitForExit } from './children';

const POSIX = process.platform !== 'win32';
let dir: string;
const spawned: ChildProcess[] = [];
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws children-'));
});
afterEach(async () => {
  for (const c of spawned.splice(0)) if (c.pid && c.exitCode === null) await killTree(c.pid);
  await removeTree(dir);
});

async function script(name: string, code: string): Promise<string> {
  const file = path.join(dir, name);
  await fsp.writeFile(file, code);
  return file;
}

function run(file: string, ...args: string[]): ChildProcess {
  const c = spawn(process.execPath, [file, ...args], { stdio: ['pipe', 'pipe', 'pipe'], detached: POSIX });
  spawned.push(c);
  return c;
}

describe('readJsonLine', () => {
  it('skips non-JSON lines and returns the first JSON object with the bytes after it', async () => {
    const s = new PassThrough();
    const p = readJsonLine(s, { timeoutMs: 1000 });
    s.write('warning: something\n[1,2]\n"str"\n{"rea');
    s.write('dy":{"port":5}}\nREST');
    s.write(Buffer.from([0, 1, 2]));
    const r = await p;
    expect(r.value).toEqual({ ready: { port: 5 } });
    expect(r.rest.toString('latin1').startsWith('REST')).toBe(true);
  });
  it('handles \\r\\n and a line split across many chunks', async () => {
    const s = new PassThrough();
    const p = readJsonLine(s, { timeoutMs: 1000 });
    for (const ch of '{"a":"ä"}\r\n') s.write(ch);
    expect((await p).value).toEqual({ a: 'ä' });
  });
  it('rejects on end, timeout, abort and too much output', async () => {
    const ended = new PassThrough();
    const p1 = readJsonLine(ended, { timeoutMs: 1000 });
    ended.end('no json here\n');
    await expect(p1).rejects.toThrow(/ended/);

    await expect(readJsonLine(new PassThrough(), { timeoutMs: 30 })).rejects.toThrow(/timed out/);

    const ac = new AbortController();
    const p3 = readJsonLine(new PassThrough(), { timeoutMs: 5000, signal: ac.signal });
    ac.abort();
    await expect(p3).rejects.toThrow(/aborted/);

    const big = new PassThrough();
    const p4 = readJsonLine(big, { timeoutMs: 5000, maxBytes: 1000 });
    big.write('x'.repeat(2000));
    await expect(p4).rejects.toThrow(/too much output/);
  });
  it('reads a real child, which keeps running', async () => {
    const c = run(await script('ready.mjs', 'console.log("hello");console.log(JSON.stringify({ready:{port:1}}));setInterval(()=>{},1000);'));
    expect((await readJsonLine(c.stdout!, { timeoutMs: 10_000 })).value).toEqual({ ready: { port: 1 } });
    expect(c.exitCode).toBeNull();
  });
});

describe.skipIf(!POSIX)('killTree (POSIX; cloud mode is Linux-only, spec §13)', () => {
  it('kills a child and its grandchildren, also those in another session', async () => {
    const grand = await script('grand.mjs', 'setInterval(()=>{},1000);');
    const parent = await script(
      'parent.mjs',
      `import {spawn} from 'node:child_process';
       const a = spawn(process.execPath, [${JSON.stringify(grand)}], {stdio:'ignore'});
       const b = spawn(process.execPath, [${JSON.stringify(grand)}], {stdio:'ignore', detached:true});
       console.log(JSON.stringify({pids:[a.pid,b.pid]}));
       setInterval(()=>{},1000);`,
    );
    const c = run(parent);
    const { pids } = (await readJsonLine(c.stdout!, { timeoutMs: 10_000 })).value as { pids: number[] };
    expect(pids.every(pidAlive)).toBe(true);
    await killTree(c.pid!);
    expect(await waitForExit(c, 5000)).toBe(true);
    for (let i = 0; i < 50 && pids.some(pidAlive); i++) await new Promise((r) => setTimeout(r, 50));
    expect(pids.filter(pidAlive)).toEqual([]);
  });
  it('waitForExit is true at once for an exited child and false on timeout', async () => {
    const c = run(await script('quick.mjs', 'process.exit(0)'));
    expect(await waitForExit(c, 5000)).toBe(true);
    expect(await waitForExit(c, 10)).toBe(true);
    const slow = run(await script('slow.mjs', 'setInterval(()=>{},1000)'));
    expect(await waitForExit(slow, 50)).toBe(false);
  });
});
