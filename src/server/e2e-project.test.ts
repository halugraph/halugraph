/**
 * The Playwright harness helpers in e2e/project.ts (used by e2e/fixtures.ts), tested with vitest: they
 * start real servers and must never leak a process or a temp folder, even when a start fails.
 *
 * This file lives here because vitest does not collect from e2e/ (Playwright's testDir, whose default
 * testMatch would pick up a *.test.ts there).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { launchServer, startProject } from '../../e2e/project';

const hasPython = spawnSync('python3', ['--version']).status === 0;
const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('launchServer', () => {
  it('rejects with the output when the process exits before listening', async () => {
    const err = await launchServer({ args: ['-e', 'console.log("boom ✨"); process.exit(4)'] }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/exited early \(4\)/);
    expect((err as Error).message).toContain('boom ✨');
  });

  it('kills a process that never starts listening and rejects after the timeout', async () => {
    let pid = 0;
    const err = await launchServer({
      args: ['-e', 'setInterval(() => {}, 1000)'],
      startTimeoutMs: 300,
      onSpawn: (child) => (pid = child.pid!),
    }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/did not start within 300 ms/);
    expect(pid).toBeGreaterThan(0);
    await waitFor(() => !pidAlive(pid));
  });

  it('resolves with the URL (always with a trailing slash)', async () => {
    const launched = await launchServer({ args: ['-e', 'console.log("vibegraph: listening on http://127.0.0.1:1234"); setInterval(() => {}, 1000)'] });
    try {
      expect(launched.url).toBe('http://127.0.0.1:1234/');
    } finally {
      launched.child.kill('SIGKILL');
    }
  });
});

describe('startProject', () => {
  it('a failed start leaves no temp project behind', async () => {
    const tmpRoot = await tmp('vg-e2e-harness-');
    const err = await startProject({ uiDir: tmpRoot, tmpRoot, extraArgs: ['--port', 'not-a-port'] }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/exited early/);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  }, 30_000);

  it.skipIf(!hasPython)('starts a real server for a fresh project; client + api work; dispose stops it and removes everything', async () => {
    const tmpRoot = await tmp('vg-e2e-harness-');
    const ui = path.join(tmpRoot, 'ui');
    await fsp.mkdir(ui);
    await fsp.writeFile(path.join(ui, 'index.html'), '<!doctype html><title>vibegraph test ui</title>');
    const vg = await startProject({ uiDir: ui, tmpRoot, name: 'Harness ✨' });
    let disposed = false;
    try {
      expect(vg.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(vg.root).toContain('e2e project ✨');
      expect((await vg.api.get('/api/project')).vg.name).toBe('Harness ✨');
      expect(await (await fetch(vg.url)).text()).toContain('vibegraph test ui');
      const ping = await vg.client(['ping']);
      expect(ping.code, ping.stderr).toBe(0);
      expect(ping.json).toMatchObject({ ok: true, root: vg.root });
      await expect(vg.api.get('/api/graph?name=nope')).rejects.toThrow(/HTTP 404/);
      await vg.dispose();
      disposed = true;
      expect(await vg.stop()).toBe(0);
      expect(fs.readdirSync(tmpRoot)).toEqual(['ui']);
    } finally {
      if (!disposed) await vg.dispose();
    }
  }, 60_000);
});
