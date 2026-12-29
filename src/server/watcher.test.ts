import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FileChange } from '../shared/types';
import { ProjectStore } from './store';
import { ECHO_RECHECK_MS, classifyProjectPath, mergeChange, pollingFilesystem, watchProject, windowsPollingReason, type ProjectWatcher } from './watcher';
import { rmrf } from './fsutil';

const tmpDirs: string[] = [];
const watchers: ProjectWatcher[] = [];
async function tmp(prefix = 'hlg-watch-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(watchers.map((w) => w.close()));
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

async function put(root: string, rel: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fsp.writeFile(path.join(root, rel), content);
}

/**
 * Poll until `predicate` holds (generous timeout; no fixed sleeps). Windows: the bound is 25 s — it only
 * bounds a failure. (M4 review: measured on real Windows, write → event p90 ≤ 3 ms under CPU / fs / spawn
 * load and no wait over 0.7 s in the full parallel suite + 4 loops of the heavy files; an early build saw
 * multi-second waits right after a sync, not reproduced.) A slow wait (> 2 s) is logged and a timeout
 * names the raw `fs.watch` events of the project around it (RAW_EVENTS), so a flake shows whether the OS
 * delivered the event (then chokidar / the watcher dropped it) or not (then the OS was late).
 */
async function waitFor(predicate: () => boolean, what: string, timeoutMs = process.platform === 'win32' ? 25_000 : 8000, detail?: () => string): Promise<void> {
  const start = Date.now();
  const raw = (): string => JSON.stringify(RAW_EVENTS.filter(([t]) => t >= start - 500).slice(-20).map(([t, n]) => [t - start, n]));
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}${detail ? ` — ${detail()}` : ''} — raw fs.watch events [ms since the wait began, file]: ${raw()}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  if (Date.now() - start > 2000) console.warn(`watcher.test: slow wait for ${what}: ${Date.now() - start} ms — raw fs.watch events: ${raw()}`);
}

/** Every raw `fs.watch` event of the harness projects: [time, path] (diagnostics for waitFor). */
const RAW_EVENTS: [number, string][] = [];

interface Harness {
  root: string;
  store: ProjectStore;
  batches: FileChange[][];
  all: () => FileChange[];
  has: (c: FileChange) => boolean;
  /** Write a sentinel graph externally and wait for its event: everything before it has been delivered. */
  barrier: () => Promise<void>;
  watcher: ProjectWatcher;
}

let sentinelCounter = 0;

async function harness(debounceMs = 60, opts: { usePolling?: boolean; echoWindowMs?: number } = {}): Promise<Harness> {
  const root = await tmp('hlg watch proj ü-');
  await put(root, '.hlg', 'name: x\nmain: main\n');
  await put(root, 'graphs/main.yml', 'description: main\nnodes: []\n');
  await put(root, 'nodes/a/b.yaml', 'function: f\n');
  await put(root, 'agents/notes/x.md', 'x');
  const store = new ProjectStore(root, opts.echoWindowMs !== undefined ? { echoWindowMs: opts.echoWindowMs } : {});
  const batches: FileChange[][] = [];
  const errors: string[] = []; // (diagnostics only: named when a barrier times out)
  const watcher = watchProject(root, store, (changes) => batches.push(changes), {
    debounceMs,
    onError: (err) => void errors.push(err.message),
    ...(opts.usePolling !== undefined ? { usePolling: opts.usePolling } : {}),
  });
  watchers.push(watcher);
  await watcher.ready;
  const raw = fs.watch(root, { recursive: true }, (_event, file) => void RAW_EVENTS.push([Date.now(), String(file)]));
  raw.on('error', () => undefined); // (diagnostics only)
  const closeWatcher = watcher.close.bind(watcher);
  watcher.close = () => {
    raw.close();
    return closeWatcher();
  };
  const all = () => batches.flat();
  const has = (c: FileChange) => all().some((x) => x.kind === c.kind && x.name === c.name && x.event === c.event);
  const barrier = async () => {
    const name = `zz-sentinel-${++sentinelCounter}`;
    await put(root, `graphs/${name}.yml`, `description: ${name}\n`);
    // a timeout names what the watcher did report for it (dropped, or seen as another event?) and its errors
    const seen = () => `the watcher reported ${JSON.stringify(all().filter((c) => c.name === name))} for it; watcher errors: ${JSON.stringify(errors.slice(-5))}`;
    await waitFor(() => has({ kind: 'graph', name, event: 'add' }), `sentinel ${name}`, undefined, seen);
  };
  return { root, store, batches, all, has, barrier, watcher };
}

