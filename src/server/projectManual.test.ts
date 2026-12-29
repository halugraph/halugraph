/**
 * projectManual.ts (spec §6.2 “The `message` text”): what a project's own client and AGENTS.md support — read from the
 * project (frozen per project, §2.1), cached by mtime and size.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CLIENT_FILE, CLIENT_HEAD_BYTES, GRAPH_GUIDE_FILE, MANUAL_FILE, clientVersionOf, projectAgentFacts } from './projectManual';
import { removeTree } from './testSpawn';

const WIN = process.platform === 'win32';
const dirs: string[] = [];
async function project(files: Record<string, string | Buffer> = {}): Promise<string> {
  const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg manual ü-')));
  dirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fsp.writeFile(path.join(root, rel), content);
  }
  return root;
}
afterAll(async () => {
  await Promise.all(dirs.map((d) => removeTree(d)));
});

/** A client file as the template writes it: the sh launcher first, then python, the version on its own line. */
const client = (version: string, opts: { crlf?: boolean; bom?: boolean; pad?: number } = {}): string => {
  const lines = ['#!/bin/sh', '"exec" "python3" "$0" "$@"', '# launcher …', ...(opts.pad ? ['#' + 'x'.repeat(opts.pad)] : []), 'import json', `CLIENT_VERSION = '${version}'  # comment`, 'def main(): pass'];
  return (opts.bom ? '﻿' : '') + lines.join(opts.crlf ? '\r\n' : '\n');
};

