/**
 * PTY backend loader (spec §11): the fallback order with injected module loaders, the python probe, the
 * real load on this machine, the esbuild bundle layout (dist/server/node_modules next to cli.mjs) and the
 * python helper directly (Linux / macOS).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPtyBackend, nodePtyBackend, patchUnixWriteStream, probePython, signalName, windowsConsoleProcesses, withoutExecArgv, type PtyProcess } from './backend';
import { signalAll } from './killTree';
import { pyHelperArgs, pythonPtyBackend, PY_HELPER_SOURCE } from './pyhelper';
import { waitFor } from './testTerminal';

const WIN = process.platform === 'win32';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const tmpDirs: string[] = [];
afterAll(async () => {
  for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

function fakeModule() {
  const calls: unknown[][] = [];
  return {
    calls,
    mod: {
      spawn: (...args: unknown[]) => {
        calls.push(args);
        return { pid: 0, onData() {}, onExit() {}, write() {}, resize() {}, kill() {}, pause() {}, resume() {} };
      },
    },
  };
}

describe('loadPtyBackend — fallback order', () => {
  it('@lydell/node-pty first', async () => {
    const tried: string[] = [];
    const { mod } = fakeModule();
    const r = await loadPtyBackend({
      require: (id) => {
        tried.push(id);
        return mod;
      },
      python: null,
    });
    expect(tried).toEqual(['@lydell/node-pty']);
    expect(r.availability).toEqual({ available: true, backend: '@lydell/node-pty' });
    expect(r.backend?.name).toBe('@lydell/node-pty');
  });

  it('then node-pty when @lydell/node-pty fails to load (e.g. its platform package is missing)', async () => {
    const tried: string[] = [];
    const { mod } = fakeModule();
    const r = await loadPtyBackend({
      require: (id) => {
        tried.push(id);
        if (id === '@lydell/node-pty') throw new Error('The @lydell/node-pty package could not find the platform-specific package\n\nlong help');
        return mod;
      },
      python: null,
    });
    expect(tried).toEqual(['@lydell/node-pty', 'node-pty']);
    expect(r.availability).toEqual({ available: true, backend: 'node-pty' });
  });

  it('a module without spawn() does not count', async () => {
    const r = await loadPtyBackend({ require: () => ({}), python: null, platform: 'linux' });
    expect(r.availability.available).toBe(false);
    expect(r.availability.reason).toContain('@lydell/node-pty: it has no spawn()');
  });

  it('then the python helper (POSIX) when python can import pty', async () => {
    const probed: string[] = [];
    const r = await loadPtyBackend({
      require: () => {
        throw new Error("Cannot find module 'x'");
      },
      platform: 'linux',
      probePython: async (py) => {
        probed.push(py);
        return null;
      },
    });
    expect(probed).toEqual(['python3']);
    expect(r.availability).toEqual({ available: true, backend: 'python-pty' });
    expect(r.backend?.name).toBe('python-pty');
  });

  it('unavailable with every reason, first lines only', async () => {
    const r = await loadPtyBackend({
      require: (id) => {
        throw new Error(`Cannot find module '${id}'\nRequire stack:\n- somewhere`);
      },
      platform: 'darwin',
      probePython: async () => 'python3: not found',
    });
    expect(r.backend).toBeNull();
    expect(r.availability.available).toBe(false);
    expect(r.availability.reason).toBe("no terminal backend could be loaded (@lydell/node-pty: Cannot find module '@lydell/node-pty'; node-pty: Cannot find module 'node-pty'; python pty helper: python3: not found)");
  });

  it('Windows never tries the python helper', async () => {
    const probe = vi.fn(async () => null);
    const r = await loadPtyBackend({
      require: () => {
        throw new Error('nope');
      },
      platform: 'win32',
      probePython: probe,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(r.availability.reason).toContain('python pty helper: not available on Windows');
  });

  it('a throwing non-Error value is reported too', async () => {
    const r = await loadPtyBackend({
      require: () => {
        throw 'weird'; // eslint-disable-line @typescript-eslint/only-throw-error
      },
      python: null,
      platform: 'linux',
    });
    expect(r.availability.reason).toContain('@lydell/node-pty: weird');
    expect(r.availability.reason).toContain('python pty helper: disabled');
  });

  it('the real loader finds @lydell/node-pty on this machine (Linux x64 / Windows x64)', async () => {
    const r = await loadPtyBackend({ python: null });
    expect(r.availability).toEqual({ available: true, backend: '@lydell/node-pty' });
  });
});

describe('nodePtyBackend — the wrapper', () => {
  it('spawns with xterm-256color and the size / cwd / env; pid is read lazily; exit signal numbers become names', async () => {
    let pid = 0;
    let exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null;
    let dataCb: ((d: string | Buffer) => void) | null = null;
    const written: unknown[] = [];
    const killed: unknown[] = [];
    const calls: unknown[][] = [];
    const mod = {
      spawn: (...args: unknown[]) => {
        calls.push(args);
        return {
          get pid() {
            return pid;
          },
          onData: (cb: typeof dataCb) => (dataCb = cb),
          onExit: (cb: typeof exitCb) => (exitCb = cb),
          write: (d: unknown) => written.push(d),
          resize: () => {
            throw new Error('EBADF');
          },
          kill: (...a: unknown[]) => killed.push(a),
          pause() {},
          resume() {},
        };
      },
    };
    const p = nodePtyBackend(mod, 'x', 'linux').spawn('/bin/sh', ['-l'], { cols: 90, rows: 30, cwd: '/tmp', env: { A: '1' } });
    expect(calls[0]).toEqual(['/bin/sh', ['-l'], { name: 'xterm-256color', cols: 90, rows: 30, cwd: '/tmp', env: { A: '1' } }]);
    expect(p.pid).toBe(0);
    pid = 1234;
    expect(p.pid).toBe(1234);
    const out: Buffer[] = [];
    p.onData((d) => out.push(d));
    dataCb!('ü');
    expect(out[0]).toEqual(Buffer.from('ü'));
    const exits: unknown[] = [];
    p.onExit((e) => exits.push(e));
    exitCb!({ exitCode: 0, signal: os.constants.signals.SIGHUP });
    expect(exits).toEqual([{ exitCode: 0, signal: 'SIGHUP' }]);
    p.onExit((e) => exits.push(e)); // late: still told (asynchronously)
    await Promise.resolve();
    expect(exits).toEqual([{ exitCode: 0, signal: 'SIGHUP' }, { exitCode: 0, signal: 'SIGHUP' }]);
    // input: a character split across two frames is decoded as a stream
    const smile = Buffer.from('😀');
    p.write(smile.subarray(0, 2));
    p.write(smile.subarray(2));
    p.write('plain');
    expect(written).toEqual(['😀', 'plain']);
    expect(() => p.resize(10, 10)).not.toThrow();
    p.kill();
    p.kill('SIGKILL');
    expect(killed).toEqual([['SIGHUP'], ['SIGKILL']]);
  });

  it('Windows: a failing write on node-pty\'s input pipe (EOF once the console closed) never becomes an uncaught exception; pendingInput is the pipe\'s writableLength', async () => {
    const { EventEmitter } = await import('node:events');
    const inSocket = Object.assign(new EventEmitter(), { writableLength: 1234 });
    const mod = { spawn: () => ({ pid: 1, _agent: { inSocket }, onData() {}, onExit() {}, write() {}, resize() {}, kill() {}, pause() {}, resume() {} }) };
    const p = nodePtyBackend(mod, 'fake', 'win32').spawn('cmd.exe', [], { cols: 80, rows: 24, cwd: '.', env: {} });
    expect(() => inSocket.emit('error', Object.assign(new Error('write EOF'), { code: 'EOF' }))).not.toThrow();
    expect(p.pendingInput).toBe(1234);
  });

  it('Windows: kill() and the console list fork node-pty\'s helper with an EMPTY execArgv (no tsx / preloads: a slow helper held the server\'s exit for 2 s); restored after, also on a throw', async () => {
    const seen: string[][] = [];
    const agent = { _getConsoleProcessList: () => (seen.push([...process.execArgv]), Promise.resolve([5])) };
    const mod = { spawn: () => ({ pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill: () => void seen.push([...process.execArgv]), pause() {}, resume() {}, _agent: agent }) };
    const saved = process.execArgv;
    process.execArgv = ['--import', 'tsx'];
    try {
      const p = nodePtyBackend(mod, 'x', 'win32').spawn('cmd.exe', [], { cols: 80, rows: 24, cwd: 'C:\\', env: {} });
      p.kill();
      expect(await p.consoleProcesses!()).toEqual([5]);
      expect(seen).toEqual([[], []]);
      expect(process.execArgv).toEqual(['--import', 'tsx']);
      expect(() => withoutExecArgv(() => { throw new Error('boom'); })).toThrow('boom');
      expect(process.execArgv).toEqual(['--import', 'tsx']);
    } finally {
      process.execArgv = saved;
    }
  });

  it('Windows: kill() never passes a signal (node-pty throws on one there)', () => {
    const killed: unknown[][] = [];
    const mod = { spawn: () => ({ pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill: (...a: unknown[]) => killed.push(a), pause() {}, resume() {} }) };
    const p = nodePtyBackend(mod, 'x', 'win32').spawn('cmd.exe', [], { cols: 80, rows: 24, cwd: 'C:\\', env: {} });
    p.kill('SIGKILL');
    expect(killed).toEqual([[]]);
  });

  it('Windows: consoleProcesses() comes from node-pty\'s console-list helper — valid pids only; [] for an unknown shape, a failure or no answer within the limit', async () => {
    const withList = (list: () => unknown) => ({ spawn: () => ({ pid: 1, onData() {}, onExit() {}, write() {}, resize() {}, kill() {}, pause() {}, resume() {}, _agent: { _getConsoleProcessList: list } }) });
    const spawnWith = (mod: Parameters<typeof nodePtyBackend>[0], platform: NodeJS.Platform = 'win32') => nodePtyBackend(mod, 'x', platform).spawn('cmd.exe', [], { cols: 80, rows: 24, cwd: 'C:\\', env: {} });
    expect(await spawnWith(withList(async () => [7, 0, -2, 1.5, 'x', 9])).consoleProcesses!()).toEqual([7, 9]);
    expect(await spawnWith(withList(async () => 'nonsense')).consoleProcesses!()).toEqual([]);
    expect(await spawnWith(withList(() => Promise.reject(new Error('no console')))).consoleProcesses!()).toEqual([]);
    expect(await spawnWith(withList(() => { throw new Error('sync'); })).consoleProcesses!()).toEqual([]);
    expect(await windowsConsoleProcesses({ _agent: { _getConsoleProcessList: () => new Promise(() => undefined) } }, 50)).toEqual([]);
    expect(await windowsConsoleProcesses({})).toEqual([]);
    expect(await windowsConsoleProcesses(null)).toEqual([]);
    expect(spawnWith(withList(async () => [1]), 'linux').consoleProcesses).toBeUndefined(); // POSIX kills by session / group
  });

  it.runIf(WIN)('Windows, the real node-pty: consoleProcesses() lists the shell and a program it runs', async () => {
    const load = await loadPtyBackend({ python: null });
    const p = load.backend!.spawn('cmd.exe', ['/d', '/q'], { cols: 80, rows: 24, cwd: os.tmpdir(), env: process.env });
    let out = '';
    p.onData((d) => (out += d.toString()));
    try {
      await waitFor(() => out.length > 0 && p.pid > 0, 'the prompt', 20_000);
      p.write('ping -n 30 127.0.0.1 >nul\r');
      let list: number[] = [];
      for (const until = Date.now() + 20_000; Date.now() < until; await new Promise((r) => setTimeout(r, 250))) {
        list = await p.consoleProcesses!(); // one helper at a time
        if (list.length >= 2 && list.includes(p.pid)) break;
      }
      expect(list, 'the shell and its ping').toContain(p.pid);
      expect(list.length).toBeGreaterThanOrEqual(2);
    } finally {
      p.kill();
      await new Promise<void>((r) => p.onExit(() => r()));
    }
  }, 40_000);

  it('pendingInput is reported by the real backend (POSIX: node-pty\'s write queue; Windows: the ConPTY input pipe) and drains to 0', async () => {
    const load = await loadPtyBackend({ python: null });
    const [file, args] = WIN ? ['cmd.exe', ['/d', '/q']] : ['/bin/sh', []];
    const p = load.backend!.spawn(file, args, { cols: 80, rows: 24, cwd: os.tmpdir(), env: process.env });
    let out = '';
    p.onData((d) => (out += d.toString()));
    await waitFor(() => out.length > 0, 'the prompt', 20_000);
    expect(typeof p.pendingInput).toBe('number');
    p.write('echo pend_$((1+1))\r'.replace('$((1+1))', WIN ? '2' : '$((1+1))'));
    await waitFor(() => /pend_2/.test(out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')), 'the echo', 20_000);
    expect(p.pendingInput).toBe(0);
    p.kill();
    await new Promise<void>((r) => p.onExit(() => r()));
  }, 40_000);

  it('signalName', () => {
    expect(signalName(0)).toBeNull();
    expect(signalName(undefined)).toBeNull();
    expect(signalName(os.constants.signals.SIGKILL)).toBe('SIGKILL');
    expect(signalName(999)).toBe('999');
  });
});

/** node-pty's Unix CustomWriteStream shape (1.2.0-beta.15), driven by an injected fs.write. */
function fakeWriteStream() {
  const upstreamRetries: number[] = [];
  const ws = {
    _fd: 42,
    _writeQueue: [] as { buffer: Buffer; offset: number }[],
    _writeImmediate: undefined as unknown,
    disposed: false,
    write(data: string | Buffer) {
      const buffer = Buffer.from(data);
      if (buffer.byteLength) {
        this._writeQueue.push({ buffer, offset: 0 });
        if (this._writeQueue.length === 1) this._processWriteQueue();
      }
    },
    _processWriteQueue() {
      upstreamRetries.push(1); // the upstream version (never called once patched)
    },
    dispose() {
      this.disposed = true;
    },
  };
  return { ws, upstreamRetries };
}