describe('classifyProjectPath', () => {
  const root = path.join(os.tmpdir(), 'r o');
  it.each([
    ['.hlg', { kind: 'project', name: '' }],
    ['graphs/main.yml', { kind: 'graph', name: 'main' }],
    ['graphs/a/b/c.yaml', { kind: 'graph', name: 'a/b/c' }],
    ['nodes/audio/dac.yaml', { kind: 'node', name: 'audio/dac' }],
    ['nodes/x.yml', { kind: 'node', name: 'x' }],
    ['graphs/README.md', null],
    ['graphs/.hidden.yml', null],
    ['graphs/.dir/x.yml', null],
    ['graphs/.main.yml.1.a.tmp', null],
    ['graphs/main.yml~', null],
    ['graphs/bad name.yml', null],
    ['graphs', null],
    ['agents/x.yml', null],
    ['main.yml', null],
    ['.hlg.tmp', null],
    ['../graphs/x.yml', null],
  ])('%j → %j', (rel, expected) => {
    expect(classifyProjectPath(root, path.join(root, rel))).toEqual(expected);
  });
});

describe('mergeChange', () => {
  const c = (event: FileChange['event']): FileChange => ({ kind: 'graph', name: 'g', event });
  it.each([
    ['add', 'change', 'add'],
    ['add', 'unlink', null],
    ['unlink', 'add', 'change'],
    ['unlink', 'change', 'change'],
    ['change', 'unlink', 'unlink'],
    ['change', 'change', 'change'],
    ['change', 'add', 'change'],
    ['add', 'add', 'add'],
    ['unlink', 'unlink', 'unlink'],
  ] as const)('%s then %s → %s', (a, b, out) => {
    expect(mergeChange(c(a), c(b))).toEqual(out === null ? null : c(out));
  });
});

describe('pollingFilesystem', () => {
  const MOUNTS = [
    '/dev/sdd / ext4 rw,relatime 0 0',
    'C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\ 0 0',
    '/dev/sde /mnt/c/inner ext4 rw 0 0',
    '//nas/share /mnt/my\\040share cifs rw 0 0',
    'server:/export /srv/nfs nfs4 rw 0 0',
    'none /mnt/wsl tmpfs rw 0 0',
  ].join('\n');

  it.each([
    ['/mnt/c/Users/artist/my synth', '9p'],
    ['/mnt/c', '9p'],
    ['/mnt/c/inner/proj', null], // the longest mount point wins
    ['/mnt/cc/proj', null], // prefix must end at a path boundary
    ['/mnt/my share/proj', 'cifs'], // octal escapes in /proc/mounts
    ['/srv/nfs/p', 'nfs4'],
    ['/home/artist/proj', null],
    ['/mnt/wsl/x', null],
  ])('linux: %j → %j', (root, fsType) => {
    expect(pollingFilesystem(root, MOUNTS, 'linux')).toBe(fsType);
  });

  it.each([
    ['C:\\Users\\artist\\my synth', null],
    ['c:/Users/artist/synth', null],
    ['\\\\?\\C:\\Users\\artist\\synth', null],
    ['\\\\wsl$\\Ubuntu\\home\\artist\\synth', 'wsl'],
    ['\\\\wsl.localhost\\Ubuntu-24.04\\home\\artist\\synth', 'wsl'],
    ['\\\\WSL.LOCALHOST\\Ubuntu\\x', 'wsl'],
    ['//wsl$/Ubuntu/home/a', 'wsl'],
    ['\\\\nas\\projects\\synth', 'unc'],
    ['\\\\192.168.1.5\\share', 'unc'],
    ['\\\\?\\UNC\\nas\\projects\\synth', 'unc'],
    ['\\\\?\\UNC\\wsl.localhost\\Ubuntu\\x', 'wsl'],
    ['\\\\.\\pipe\\x', null],
  ])('win32: %j → %j (network shares and WSL poll)', (root, reason) => {
    expect(windowsPollingReason(root)).toBe(reason);
    expect(pollingFilesystem(root, '', 'win32')).toBe(reason);
  });

  it('the real platform: a local temp folder never polls', async () => {
    expect(pollingFilesystem(await tmp())).toBeNull();
  });

  it('is null without a mount table (other platforms, unreadable /proc)', () => {
    expect(pollingFilesystem('/mnt/c/x', '')).toBeNull();
    expect(pollingFilesystem('/mnt/c/x', 'garbage\n\n  \n')).toBeNull();
  });
});