describe('clientVersionOf', () => {
  it('reads CLIENT_VERSION = x.y.z (either quote, a BOM, CRLF); anything else → null', () => {
    expect(clientVersionOf(client('0.2.0'))).toEqual([0, 2, 0]);
    expect(clientVersionOf(client('0.10.0', { crlf: true, bom: true }))).toEqual([0, 10, 0]);
    expect(clientVersionOf('CLIENT_VERSION = "1.0.3"\n')).toEqual([1, 0, 3]);
    for (const bad of ['', 'CLIENT_VERSION = 0.2.0', "CLIENT_VERSION = '0.2'", "  CLIENT_VERSION = '0.2.0'", "MY_CLIENT_VERSION = '0.2.0'", "# CLIENT_VERSION = '0.2.0'", "CLIENT_VERSION = 'v0.2.0'"]) {
      expect(clientVersionOf(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('projectAgentFacts', () => {
  /** A project with neither file. */
  const NONE = { clientCanRequest: false, clientHasTasks: false, clientCanEdit: false, hasGraphGuide: false };

  it('the template project: its client can request, its AGENTS.md names compile request', async () => {
    const tpl = path.resolve(__dirname, '..', '..', 'templates', 'project');
    expect(projectAgentFacts(tpl)).toEqual({ clientCanRequest: true, clientHasTasks: true, clientCanEdit: true, manualKnowsRequests: true, manualKnowsGraphs: true, hasGraphGuide: true });
  });

  it('client version: 0.2.0 / 0.10.0 / 1.0.0 → true; 0.1.0 / 0.1.9 → false', async () => {
    for (const [v, can] of [['0.2.0', true], ['0.10.0', true], ['1.0.0', true], ['0.2.1', true], ['0.1.0', false], ['0.1.9', false], ['0.0.99', false]] as const) {
      const root = await project({ [CLIENT_FILE]: client(v) });
      expect(projectAgentFacts(root).clientCanRequest, v).toBe(can);
    }
  });

  it('(background tasks) 0.2.0 has requests but no tasks, 0.3.0 has both; the two facts never share a cached answer', async () => {
    for (const [v, request, tasks] of [['0.1.9', false, false], ['0.2.0', true, false], ['0.2.9', true, false], ['0.3.0', true, true], ['0.10.0', true, true], ['1.0.0', true, true]] as const) {
      const root = await project({ [CLIENT_FILE]: client(v) });
      // twice each, in either order: the second reading comes from the cache
      expect(projectAgentFacts(root).clientHasTasks, v).toBe(tasks);
      expect(projectAgentFacts(root).clientCanRequest, v).toBe(request);
      expect(projectAgentFacts(root).clientHasTasks, v).toBe(tasks);
    }
  });

  it('(graphs by default) 0.3.0 has no `edit`, 0.4.0 has; the guide counts when AGENTS.md names it and the file is there', async () => {
    for (const [v, edit] of [['0.3.9', false], ['0.4.0', true], ['1.0.0', true]] as const) expect(projectAgentFacts(await project({ [CLIENT_FILE]: client(v) })).clientCanEdit, v).toBe(edit);
    const names = 'read `process/graphs.md` first';
    expect(projectAgentFacts(await project({ [MANUAL_FILE]: names, [GRAPH_GUIDE_FILE]: '# Working in graphs' }))).toMatchObject({ manualKnowsGraphs: true, hasGraphGuide: true });
    expect(projectAgentFacts(await project({ [MANUAL_FILE]: names }))).toMatchObject({ manualKnowsGraphs: true, hasGraphGuide: false });
    // halugraph init put the guide next to an older manual: that manual still says to change graphs only when asked
    expect(projectAgentFacts(await project({ [MANUAL_FILE]: 'old', [GRAPH_GUIDE_FILE]: '# Working in graphs' }))).toMatchObject({ manualKnowsGraphs: false, hasGraphGuide: false });
    const alone = projectAgentFacts(await project({ [GRAPH_GUIDE_FILE]: '# Working in graphs' }));
    expect(alone).toStrictEqual(NONE);
  });

  it('CRLF and a BOM are handled; the version is read from the first 16 KiB only', async () => {
    expect(projectAgentFacts(await project({ [CLIENT_FILE]: client('0.2.0', { crlf: true, bom: true }) })).clientCanRequest).toBe(true);
    expect(projectAgentFacts(await project({ [CLIENT_FILE]: client('0.2.0', { pad: CLIENT_HEAD_BYTES }) })).clientCanRequest).toBe(false);
  });

  it('missing, a folder, or a symlink to a file outside the project → the client cannot request; no AGENTS.md to speak of (the fact is absent: no claim about an old one)', async () => {
    expect(projectAgentFacts(await project())).toStrictEqual(NONE);
    const folder = await project();
    await fsp.mkdir(path.join(folder, CLIENT_FILE), { recursive: true });
    await fsp.mkdir(path.join(folder, MANUAL_FILE));
    expect(projectAgentFacts(folder)).toStrictEqual(NONE);
    const outside = await project({ 'client': client('0.2.0'), 'AGENTS.md': 'run compile request' });
    const linked = await project();
    await fsp.mkdir(path.join(linked, 'tools', 'cmd'), { recursive: true });
    try {
      await fsp.symlink(path.join(outside, 'client'), path.join(linked, CLIENT_FILE), 'file');
      await fsp.symlink(path.join(outside, 'AGENTS.md'), path.join(linked, MANUAL_FILE), 'file');
    } catch (err) {
      // Windows without the symlink privilege: the outside rule is covered by the POSIX run (this test's counterpart)
      if (WIN && (err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    expect(projectAgentFacts(linked)).toStrictEqual(NONE);
    // a link inside the project is followed
    const inside = await project({ 'real/client': client('0.2.0') });
    await fsp.mkdir(path.join(inside, 'tools', 'cmd'), { recursive: true });
    await fsp.symlink(path.join(inside, 'real', 'client'), path.join(inside, CLIENT_FILE), 'file');
    expect(projectAgentFacts(inside).clientCanRequest).toBe(true);
  });

  /**
   * Opening a FIFO for reading blocks until a writer comes — synchronously, so the whole server would hang in
   * `POST /api/agent/message`. The guard must decide on the `stat` alone: `openSync` is spied (and throws instead of
   * blocking) so a missing guard fails the test rather than hanging it; then the real call answers at once.
   */
  const neverOpened = async (root: string, expected: Partial<ReturnType<typeof projectAgentFacts>>, label: string) => {
    const opened: string[] = [];
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((p: fs.PathLike) => {
      opened.push(String(p));
      throw Object.assign(new Error('test: this open would block'), { code: 'EAGAIN' });
    });
    try {
      projectAgentFacts(root);
    } finally {
      spy.mockRestore();
    }
    expect(opened, `${label}: nothing is opened`).toEqual([]);
    expect(projectAgentFacts(root), label).toStrictEqual(expected);
  };

  it.runIf(!WIN)('a FIFO named AGENTS.md or tools/cmd/halugraph-client, or a link inside the project to one → false, never opened (POSIX: Windows has no FIFOs in a folder — the folder case below is its counterpart)', async () => {
    const both = await project();
    await fsp.mkdir(path.join(both, 'tools', 'cmd'), { recursive: true });
    execFileSync('mkfifo', [path.join(both, MANUAL_FILE), path.join(both, CLIENT_FILE)]);
    await neverOpened(both, NONE, 'FIFOs');
    // a link inside the project to a FIFO inside the project (followed, then refused by its type); the other file is fine
    const linked = await project({ [MANUAL_FILE]: 'compile request' });
    await fsp.mkdir(path.join(linked, 'tools', 'cmd'), { recursive: true });
    execFileSync('mkfifo', [path.join(linked, 'pipe')]);
    await fsp.symlink(path.join('..', '..', 'pipe'), path.join(linked, CLIENT_FILE));
    const opened: string[] = [];
    const real = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((p: fs.PathLike, ...rest: unknown[]) => {
      opened.push(String(p));
      if (String(p).endsWith('pipe')) throw Object.assign(new Error('test: this open would block'), { code: 'EAGAIN' });
      return (real as (...a: unknown[]) => number)(p, ...rest);
    });
    try {
      expect(projectAgentFacts(linked)).toEqual({ ...NONE, manualKnowsRequests: true, manualKnowsGraphs: false });
    } finally {
      spy.mockRestore();
    }
    expect(opened).toEqual([path.join(linked, MANUAL_FILE)]);
    expect(projectAgentFacts(linked)).toEqual({ ...NONE, manualKnowsRequests: true, manualKnowsGraphs: false });
  });

  it('a folder named AGENTS.md or tools/cmd/halugraph-client → false, decided by its type: never opened (every OS; the FIFO case’s counterpart on Windows)', async () => {
    const folder = await project();
    await fsp.mkdir(path.join(folder, CLIENT_FILE), { recursive: true });
    await fsp.mkdir(path.join(folder, MANUAL_FILE));
    await neverOpened(folder, NONE, 'folders');
  });

  /**
   * A file swapped for a FIFO or a folder between the `stat` and the open (spec §6.1's precedent: a FIFO blocked a
   * reader forever): the open never blocks (POSIX: O_NONBLOCK) and the open handle's own `fstat` decides. `statSync`
   * is faked to report a regular file for the swapped path (the moment before the swap).
   */
  const statSaysFile = (target: string) => {
    const real = fs.statSync;
    return vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const st = (real as (...a: unknown[]) => fs.Stats)(p, ...rest);
      return String(p) === target ? ({ ...st, size: 64, isFile: () => true, isDirectory: () => false, isFIFO: () => false } as fs.Stats) : st;
    }) as typeof fs.statSync);
  };

  it.runIf(!WIN)('a file swapped for a FIFO after its stat (POSIX: Windows has no FIFOs in a folder — the folder case below is its counterpart): opened non-blocking, refused by fstat — never blocks', async () => {
    const root = await project({ [CLIENT_FILE]: client('0.2.0') });
    const manual = path.join(root, MANUAL_FILE);
    execFileSync('mkfifo', [manual]);
    const flags: unknown[] = [];
    const realOpen = fs.openSync;
    const stat = statSaysFile(manual);
    const open = vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, f?: fs.OpenMode, ...rest: unknown[]) => {
      if (String(p) === manual) {
        flags.push(f);
        // a blocking open of a FIFO without a writer would hang the test worker: refuse it here instead
        if (typeof f !== 'number' || (f & fs.constants.O_NONBLOCK) === 0) throw Object.assign(new Error('test: this open would block'), { code: 'EAGAIN' });
      }
      return (realOpen as (...a: unknown[]) => number)(p, f, ...rest);
    }) as typeof fs.openSync);
    let facts: ReturnType<typeof projectAgentFacts>;
    try {
      facts = projectAgentFacts(root);
    } finally {
      stat.mockRestore();
      open.mockRestore();
    }
    expect(flags).toEqual([fs.constants.O_RDONLY | fs.constants.O_NONBLOCK]);
    expect(facts).toStrictEqual({ ...NONE, clientCanRequest: true }); // not read as an empty AGENTS.md
  });

  it('a file swapped for a folder after its stat (every OS; the FIFO case’s counterpart on Windows): refused by fstat — never read', async () => {
    const root = await project({ [CLIENT_FILE]: client('0.2.0') });
    const manual = path.join(root, MANUAL_FILE);
    await fsp.mkdir(manual);
    const stat = statSaysFile(manual);
    const read = vi.spyOn(fs, 'readSync');
    let facts: ReturnType<typeof projectAgentFacts>;
    try {
      facts = projectAgentFacts(root);
      expect(read).toHaveBeenCalledTimes(1); // the client only
    } finally {
      stat.mockRestore();
      read.mockRestore();
    }
    expect(facts).toStrictEqual({ ...NONE, clientCanRequest: true });
  });

  it.runIf(!WIN)('an unreadable AGENTS.md (POSIX permissions; Windows has no such mode — the missing file above is its counterpart) → absent, like a missing one', async () => {
    const root = await project({ [MANUAL_FILE]: 'compile request' });
    await fsp.chmod(path.join(root, MANUAL_FILE), 0o000);
    try {
      if (process.getuid?.() === 0) return; // root reads anything
      expect(projectAgentFacts(root)).toStrictEqual(NONE);
    } finally {
      await fsp.chmod(path.join(root, MANUAL_FILE), 0o644);
    }
  });

  it.runIf(!WIN)('an unreadable client (POSIX permissions; Windows has no such mode — the missing-file case above is its counterpart) → false', async () => {
    const root = await project({ [CLIENT_FILE]: client('0.2.0') });
    await fsp.chmod(path.join(root, CLIENT_FILE), 0o000);
    try {
      if (process.getuid?.() === 0) return; // root reads anything
      expect(projectAgentFacts(root).clientCanRequest).toBe(false);
    } finally {
      await fsp.chmod(path.join(root, CLIENT_FILE), 0o644);
    }
  });

  it('AGENTS.md naming `compile request` (anywhere, CRLF, unicode around it) or not', async () => {
    expect(projectAgentFacts(await project({ [MANUAL_FILE]: '# Manual ✨\r\n- "…and compile" → `tools/cmd/halugraph-client compile request`\r\n' })).manualKnowsRequests).toBe(true);
    expect(projectAgentFacts(await project({ [MANUAL_FILE]: '- **"compile"** → you cannot start one: ask the user to press **Compile (F5)**.\n' })).manualKnowsRequests).toBe(false);
    expect(projectAgentFacts(await project({ [MANUAL_FILE]: 'compile  request / Compile Request / compile_request' })).manualKnowsRequests).toBe(false);
  });

  it('the cache follows the files: a change of size or mtime is read again; an unchanged file is not', async () => {
    const root = await project({ [CLIENT_FILE]: client('0.1.0'), [MANUAL_FILE]: 'old manual' });
    expect(projectAgentFacts(root)).toEqual({ ...NONE, manualKnowsRequests: false, manualKnowsGraphs: false });
    // the same size, a new mtime
    await fsp.writeFile(path.join(root, CLIENT_FILE), client('0.2.0'));
    const later = new Date(Date.now() + 5000);
    await fsp.utimes(path.join(root, CLIENT_FILE), later, later);
    // another size
    await fsp.writeFile(path.join(root, MANUAL_FILE), 'new manual: compile request');
    expect(projectAgentFacts(root)).toEqual({ ...NONE, clientCanRequest: true, manualKnowsRequests: true, manualKnowsGraphs: false });
    // unchanged stat → the cached answer (the file is not read: replaced behind the cache's back with the same size and mtime)
    const st = fs.statSync(path.join(root, CLIENT_FILE));
    const readSpy = vi.spyOn(fs, 'readSync');
    expect(projectAgentFacts(root)).toEqual({ ...NONE, clientCanRequest: true, manualKnowsRequests: true, manualKnowsGraphs: false });
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
    await fsp.writeFile(path.join(root, CLIENT_FILE), client('0.1.0'));
    await fsp.utimes(path.join(root, CLIENT_FILE), st.atime, st.mtime);
    expect(projectAgentFacts(root).clientCanRequest).toBe(true);
  });
});