describe('patchUnixWriteStream — a blocked PTY input backs off instead of spinning (node-pty retries EAGAIN with setImmediate: 100 % CPU)', () => {
  afterEach(() => vi.useRealTimers());

  it('refuses shapes it does not know (then node-pty stays as it is)', () => {
    for (const bad of [null, undefined, {}, { _fd: 1, _writeQueue: [] }, { _fd: '1', _writeQueue: [], _processWriteQueue() {}, dispose() {} }]) expect(patchUnixWriteStream(bad)).toBe(false);
  });

  it('EAGAIN → retried after 1, 2, 4 … ms (at most 64), in order; partial writes continue at the offset; nothing lost', async () => {
    vi.useFakeTimers();
    const { ws, upstreamRetries } = fakeWriteStream();
    const accepted: string[] = [];
    let blockedFor = 8; // the kernel buffer stays full for 8 attempts
    const calls: number[] = [];
    const fsWrite = ((fd: number, buf: Buffer, offset: number, cb: (err: NodeJS.ErrnoException | null, n: number) => void) => {
      expect(fd).toBe(42);
      calls.push(Date.now());
      queueMicrotask(() => {
        if (blockedFor-- > 0) return cb(Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }), 0);
        const n = Math.min(3, buf.byteLength - offset); // the kernel takes 3 bytes at a time
        accepted.push(buf.subarray(offset, offset + n).toString());
        cb(null, n);
      });
    }) as unknown as typeof fs.write;
    expect(patchUnixWriteStream(ws, fsWrite)).toBe(true);
    ws.write('hello ');
    ws.write('world');
    for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(1);
    expect(accepted.join('')).toBe('hello world');
    expect(upstreamRetries).toEqual([]);
    const gaps = calls.slice(1, 9).map((t, i) => t - calls[i]);
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 64, 64]);
    expect(ws._writeQueue).toEqual([]);
  });

  it('pendingBytes counts what is queued but not yet taken by the kernel', () => {
    const { ws } = fakeWriteStream();
    const fsWrite = (() => undefined) as unknown as typeof fs.write; // never completes
    patchUnixWriteStream(ws, fsWrite);
    ws.write('abc');
    ws.write(Buffer.alloc(1000));
    ws._writeQueue[0].offset = 1;
    expect((ws as unknown as { hlgPendingBytes(): number }).hlgPendingBytes()).toBe(1002);
  });

  it('another error (EIO / EBADF: the PTY closed) drops the queue quietly; dispose() stops pending retries', async () => {
    vi.useFakeTimers();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ws } = fakeWriteStream();
    let calls = 0;
    patchUnixWriteStream(ws, ((_fd: number, _b: Buffer, _o: number, cb: (e: NodeJS.ErrnoException | null, n: number) => void) => {
      calls++;
      queueMicrotask(() => cb(Object.assign(new Error('EIO'), { code: 'EIO' }), 0));
    }) as unknown as typeof fs.write);
    ws.write('x');
    await vi.advanceTimersByTimeAsync(10);
    expect(ws._writeQueue).toEqual([]);
    expect(calls).toBe(1);
    const { ws: ws2 } = fakeWriteStream();
    let calls2 = 0;
    patchUnixWriteStream(ws2, ((_fd: number, _b: Buffer, _o: number, cb: (e: NodeJS.ErrnoException | null, n: number) => void) => {
      calls2++;
      queueMicrotask(() => cb(Object.assign(new Error('EAGAIN'), { code: 'EAGAIN' }), 0));
    }) as unknown as typeof fs.write);
    ws2.write('y');
    await vi.advanceTimersByTimeAsync(5);
    const before = calls2;
    ws2.dispose();
    expect(ws2.disposed).toBe(true); // the original dispose still runs
    await vi.advanceTimersByTimeAsync(500);
    expect(calls2).toBe(before);
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  // Windows counterpart: its input goes through a pipe that conhost reads continuously (no EAGAIN loop);
  // pendingInput there is the pipe socket's writableLength — see "pendingInput is reported" below
  it.runIf(!WIN)('POSIX, the real node-pty: 300 KB pasted into a raw-mode program that is not reading costs no busy CPU, and every byte arrives once it reads', async () => {
    const load = await loadPtyBackend({ python: null });
    const p = load.backend!.spawn('/bin/sh', ['-c', 'stty raw -echo; sleep 2; head -c 300000 | wc -c | tr -d " "; sleep 0.2'], { cols: 80, rows: 24, cwd: os.tmpdir(), env: process.env });
    let out = '';
    p.onData((d) => (out += d.toString()));
    await waitFor(() => p.pid > 0, 'pid');
    await new Promise((r) => setTimeout(r, 300)); // stty ran
    p.write(Buffer.alloc(300_000, 0x61));
    await new Promise((r) => setTimeout(r, 100));
    expect(p.pendingInput).toBeGreaterThan(100_000); // the kernel took only its buffer
    const cpu0 = process.cpuUsage();
    const t0 = Date.now();
    await new Promise((r) => setTimeout(r, 1000));
    const used = process.cpuUsage(cpu0);
    const share = (used.user + used.system) / 1000 / (Date.now() - t0);
    expect(share, `CPU share while blocked: ${share.toFixed(2)}`).toBeLessThan(0.3); // upstream: ~1.0
    await waitFor(() => /300000/.test(out), 'every byte read', 15_000);
    expect(p.pendingInput).toBe(0);
    p.kill('SIGKILL');
  }, 30_000);
});