describe('watchProject', () => {
  it('reports external adds, changes and deletes of graphs, node types and .hlg', async () => {
    const h = await harness();
    await put(h.root, 'graphs/new/deep.yml', 'description: d\n');
    await waitFor(() => h.has({ kind: 'graph', name: 'new/deep', event: 'add' }), 'add');
    await put(h.root, 'graphs/main.yml', 'description: changed\nnodes: []\n');
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), 'change');
    await fsp.rm(path.join(h.root, 'graphs', 'new', 'deep.yml'));
    await waitFor(() => h.has({ kind: 'graph', name: 'new/deep', event: 'unlink' }), 'unlink');
    await put(h.root, 'nodes/a/b.yaml', 'function: g\n');
    await waitFor(() => h.has({ kind: 'node', name: 'a/b', event: 'change' }), 'node change');
    await put(h.root, '.hlg', 'name: y\nmain: main\n');
    await waitFor(() => h.has({ kind: 'project', name: '', event: 'change' }), '.hlg change');
  });

  it('suppresses the echo of the store’s own writes and deletes', async () => {
    const h = await harness();
    await h.store.writeGraph('own', { description: 'mine', nodes: [] });
    await h.store.writeGraph('main', { description: 'mine too', nodes: [] });
    await h.store.writeNode('own/type', { function: 'f', approach: '', deliverables: '', preconditions: '' });
    await h.store.writeHlg({ halugraph: '0.1.0', name: 'n', description: '', main: 'main' });
    await h.store.deleteNode('a/b');
    await h.barrier();
    expect(h.all().filter((c) => !c.name.startsWith('zz-sentinel'))).toEqual([]);
  });

  it('an echo re-check while an own write / delete is still in flight waits for it (no stale "change")', async () => {
    // the store records its write before the file changes: a re-check landing in between read the
    // previous own content, found it was not the LAST own write and reported a phantom change (seen
    // under load: add, change, unlink, change for a graph the agent edited and deleted)
    const h = await harness();
    await h.store.writeGraph('race', { description: 'first', nodes: [] });
    await h.store.writeGraph('race', { description: 'second', nodes: [] });
    const target = path.join(h.root, 'graphs', 'race.yml');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const realRm = fsp.rm.bind(fsp);
    const spy = vi.spyOn(fsp, 'rm').mockImplementation(async (p, o) => {
      if (String(p) === target) await held;
      return realRm(p, o);
    });
    try {
      const deleting = h.store.deleteGraph('race');
      // several echo re-checks (80 ms each) run while the delete is recorded but not done
      await new Promise((r) => setTimeout(r, ECHO_RECHECK_MS * 6));
      release();
      await deleting;
    } finally {
      release();
      spy.mockRestore();
    }
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'race')).toEqual([]);
  });

  it('an echo re-check whose read overlaps an own delete re-reads (no stale "change" after the unlink)', async () => {
    // the re-check read the file, the store deleted it meanwhile (an open file still reads on Linux), and
    // the stale content was compared with the new LAST own write ("deleted") → phantom change
    const h = await harness();
    const target = path.join(h.root, 'graphs', 'overlap.yml');
    const realRead = fsp.readFile.bind(fsp) as (...a: unknown[]) => Promise<Buffer>;
    let reads = 0;
    let deleted: Promise<string[]> | null = null;
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation((async (...args: unknown[]) => {
      const data = await realRead(...args);
      // read 1: the echo of the write; read 2: its re-check → the whole delete happens during that read
      if (String(args[0]) === target && ++reads === 2) {
        deleted = h.store.deleteGraph('overlap');
        await deleted;
      }
      return data;
    }) as typeof fsp.readFile);
    try {
      await h.store.writeGraph('overlap', { description: 'by the server', nodes: [] });
      await waitFor(() => deleted !== null, 're-check read');
      await deleted;
      await h.barrier();
    } finally {
      spy.mockRestore();
    }
    expect(h.all().filter((c) => c.name === 'overlap')).toEqual([]);
  });

  it('suppresses the echoes of quick successive own writes, delete + re-create included (no stale reads reported)', async () => {
    // the watcher reads a file some time after its event; by then the store may have written it again
    // (or deleted it) — every own write within the window is an echo, not just the latest one
    for (let round = 0; round < 5; round++) {
      const h = await harness();
      const writes = [
        () => h.store.writeGraph('agent/made', { description: `first ${round}`, nodes: [] }),
        () => h.store.writeGraph('agent/made', `description: second ${round}\nnodes: []\n`),
        () => h.store.deleteGraph('agent/made'),
        () => h.store.writeGraph('agent/made', { description: `again ${round}`, nodes: [] }),
        () => h.store.writeGraph('main', { description: `main ${round}`, nodes: [] }),
        () => h.store.deleteGraph('main'),
      ];
      for (const [i, w] of writes.entries()) {
        await w();
        await new Promise((r) => setTimeout(r, i * 7)); // vary the gaps against chokidar's timing
      }
      await h.barrier();
      expect(h.all().filter((c) => !c.name.startsWith('zz-sentinel')), `round ${round}`).toEqual([]);
    }
  });

  it('the delete event of an own delete arriving while the server re-creates the file (written, not yet renamed into place) is an echo', async () => {
    const h = await harness();
    await h.store.writeGraph('agent/keep', { description: 'keeps graphs/agent/ from being pruned', nodes: [] });
    await h.store.writeGraph('agent/made', { description: 'first', nodes: [] });
    await h.barrier();
    const target = path.join(h.root, 'graphs', 'agent', 'made.yml');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      if (String(args[1]) === target) await held; // the re-creation lands only after the unlink event
      return realRename(...args);
    });
    try {
      await h.store.deleteGraph('agent/made');
      const recreating = h.store.writeGraph('agent/made', { description: 'again', nodes: [] });
      // a sentinel next to it: once its event arrived, the unlink event has been handled
      await put(h.root, 'graphs/agent/zz-sentinel-held.yml', 'description: s\n');
      await waitFor(() => h.has({ kind: 'graph', name: 'agent/zz-sentinel-held', event: 'add' }), 'the sentinel next to the held file');
      // chokidar holds an unlink back ~100 ms (an add within that time turns it into a change): let it out
      await new Promise((r) => setTimeout(r, 300));
      release();
      await recreating;
    } finally {
      release();
      spy.mockRestore();
    }
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'agent/made')).toEqual([]);
  });

  it('reports an external revert to content the server wrote earlier in the window (only the latest own write is the file’s state)', async () => {
    // e.g. the UI saves twice, then `git checkout` / an editor's undo restores the first version: the
    // file no longer holds what the server left there, so the UI must hear about it
    const h = await harness();
    const file = path.join(h.root, 'graphs', 'main.yml');
    await h.store.writeGraph('main', { description: 'first', nodes: [] });
    const first = await fsp.readFile(file, 'utf8');
    await h.store.writeGraph('main', { description: 'second', nodes: [] });
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'main')).toEqual([]);
    await put(h.root, 'graphs/main.yml', first);
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), 'the revert');
  });

  it('reports an external delete right after the server deleted and re-created the file', async () => {
    const h = await harness();
    await h.store.deleteGraph('main');
    await h.store.writeGraph('main', { description: 'back again', nodes: [] });
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'main')).toEqual([]);
    // step out of chokidar's own ~100 ms "atomic rewrite" window (an unlink right after a re-add is
    // swallowed by chokidar itself); still well inside our 2 s echo window
    await new Promise((r) => setTimeout(r, 300));
    await fsp.rm(path.join(h.root, 'graphs', 'main.yml'));
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'unlink' }), 'the external delete');
  });

  // An outside change the watcher reported is the file's state now, whatever the server wrote before it:
  // the server's own write only counts as an echo again once the server wrote the file AFTER that report.
  // (e.g. the UI saves A, the agent writes B — reported — then `git checkout` / the agent's undo puts A
  // back: without this the revert to A was taken for the echo of the UI's save, and the UI kept showing
  // B while the disk held A.) A long echo window keeps the whole sequence inside it on a busy machine.
  describe.each([
    ['native events', false],
    ['polling', true],
  ])('after a reported outside change (%s)', (_mode, usePolling) => {
    const changesOf = (h: Harness, name: string) => h.all().filter((c) => c.name === name);

    it('reports an outside revert to the server\'s last write (own A, outside B, outside A)', async () => {
      const h = await harness(30, { usePolling, echoWindowMs: 20_000 });
      const file = path.join(h.root, 'graphs', 'main.yml');
      await h.store.writeGraph('main', { description: 'saved by the UI', nodes: [] });
      const a = await fsp.readFile(file, 'utf8');
      await h.barrier();
      expect(changesOf(h, 'main')).toEqual([]);
      await put(h.root, 'graphs/main.yml', 'description: written by the agent\nnodes: []\n');
      await waitFor(() => changesOf(h, 'main').length === 1, 'the outside change B');
      await new Promise((r) => setTimeout(r, 250)); // out of chokidar's change throttle / one poll later
      await put(h.root, 'graphs/main.yml', a);
      await waitFor(() => changesOf(h, 'main').length === 2, 'the outside revert to A', undefined, () => JSON.stringify(changesOf(h, 'main')));
      expect(changesOf(h, 'main').map((c) => c.event)).toEqual(['change', 'change']);
    });

    it('reports an outside delete after an own delete and an outside re-create', async () => {
      const h = await harness(30, { usePolling, echoWindowMs: 20_000 });
      await h.store.deleteGraph('main');
      await h.barrier();
      expect(changesOf(h, 'main')).toEqual([]);
      await put(h.root, 'graphs/main.yml', 'description: back from the agent\nnodes: []\n');
      // (an `add`, or a `change` when chokidar saw it within ~100 ms of the delete: its "atomic rewrite")
      await waitFor(() => changesOf(h, 'main').length === 1, 'the outside re-create');
      // out of chokidar's ~100 ms "atomic rewrite" window (an unlink right after an add is swallowed there)
      await new Promise((r) => setTimeout(r, 300));
      await fsp.rm(path.join(h.root, 'graphs', 'main.yml'));
      await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'unlink' }), 'the outside delete', undefined, () => JSON.stringify(changesOf(h, 'main')));
    });

    it('the server\'s next own write after a reported outside change is an echo again', async () => {
      const h = await harness(30, { usePolling, echoWindowMs: 20_000 });
      await put(h.root, 'graphs/main.yml', 'description: written by the agent\nnodes: []\n');
      await waitFor(() => changesOf(h, 'main').length === 1, 'the outside change');
      await new Promise((r) => setTimeout(r, 250));
      await h.store.writeGraph('main', { description: 'saved by the UI again', nodes: [] });
      await h.store.deleteNode('a/b');
      await h.barrier();
      await new Promise((r) => setTimeout(r, 2 * ECHO_RECHECK_MS));
      await h.barrier();
      expect(changesOf(h, 'main')).toHaveLength(1);
      expect(changesOf(h, 'a/b')).toEqual([]);
    });
  });

  it('still reports an external edit right after an own write', async () => {
    const h = await harness();
    await h.store.writeGraph('main', { description: 'server', nodes: [] });
    await put(h.root, 'graphs/main.yml', 'description: external\nnodes: []\n');
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), 'external change');
  });

  it("reports an external edit that lands inside chokidar's 50 ms change throttle after an own write", async () => {
    // chokidar drops further 'change' events of a path for 50 ms after one; when that one was our own
    // (suppressed) write, the external edit right after it must still be reported
    for (const delay of [15, 30]) {
      const h = await harness();
      await h.store.writeGraph('main', { description: `server ${delay}`, nodes: [] });
      await new Promise((r) => setTimeout(r, delay));
      await put(h.root, 'graphs/main.yml', `description: external ${delay}\nnodes: []\n`);
      await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), `external change after ${delay} ms`);
    }
  });

  it('a suppressed own write is not reported later by the re-check', async () => {
    const h = await harness();
    await h.store.writeGraph('main', { description: 'only the server', nodes: [] });
    await new Promise((r) => setTimeout(r, 150));
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'main')).toEqual([]);
  });

  // Windows: a read-only file is replaced with its attribute cleared first (atomicWrite) — that attribute
  // change is a file event of its own, arriving while the old content is still there and the write is in
  // flight. It must be judged once the write landed, not reported as an external change. (On POSIX the
  // mode is kept on the temp file: no extra event — the same assertions hold.)
  it('an own write to a read-only file is not reported (the attribute change during the write is an echo)', async () => {
    const h = await harness();
    const file = path.join(h.root, 'graphs', 'main.yml');
    await fsp.chmod(file, 0o444);
    await h.barrier();
    const before = h.all().length;
    try {
      for (let i = 0; i < 3; i++) await h.store.writeGraph('main', { description: `server ${i}`, nodes: [] });
      await new Promise((r) => setTimeout(r, 150));
      await h.barrier();
      expect(h.all().slice(before).filter((c) => c.name === 'main')).toEqual([]);
      expect((await fsp.stat(file)).mode & 0o200).toBe(0);
      // an external edit afterwards is still reported
      await fsp.chmod(file, 0o666);
      await put(h.root, 'graphs/main.yml', 'description: external\nnodes: []\n');
      await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), 'the external edit');
    } finally {
      await fsp.chmod(file, 0o666).catch(() => undefined);
    }
  });

  it('ignores dotfiles, temp files, other extensions, invalid names and other folders', async () => {
    const h = await harness();
    await put(h.root, 'graphs/.hidden.yml', 'x');
    await put(h.root, 'graphs/.main.yml.123.abc.tmp', 'x');
    await put(h.root, 'graphs/main.yml~', 'x');
    await put(h.root, 'graphs/notes.md', 'x');
    await put(h.root, 'graphs/bad name.yml', 'x');
    await put(h.root, 'agents/notes/x.md', 'changed');
    await put(h.root, 'agents/some.yml', 'x');
    await put(h.root, 'README.md', 'x');
    await h.barrier();
    expect(h.all().filter((c) => !c.name.startsWith('zz-sentinel'))).toEqual([]);
  });

  it('coalesces a burst of writes to one file into one change', async () => {
    // (Windows: fs.watch delivers the events of a burst — and the virus scanner slows the writes — over a
    // longer time than inotify; the window must cover the whole burst for the assertion to mean anything)
    const h = await harness(process.platform === 'win32' ? 500 : 150);
    for (let i = 0; i < 6; i++) await fsp.writeFile(path.join(h.root, 'graphs', 'main.yml'), `description: v${i}\n`);
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), 'burst');
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'main')).toEqual([{ kind: 'graph', name: 'main', event: 'change' }]);
  });

  it('reports create-then-modify within the window as a single add', async () => {
    const h = await harness(150);
    await put(h.root, 'graphs/fresh.yml', 'description: 1\n');
    await fsp.writeFile(path.join(h.root, 'graphs', 'fresh.yml'), 'description: 2\n');
    await waitFor(() => h.has({ kind: 'graph', name: 'fresh', event: 'add' }), 'fresh add');
    await h.barrier();
    expect(h.all().filter((c) => c.name === 'fresh')).toEqual([{ kind: 'graph', name: 'fresh', event: 'add' }]);
  });

  it('reports deleting one of two duplicate files as a change, not an unlink', async () => {
    const h = await harness();
    await put(h.root, 'graphs/main.yaml', 'description: dup\n');
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'add' }) || h.has({ kind: 'graph', name: 'main', event: 'change' }), 'dup add');
    h.batches.length = 0;
    await fsp.rm(path.join(h.root, 'graphs', 'main.yaml'));
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'change' }), 'dup removal');
    expect(h.has({ kind: 'graph', name: 'main', event: 'unlink' })).toBe(false);
  });

  it('keeps working when graphs/ is removed and re-created', async () => {
    const h = await harness();
    await fsp.rm(path.join(h.root, 'graphs'), { recursive: true, force: true });
    await waitFor(() => h.has({ kind: 'graph', name: 'main', event: 'unlink' }), 'unlink on folder removal');
    await put(h.root, 'graphs/reborn.yml', 'description: r\n');
    await waitFor(() => h.has({ kind: 'graph', name: 'reborn', event: 'add' }), 'add after re-create');
  });

  it('watches a project whose folders do not exist yet', async () => {
    const root = await tmp();
    const store = new ProjectStore(root);
    const batches: FileChange[][] = [];
    const w = watchProject(root, store, (c) => batches.push(c), { debounceMs: 30 });
    watchers.push(w);
    await w.ready;
    await put(root, 'nodes/late.yaml', 'function: f\n');
    await waitFor(() => batches.flat().some((c) => c.kind === 'node' && c.name === 'late'), 'late add');
  });

  it('stops delivering after close (idempotent)', async () => {
    const h = await harness(30);
    await h.watcher.close();
    await h.watcher.close();
    await put(h.root, 'graphs/after.yml', 'description: a\n');
    // give a (closed) watcher ample opportunity to misbehave
    await new Promise((r) => setTimeout(r, 400));
    expect(h.all()).toEqual([]);
  });

  it('polling mode: reports external edits and still suppresses own writes', async () => {
    const root = await tmp('hlg watch poll ü-');
    await put(root, 'graphs/main.yml', 'description: m\nnodes: []\n');
    const store = new ProjectStore(root);
    const batches: FileChange[][] = [];
    const w = watchProject(root, store, (c) => batches.push(c), { debounceMs: 30, usePolling: true });
    watchers.push(w);
    await w.ready;
    await store.writeGraph('own', { description: 'mine', nodes: [] });
    await put(root, 'graphs/main.yml', 'description: external\nnodes: []\n');
    await waitFor(() => batches.flat().some((c) => c.name === 'main' && c.event === 'change'), 'polled change');
    await put(root, 'graphs/zz-poll-sentinel.yml', 'description: s\n');
    await waitFor(() => batches.flat().some((c) => c.name === 'zz-poll-sentinel'), 'polled sentinel');
    expect(batches.flat().some((c) => c.name === 'own')).toBe(false);
  });

  it('close before ready resolves ready', async () => {
    const root = await tmp();
    const w = watchProject(root, new ProjectStore(root), () => undefined);
    await w.close();
    await w.ready;
  });
});

describe('assets/ (attachments, spec §12)', () => {
  async function assetHarness(debounceMs = 40): Promise<{ root: string; calls: () => number; barrier: () => Promise<void>; has: Harness['has'] }> {
    const root = await tmp('hlg watch assets ü-');
    await put(root, '.hlg', 'name: x\nmain: main\n');
    await put(root, 'graphs/main.yml', 'description: main\nnodes: []\n');
    const store = new ProjectStore(root);
    let n = 0;
    const batches: FileChange[][] = [];
    const watcher = watchProject(root, store, (changes) => batches.push(changes), { debounceMs, onAssets: () => n++ });
    watchers.push(watcher);
    await watcher.ready;
    const has = (c: FileChange) => batches.flat().some((x) => x.kind === c.kind && x.name === c.name && x.event === c.event);
    const barrier = async () => {
      const name = `zz-asset-sentinel-${++sentinelCounter}`;
      await put(root, `graphs/${name}.yml`, `description: ${name}\n`);
      await waitFor(() => has({ kind: 'graph', name, event: 'add' }), `sentinel ${name}`);
    };
    return { root, calls: () => n, barrier, has };
  }

  it('an added, changed or removed file directly in assets/ (also when the folder is created later) calls onAssets, debounced', async () => {
    // the burst below must fit one debounce window even on a loaded machine: 150 ms like the M2 burst test
    const h = await assetHarness(150);
    await put(h.root, 'assets/0123456789abcdef-a.png', 'a');
    await waitFor(() => h.calls() >= 1, 'onAssets after add');
    const afterAdd = h.calls();
    await fsp.rm(path.join(h.root, 'assets/0123456789abcdef-a.png'));
    await waitFor(() => h.calls() > afterAdd, 'onAssets after unlink');
    // a burst is coalesced
    const before = h.calls();
    await Promise.all(Array.from({ length: 10 }, (_, i) => put(h.root, `assets/0123456789abcde${i}-b${i}.png`, `b${i}`)));
    await waitFor(() => h.calls() > before, 'onAssets after a burst');
    await h.barrier();
    expect(h.calls() - before).toBeLessThanOrEqual(3);
  });

  it('dot files, temp files and sub-folders of assets/ are ignored; asset changes are no FileChanges', async () => {
    const h = await assetHarness();
    await put(h.root, 'assets/.gitkeep', '');
    await put(h.root, 'assets/0123456789abcdef-x.png.tmp', 'x');
    await put(h.root, 'assets/sub/0123456789abcdef-deep.png', 'x');
    await put(h.root, 'agents/tmp/.hlg-upload-1-ab.tmp', 'x');
    await h.barrier();
    expect(h.calls()).toBe(0);
  });
});

describe('agents/conversation/ (tracked prompts, spec §6.7)', () => {
  it('a stored message calls nothing: no change, no asset, no activity of a graph', async () => {
    const h = await harness();
    await put(h.root, 'agents/conversation/20261229-101112-0a1b2c3d.md', 'marker-4711');
    await h.barrier();
    await fsp.appendFile(path.join(h.root, 'agents/conversation/20261229-101112-0a1b2c3d.md'), 'more');
    await h.barrier();
    await fsp.rm(path.join(h.root, 'agents/conversation/20261229-101112-0a1b2c3d.md'));
    await h.barrier();
    expect(h.all().filter((c) => !c.name.startsWith('zz-sentinel-'))).toEqual([]);
    expect(classifyProjectPath(h.root, path.join(h.root, 'agents/conversation/20261229-101112-0a1b2c3d.md'))).toBeNull();
  });
});