describe('probePython', () => {
  it.runIf(!WIN)('POSIX: python3 with pty → null', async () => {
    expect(await probePython('python3')).toBeNull();
  });
  it('a missing interpreter → "not found"', async () => {
    expect(await probePython('hlg-no-such-python-xyz')).toBe('hlg-no-such-python-xyz: not found');
  });
  it('an interpreter that fails the import → the exit code', async () => {
    // node as "python": `-c` is not a node flag → exit 9
    const why = await probePython(process.execPath);
    expect(why).toMatch(/cannot import the pty module \(exit \d+\)/);
  });
});

describe.runIf(!WIN)('the python helper directly (POSIX)', () => {
  // whatever a test leaves running (a failed assertion, a deadlock) is killed: the shell's group, then the helper
  const spawned: PtyProcess[] = [];
  const helper = (file: string, args: string[], env: NodeJS.ProcessEnv = process.env) => {
    const p = pythonPtyBackend('python3').spawn(file, args, { cols: 80, rows: 24, cwd: os.tmpdir(), env });
    spawned.push(p);
    return p;
  };
  afterEach(() => {
    for (const p of spawned.splice(0)) {
      if (p.pid > 0) signalAll([p.pid], 'SIGKILL', p.pid);
      p.destroy!();
    }
  });
  it('its source is valid python and small enough for argv', () => {
    const r = spawnSync('python3', ['-c', `import ast, sys; ast.parse(sys.stdin.read())`], { input: PY_HELPER_SOURCE, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(Buffer.byteLength(PY_HELPER_SOURCE)).toBeLessThan(64 * 1024);
    expect(pyHelperArgs('/bin/sh', ['-l'], 80, 24)).toEqual(['-c', PY_HELPER_SOURCE, '80', '24', '/bin/sh', '-l']);
  });

  it('a program that cannot be started → exit 127 and a message', async () => {
    const p = helper('/nonexistent/hlg-shell', []);
    let out = '';
    p.onData((d) => (out += d.toString()));
    const exit = await new Promise((r) => p.onExit(r));
    expect(exit).toEqual({ exitCode: 127, signal: null });
    expect(out).toContain('halugraph: cannot start /nonexistent/hlg-shell');
  });

  it('reports the pid, relays both ways, resizes, and reports a signal death by name', async () => {
    const p = helper('/bin/sh', [], { ...process.env, PS1: '$ ' });
    let out = '';
    p.onData((d) => (out += d.toString()));
    await waitFor(() => p.pid > 0, 'the pid');
    p.write('stty size; echo x_$((1+1))\r');
    await waitFor(() => /24 80[\s\S]*x_2/.test(out), `stty output, got ${JSON.stringify(out)}`);
    p.resize(100, 40);
    await new Promise((r) => setTimeout(r, 50));
    p.write('stty size\r');
    await waitFor(() => /40 100/.test(out), 'the new size');
    const exited = new Promise((r) => p.onExit(r));
    p.kill('SIGKILL');
    expect(await exited).toEqual({ exitCode: null, signal: 'SIGKILL' });
  });

  it('an exit callback registered after the exit still gets it', async () => {
    const p = helper('/bin/sh', ['-c', 'exit 4']);
    await new Promise((r) => p.onExit(r));
    expect(await new Promise((r) => p.onExit(r))).toEqual({ exitCode: 4, signal: null });
  });

  it('closing its stdin (the server died) hangs the shell up', async () => {
    const p = helper('/bin/sh', []);
    await waitFor(() => p.pid > 0, 'the pid');
    const exited = new Promise<{ signal: string | null }>((r) => p.onExit(r));
    p.destroy!();
    expect((await exited).signal).toBe('SIGHUP');
  });

  it('a 1 MB paste into a program that echoes it back does not deadlock (input is buffered, output keeps flowing)', async () => {
    const p = helper('/bin/sh', ['-c', 'stty raw -echo; head -c 1000000; echo PASTE_DONE']);
    let echoed = 0;
    let tail = '';
    p.onData((d) => {
      for (const b of d) if (b === 0x61) echoed++;
      tail = (tail + d.toString('latin1')).slice(-100);
    });
    await new Promise((r) => setTimeout(r, 200));
    p.write(Buffer.alloc(1_000_000, 0x61));
    await waitFor(() => tail.includes('PASTE_DONE'), `the paste echoed (${echoed} bytes so far)`, 20_000);
    expect(echoed).toBe(1_000_000);
    await new Promise((r) => p.onExit(r));
  });
});

describe('the esbuild bundle finds @lydell/node-pty in dist/server/node_modules (the shipped layout)', () => {
  it('a bundle outside the repo, with only dist/server/node_modules, loads the real backend and runs a shell', async () => {
    const base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-pty-bundle-')));
    tmpDirs.push(base);
    const server = path.join(base, 'dist', 'server');
    await fsp.mkdir(path.join(server, 'node_modules', '@lydell'), { recursive: true });
    const plat = `node-pty-${process.platform}-${process.arch}`;
    for (const pkg of ['node-pty', plat]) await fsp.cp(path.join(REPO, 'node_modules', '@lydell', pkg), path.join(server, 'node_modules', '@lydell', pkg), { recursive: true });
    const entry = path.join(base, 'entry.ts');
    await fsp.writeFile(
      entry,
      `import { loadPtyBackend } from ${JSON.stringify(path.join(REPO, 'src', 'server', 'terminal', 'backend.ts'))};
const r = await loadPtyBackend({ python: null });
if (!r.backend) { console.log('UNAVAILABLE ' + r.availability.reason); process.exit(0); }
const win = process.platform === 'win32';
const p = r.backend.spawn(win ? 'cmd.exe' : '/bin/sh', [], { cols: 80, rows: 24, cwd: process.cwd(), env: process.env });
let out = '';
p.onData((d) => (out += d.toString()));
p.write(win ? 'set /a 40+2\\r' : 'echo BUNDLED_$((40+2))\\r');
const t = setInterval(() => { if (/42/.test(out.replace('40+2', ''))) { clearInterval(t); console.log('OK ' + r.availability.backend); p.kill(); setTimeout(() => process.exit(0), 200); } }, 20);
setTimeout(() => { console.log('TIMEOUT ' + JSON.stringify(out)); p.kill(); process.exit(1); }, 15000);
`,
    );
    const esbuild = await import('esbuild');
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      outfile: path.join(server, 'cli.mjs'),
      banner: { js: "import { createRequire as __hlgCreateRequire } from 'node:module';\nconst require = __hlgCreateRequire(import.meta.url);" },
      logLevel: 'silent',
    });
    // run it from the bundle folder with NODE_PATH unset — only dist/server/node_modules can satisfy it
    const env = { ...process.env };
    delete env.NODE_PATH;
    const r = spawnSync(process.execPath, [path.join(server, 'cli.mjs')], { cwd: base, env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    expect(r.stdout.trim(), r.stderr).toBe('OK @lydell/node-pty');
    const bundled = await fsp.readFile(path.join(server, 'cli.mjs'), 'utf8');
    expect(bundled).not.toContain('function requirePlatformSpecificPackage'); // not inlined: resolved at run time
  }, 60_000);
});
