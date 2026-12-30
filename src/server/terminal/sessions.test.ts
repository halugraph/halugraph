/**
 * Terminal sessions with REAL pseudo terminals (spec §11): every backend this machine has (@lydell/node-pty;
 * on Linux also the python helper) × every shell that matters here (POSIX: sh, bash; Windows: cmd,
 * PowerShell, Git Bash under ConPTY). Echo, environment, working folder, unicode / emoji, resize, 200 KB of
 * output, exit codes, titles, replay after reattach, several clients, the typed initial command, killing
 * the whole tree (no orphans), the session cap and shutdown within the §5.2 budget.
 * The fake-backend part covers flow control and timing rules deterministically.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TerminalShellKind } from '../../shared/types';
import { isStoreError } from '../paths';
import { loadPtyBackend, type PtyBackend, type PtyExit, type PtyProcess } from './backend';
import { pidAlive, type OrphanSweep } from './killTree';
import { pythonPtyBackend } from './pyhelper';
import { MAX_EXITED_SESSIONS, ORPHAN_WINDOW_MS, REPLAY_FRAME_BYTES, TerminalManager, isTerminalReply, type CreateSessionOptions } from './sessions';
import { findGitBash, currentShellSystem } from './shells';
import { POSIX_DIALECT, Recorder, WINDOWS_DIALECTS, createProcessScript, pidsWithCommandLine, shellChildren, waitFor, type Dialect } from './testTerminal';

const WIN = process.platform === 'win32';

const tmpDirs: string[] = [];
const managers: TerminalManager[] = [];
let root: string;
let home: string;

beforeAll(async () => {
  const base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-term-')));
  tmpDirs.push(base);
  root = path.join(base, 'my project ✨');
  home = path.join(base, 'home');
  await fsp.mkdir(root, { recursive: true });
  await fsp.mkdir(home, { recursive: true });
});

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
});

afterAll(async () => {
  for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined);
});

const nodePtyLoad = await loadPtyBackend({ python: null });
const BACKENDS: { name: string; backend: PtyBackend }[] = [];
if (nodePtyLoad.backend) BACKENDS.push({ name: nodePtyLoad.backend.name, backend: nodePtyLoad.backend });
if (!WIN) BACKENDS.push({ name: 'python-pty', backend: pythonPtyBackend('python3') });

const DIALECTS: Dialect[] = WIN
  ? [WINDOWS_DIALECTS.cmd, WINDOWS_DIALECTS.powershell, ...(findGitBash(currentShellSystem()) ? [WINDOWS_DIALECTS.gitbash] : [])]
  : [POSIX_DIALECT('sh'), POSIX_DIALECT('bash')];

function testEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, HISTFILE: path.join(home, '.hist') };
  if (!WIN) env.PS1 = '$ ';
  return env;
}

function manager(backend: PtyBackend | null, extra: Partial<ConstructorParameters<typeof TerminalManager>[0]> = {}): TerminalManager {
  const m = new TerminalManager({
    root,
    url: () => 'http://127.0.0.1:4747/',
    backend,
    availability: backend ? { available: true, backend: backend.name } : { available: false, reason: 'no backend (test)' },
    env: testEnv,
    // fake pids never reach a real orphan sweep or taskkill (the tests below inject their own)
    ...(backend?.name === 'fake' ? { sweepOrphans: null, treeKill: async () => undefined } : {}),
    ...extra,
  });
  managers.push(m);
  return m;
}

/** Open a session and attach a recorder; resolves once the shell printed something (its prompt). */
async function open(m: TerminalManager, opts: Partial<CreateSessionOptions> & { shell: TerminalShellKind }) {
  const info = m.createSession({ cols: 80, rows: 24, ...opts });
  const session = m.get(info.id)!;
  const rec = new Recorder();
  session.attach(rec);
  await waitFor(() => rec.text().length > 0, 'the shell prompt', 20_000);
  await new Promise((r) => setTimeout(r, WIN ? 800 : 150));
  return { info, session, rec, type: (line: string) => session.input(Buffer.from(`${line}\r`, 'utf8')) };
}

const T = WIN ? 60_000 : 30_000;

describe.each(BACKENDS)('real PTY — $name', ({ name, backend }) => {
  describe.each(DIALECTS.filter((d) => name !== 'python-pty' || d.kind === 'bash'))('shell $kind', (d) => {
    it('runs commands: echo, environment, working folder (a path with a space and unicode)', async () => {
      const m = manager(backend);
      const { rec, type, info } = await open(m, { shell: d.kind });
      expect(info.shell).toBe(d.kind);
      expect(info.running).toBe(true);
      type(d.echo42);
      await rec.waitText(/hi_42/);
      type(d.printEnv('HALUGRAPH_URL'));
      await rec.waitText(/HALUGRAPH_URL=http:\/\/127\.0\.0\.1:4747\//);
      type(d.printEnv('HALUGRAPH_ROOT'));
      await rec.waitText(/HALUGRAPH_ROOT=.*my project ✨/);
      type(d.pwd);
      const cwd = await rec.waitText(/cwd=\[([^\]%$]*)\]/);
      if (d.kind === 'gitbash') expect(cwd[1]).toMatch(/\/my project ✨$/);
      else expect(cwd[1]).toBe(root);
    }, T);

    it('unicode and emoji survive both ways, and no frame splits a character', async () => {
      const m = manager(backend);
      const { rec, type } = await open(m, { shell: d.kind });
      type(d.printUnicode);
      await rec.waitText(new RegExp(d.unicodeOut));
      if (d.kind !== 'cmd') {
        // typed unicode (echoed back by the line editor and printed by echo)
        type(`echo "typed=${d.typedUnicode}"`);
        await rec.waitText(new RegExp(`typed=${d.typedUnicode}`));
      }
      for (const f of rec.binary) expect(f.toString('utf8')).not.toContain('�');
    }, T);

    it('resize changes what the shell sees; the same size again is a no-op', async () => {
      const m = manager(backend);
      const { rec, type, session } = await open(m, { shell: d.kind });
      type(d.size);
      await rec.waitText(/size=24x80/);
      expect(session.resize(132, 50)).toBe(true);
      expect(session.resize(132, 50)).toBe(false);
      expect(session.info()).toMatchObject({ cols: 132, rows: 50 });
      await new Promise((r) => setTimeout(r, WIN ? 500 : 100));
      type(d.size);
      await rec.waitText(/size=50x132/);
      // over the WebSocket control channel (invalid ones ignored)
      session.control(JSON.stringify({ type: 'resize', cols: 0, rows: 10 }));
      session.control(JSON.stringify({ type: 'resize', cols: 100.5, rows: 10 }));
      session.control('not json');
      expect(session.info()).toMatchObject({ cols: 132, rows: 50 });
      session.control(JSON.stringify({ type: 'resize', cols: 90, rows: 30 }));
      expect(session.info()).toMatchObject({ cols: 90, rows: 30 });
    }, T);

    it('200 KB+ of output arrives completely', async () => {
      const m = manager(backend);
      const { rec, type } = await open(m, { shell: d.kind });
      const n = WIN ? 20_000 : 25_000;
      type(d.lines(n));
      await rec.waitText(/END_OF_OUTPUT/, WIN ? 50_000 : 20_000);
      const text = rec.plain();
      expect(text).toContain(`line${n}\n`);
      const count = text.split('\n').filter((l) => /^line\d+$/.test(l.trim())).length;
      expect(count).toBeGreaterThanOrEqual(n);
      expect(rec.text().length).toBeGreaterThan(200_000);
    }, WIN ? 90_000 : T);

    it('exit code is reported (control message, info, change event) and the session stays listed', async () => {
      const m = manager(backend);
      const changes = vi.fn();
      m.on('change', changes);
      const { rec, type, info, session } = await open(m, { shell: d.kind });
      type('exit 7');
      const exit = await rec.waitControl((c) => c.type === 'exit', 'the exit message', 20_000);
      expect(exit).toEqual({ type: 'exit', code: 7, signal: null });
      expect(session.running).toBe(false);
      expect(m.list()).toEqual([expect.objectContaining({ id: info.id, running: false, exitCode: 7 })]);
      expect(changes).toHaveBeenCalled();
      // input after the exit is ignored, a resize too
      session.input(Buffer.from('echo nothing\r'));
      expect(session.resize(100, 40)).toBe(false);
    }, T);

    it.runIf(d.setTitle !== null)('a title set by the shell (OSC 0) reaches the clients and the info', async () => {
      const m = manager(backend);
      const { rec, type, info } = await open(m, { shell: d.kind });
      type(d.setTitle!);
      await rec.waitControl((c) => c.type === 'title' && c.title === 'hlg title ✓', 'the title');
      await waitFor(() => m.list().some((t) => t.id === info.id && (t.title === 'hlg title ✓' || t.title !== info.title)), 'the new title in the info');
    }, T);

    it('replay after reattach: a new client gets the history between replay start / end, then live output', async () => {
      const m = manager(backend);
      const { rec, type, session } = await open(m, { shell: d.kind });
      type(d.echo42);
      await rec.waitText(/hi_42/);
      session.detach(rec);
      type(d.printEnv('HALUGRAPH_URL')); // while nobody is attached
      await new Promise((r) => setTimeout(r, WIN ? 1500 : 300));
      const late = new Recorder();
      session.attach(late);
      const controls = late.frames.filter((f) => typeof f === 'string');
      expect(JSON.parse(controls[0] as string)).toEqual({ type: 'replay', phase: 'start' });
      expect(late.frames[0]).toBe(controls[0]);
      const endIndex = late.frames.findIndex((f) => typeof f === 'string' && f.includes('"end"'));
      const replayed = Buffer.concat(late.frames.slice(1, endIndex) as Buffer[]).toString('utf8');
      expect(replayed).toContain('hi_42');
      expect(replayed).toMatch(/HALUGRAPH_URL=http/);
      type(d.pwd);
      await late.waitText(/cwd=\[[^\]%$]/);
      expect(late.frames.slice(1, endIndex).every((f) => Buffer.isBuffer(f) && f.length <= REPLAY_FRAME_BYTES)).toBe(true);
    }, T);

    it('two clients see the same output; input from either is written', async () => {
      const m = manager(backend);
      const { rec, session, info } = await open(m, { shell: d.kind });
      const other = new Recorder();
      session.attach(other);
      session.input(Buffer.from(`${d.echo42}\r`));
      await rec.waitText(/hi_42/);
      await other.waitText(/hi_42/);
      expect(m.get(info.id)!.clientCount).toBe(2);
    }, T);

    it('the initial command is typed into the shell once the prompt is out; the shell survives its end', async () => {
      const m = manager(backend);
      const info = m.createSession({ shell: d.kind, cols: 80, rows: 24, kind: 'agent', agent: 'claude', title: 'Claude Code', initialCommand: (sh) => (sh.kind === d.kind ? d.echo42 : 'wrong shell') });
      expect(info).toMatchObject({ kind: 'agent', agent: 'claude', title: 'Claude Code' });
      const rec = new Recorder();
      m.get(info.id)!.attach(rec);
      await rec.waitText(/hi_42/, 20_000);
      m.get(info.id)!.input(Buffer.from(`${d.pwd}\r`));
      await rec.waitText(/cwd=\[[^\]%$]/);
      expect(m.get(info.id)!.running).toBe(true);
    }, T);

    it('delete ends the whole process tree — also a background child that ignores the hangup (no orphans)', async () => {
      const m = manager(backend);
      const { rec, type, info, session } = await open(m, { shell: d.kind });
      const marker = 3000 + Math.floor(Math.random() * 5000) * 2 + 1; // eslint-disable-line -- a unique ping / sleep count, not test data
      type(d.background(marker));
      type(d.echo42);
      await rec.waitText(/hi_42/);
      const needle = WIN ? `-n ${marker}` : `sleep ${marker}`;
      const children = await waitFor(() => {
        const p = pidsWithCommandLine(needle);
        return p.length ? p : null;
      }, `the background child (${needle})`, 20_000);
      const shellPid = await waitFor(() => session.pid || null, 'the shell pid');
      const t0 = Date.now();
      expect(await m.delete(info.id)).toBe(true);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(m.list()).toEqual([]);
      expect(rec.closed).toEqual({ code: 1000, reason: 'terminal closed' });
      // Windows: closing the pseudo console + the orphan sweep usually end the tree in ~0.5–2 s, but under a
      // full parallel suite Git Bash's processes took > 5 s to vanish (they did vanish — no orphans after the
      // run); the delete itself still returns within 3 s (above)
      await waitFor(() => !pidAlive(shellPid) && children.every((p) => !pidAlive(p)), `pids ${shellPid}, ${children.join(', ')} gone`, WIN ? 15_000 : 5000);
      expect(pidsWithCommandLine(needle)).toEqual([]);
      expect(await m.delete(info.id)).toBe(false);
    }, WIN ? 90_000 : T);
  });

  it('close() ends every session within the §5.2 budget; creating afterwards → 503', async () => {
    const m = manager(backend);
    const kind = WIN ? 'cmd' : 'sh';
    const sessions = await Promise.all([open(m, { shell: kind }), open(m, { shell: kind }), open(m, { shell: kind })]);
    const pids = await Promise.all(sessions.map((s) => waitFor(() => s.session.pid || null, 'pid')));
    const t0 = Date.now();
    await m.close();
    expect(Date.now() - t0).toBeLessThan(3000);
    await waitFor(() => pids.every((p) => !pidAlive(p)), 'every shell gone', 5000);
    expect(m.list()).toEqual([]);
    expect(() => m.createSession({ cols: 80, rows: 24 })).toThrow(/shutting down/);
    await m.close(); // idempotent
  }, T);

  // Git Bash's prompt runs git on every prompt (__git_ps1). Closing a tab while a prompt is being drawn must
  // not leave the prompt's program behind. Windows: MSYS starts a program SUSPENDED and resumes it after its
  // setup; a shell ended in between left it suspended forever, holding its pseudo console open (found by the
  // e2e suite on real Windows: a suspended `git.exe config --bool core.sparseCheckout` + a headless conhost
  // per closed tab). The shells whose prompt runs a program: bash (POSIX) and Git Bash (Windows, when
  // installed — cmd / PowerShell prompts start no process). PROMPT_COMMAND stands in for __git_ps1.
  const PROMPT_SHELL: TerminalShellKind | undefined = WIN ? DIALECTS.find((x) => x.kind === 'gitbash')?.kind : 'bash';
  it.runIf(PROMPT_SHELL)('delete while the prompt is still starting programs (Git Bash: git) leaves none of them behind', async () => {
    const marker = `hlgprompt${process.pid}n${Date.now() % 1_000_000}`;
    // like __git_ps1: a command substitution in PS1 (a subshell that starts git), set after the system profile
    const promptHome = path.join(path.dirname(home), `prompt-home-${marker}`);
    await fsp.mkdir(promptHome, { recursive: true });
    await fsp.writeFile(path.join(promptHome, '.bash_profile'), `PS1='\`git -c hlg.marker=${marker} version\`$ '\n`);
    const m = manager(backend, {
      env: () => {
        const env: NodeJS.ProcessEnv = { ...testEnv(), HOME: promptHome };
        delete env.PS1;
        return env;
      },
    });
    let prompts = 0;
    const kill = (pids: number[]) => {
      for (const p of pids) {
        if (WIN) spawnSync('taskkill', ['/PID', String(p), '/F'], { stdio: 'ignore', windowsHide: true });
        else if (pidAlive(p)) process.kill(p, 'SIGKILL');
      }
    };
    try {
      for (let i = 0; i < 12; i++) {
        const info = m.createSession({ shell: PROMPT_SHELL!, cols: 80, rows: 24 });
        const session = m.get(info.id)!;
        const rec = new Recorder();
        session.attach(rec);
        await rec.waitText(/git version/, 30_000); // the first prompt
        session.input(Buffer.from('\r'.repeat(100))); // 100 more prompts, one git each
        await new Promise((r) => setTimeout(r, (i * 53) % 400)); // kill at different moments of a prompt
        expect(await m.delete(info.id)).toBe(true);
        prompts += rec.plain().split('git version').length - 1;
      }
      expect(prompts).toBeGreaterThanOrEqual(12);
      let left: number[] = [];
      const until = Date.now() + 8000;
      do left = pidsWithCommandLine(marker);
      while (left.length && Date.now() < until);
      expect(left, `prompt programs (${marker}) still alive after delete`).toEqual([]);
    } finally {
      kill(pidsWithCommandLine(marker));
    }
  }, WIN ? 180_000 : T);

  // The deterministic form of the Git Bash case above (which hits the race in ~1 of 30 closes, measured): a
  // program created SUSPENDED whose creator is gone, attached to the session's pseudo console — exactly what
  // MSYS leaves when its shell dies between CreateProcess(CREATE_SUSPENDED) and ResumeThread. Closing the
  // console does not end it (it never ran; it is not in the console's process list). Windows only: POSIX has
  // no such state — a stopped job is covered by the tree kill's SIGCONT + SIGKILL ('delete ends the whole
  // process tree' above).
  // Git Bash only (MSYS is what starts programs suspended; the sweep looks only inside the killed Git Bash's
  // installation): Git's own sleep.exe, created SUSPENDED by a helper that exits.
  const GIT_BASH = WIN ? findGitBash(currentShellSystem()) : null;
  it.runIf(GIT_BASH)('Windows: delete of a Git Bash ends a SUSPENDED program of its installation whose creator is gone (the orphan sweep)', async () => {
    const marker = 4000 + (process.pid % 3000) * 2;
    const sleepExe = path.win32.join(path.win32.dirname(path.win32.dirname(GIT_BASH!)), 'usr', 'bin', 'sleep.exe');
    const script = path.join(path.dirname(home), `suspend-${process.pid}.ps1`);
    await fsp.writeFile(script, createProcessScript([{ cmd: `"${sleepExe}" ${marker}`, suspended: true }]));
    const m = manager(backend);
    try {
      const { rec, type, info } = await open(m, { shell: 'gitbash' });
      type(`powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${script}"`); // exits: the creator is gone
      const pid = Number((await rec.waitText(/created-0=(-?\d+)/, 40_000))[1]);
      expect(pid, 'CreateProcess failed (negative: the Win32 error)').toBeGreaterThan(0);
      expect(pidAlive(pid)).toBe(true);
      expect(await m.delete(info.id)).toBe(true);
      await waitFor(() => !pidAlive(pid), `the suspended sleep ${pid} gone after delete`, 15_000);
      expect(pidsWithCommandLine(`sleep.exe" ${marker}`)).toEqual([]);
    } finally {
      for (const p of pidsWithCommandLine(`sleep.exe" ${marker}`)) spawnSync('taskkill', ['/PID', String(p), '/F'], { stdio: 'ignore', windowsHide: true });
    }
  }, 90_000);

  // A program the shell started with a console of its own is not ended by closing the session's pseudo
  // console — but it is the shell's child, and a session ends its whole tree (POSIX: the tree kill ends every
  // descendant, 'delete ends the whole process tree' above). Windows: the orphan sweep ends the killed
  // shells' children (their parent pid is known). The same path catches Git Bash's startup race below.
  it.runIf(WIN)('Windows: delete ends a child the shell started with its own (hidden) console', async () => {
    const marker = 6000 + (process.pid % 2000) * 2 + 1;
    const m = manager(backend);
    try {
      const { rec, type, info, session } = await open(m, { shell: 'powershell' });
      const shellPid = await waitFor(() => session.pid || null, 'the shell pid');
      type(`Start-Process ping -ArgumentList '-n','${marker}','127.0.0.1' -WindowStyle Hidden; echo ("started" + "-" + "hidden")`);
      await rec.waitText(/started-hidden/, 30_000);
      const ping = await waitFor(() => pidsWithCommandLine(`-n ${marker} 127.0.0.1`)[0] ?? null, 'the hidden ping', 20_000);
      expect(await m.delete(info.id)).toBe(true);
      await waitFor(() => !pidAlive(shellPid) && !pidAlive(ping), `the shell ${shellPid} and its hidden ping ${ping} gone`, 15_000);
    } finally {
      for (const p of pidsWithCommandLine(`-n ${marker} 127.0.0.1`)) spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
  }, 90_000);

  // A program attached to the session that cannot act on the console's close event survived it: MSYS's fork
  // child waits for its parent to finish copying, so a bash killed mid-fork left a `bash.exe --login -i`
  // waiting forever (found by the e2e leftover check; its parent pid is a dead fork — no tree names it).
  // Here: a ping suspended after it attached, older than the sweep's window, whose creator the close ends.
  // Windows only: POSIX signals the whole session / group (SIGCONT + SIGKILL), 'delete ends the whole process tree'.
  it.runIf(WIN)('Windows: delete ends every program attached to the session — also one that cannot handle the close', async () => {
    const marker = 7000 + (process.pid % 2000) * 2 + 1;
    const script = path.join(path.dirname(home), `attached-${process.pid}.ps1`);
    await fsp.writeFile(script, createProcessScript([{ cmd: `ping -n ${marker} 127.0.0.1`, suspended: 'after-start' }], true));
    const m = manager(backend);
    try {
      const { rec, type, info } = await open(m, { shell: 'cmd' });
      type(`powershell -NoProfile -ExecutionPolicy Bypass -File "${script}"`); // stays: waits for a line
      const pid = Number((await rec.waitText(/created-0=(-?\d+)/, 40_000))[1]);
      expect(pid, 'the ping could not be started and suspended').toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, ORPHAN_WINDOW_MS + 1500)); // older than the sweep's window
      expect(pidAlive(pid)).toBe(true);
      expect(await m.delete(info.id)).toBe(true);
      await waitFor(() => !pidAlive(pid), `the attached, suspended ping ${pid} gone after delete`, 15_000);
    } finally {
      for (const p of pidsWithCommandLine(`-n ${marker} 127.0.0.1`)) spawnSync('taskkill', ['/PID', String(p), '/F'], { stdio: 'ignore', windowsHide: true });
    }
  }, 90_000);

  // Closing a tab while its shell is still starting. Git Bash: node-pty starts Git's launcher (bin\bash.exe),
  // which starts the real bash (usr\bin\bash.exe); a kill in between left the real bash running, blocked on
  // the closed console and holding it open (found by the e2e leftover check). Linux: bash (its session).
  const STARTUP_SHELL: TerminalShellKind = WIN ? (DIALECTS.find((x) => x.kind === 'gitbash')?.kind ?? 'powershell') : 'bash';
  it('delete while the shell is still starting leaves nothing of it behind', async () => {
    const m = manager(backend);
    const shells: number[] = [];
    try {
      for (let i = 0; i < 10; i++) {
        const info = m.createSession({ shell: STARTUP_SHELL, cols: 80, rows: 24 });
        const session = m.get(info.id)!;
        shells.push(await waitFor(() => session.pid || null, 'the shell pid', 20_000));
        await new Promise((r) => setTimeout(r, (i * 173) % (WIN ? 1600 : 300))); // different moments of the start
        expect(await m.delete(info.id)).toBe(true);
      }
      let left: number[] = [];
      const until = Date.now() + 10_000;
      do left = shellChildren(shells);
      while (left.length && Date.now() < until);
      expect(left, `children of the deleted shells ${shells.join(', ')}`).toEqual([]);
    } finally {
      for (const p of shellChildren(shells)) {
        if (WIN) spawnSync('taskkill', ['/PID', String(p), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        else if (pidAlive(p)) process.kill(p, 'SIGKILL');
      }
    }
  }, WIN ? 180_000 : T);

  // Windows counterpart: no reaper there (the pseudo console closes with the server) — reaper.test.ts, cli.test.ts
  it.runIf(!WIN)('POSIX, `reaper` on (server.ts): started with the first session only, and gone after close()', async () => {
    const m = manager(backend, { reaper: true });
    expect(m.reaperPid).toBe(0);
    await open(m, { shell: 'sh' });
    const reaper = await waitFor(() => m.reaperPid || null, 'the reaper');
    expect(pidAlive(reaper)).toBe(true);
    await open(m, { shell: 'sh' });
    expect(m.reaperPid).toBe(reaper); // one per manager
    await m.close();
    await waitFor(() => !pidAlive(reaper), 'the reaper gone', 3000);
  }, T);

  it('the cap counts running sessions (409 beyond); an exited one frees its slot', async () => {
    const m = manager(backend, { maxSessions: 2 });
    const kind = WIN ? 'cmd' : 'sh';
    const a = await open(m, { shell: kind });
    await open(m, { shell: kind });
    let err: unknown;
    try {
      m.createSession({ shell: kind, cols: 80, rows: 24 });
    } catch (e) {
      err = e;
    }
    expect(isStoreError(err) && err.status).toBe(409);
    expect((err as Error).message).toMatch(/at most 2/);
    a.type('exit 0');
    await a.rec.waitControl((c) => c.type === 'exit', 'exit');
    expect(m.createSession({ shell: kind, cols: 80, rows: 24 }).running).toBe(true);
    expect(m.list()).toHaveLength(3); // the exited one stays listed for its tab
  }, T);

  it('an exited session replays its output and the exit to a late client', async () => {
    const m = manager(backend);
    const d = DIALECTS[0];
    const { rec, type, session } = await open(m, { shell: d.kind });
    type(d.echo42);
    await rec.waitText(/hi_42/);
    type('exit 3');
    await rec.waitControl((c) => c.type === 'exit', 'exit');
    const late = new Recorder();
    session.attach(late);
    expect(late.text()).toContain('hi_42');
    expect(late.controls()).toEqual([
      { type: 'replay', phase: 'start' },
      { type: 'replay', phase: 'end' },
      { type: 'exit', code: 3, signal: null },
    ]);
  }, T);

  it.runIf(!WIN)('POSIX: `yes | head` ends normally (the shell does not inherit an ignored SIGPIPE)', async () => {
    const m = manager(backend);
    const { rec, type } = await open(m, { shell: 'sh' });
    type('yes | head -n 2 >/dev/null; echo pipe_rc=$?_$((1+1)) 2>&1');
    await rec.waitText(/pipe_rc=0_2/);
    expect(rec.plain()).not.toMatch(/Broken pipe/i);
  }, T);

  it.runIf(!WIN)('POSIX: Ctrl+C reaches the foreground program, not the server', async () => {
    const m = manager(backend);
    const { rec, type, session } = await open(m, { shell: 'sh' });
    type('sleep 30; echo after_$((2+3))');
    await new Promise((r) => setTimeout(r, 300));
    session.input(Buffer.from([0x03]));
    type('echo alive_$((3+4))');
    await rec.waitText(/alive_7/);
    expect(session.running).toBe(true);
  }, T);
});

describe('TerminalManager without a backend / with bad input', () => {
  it('unavailable → 503 with the reason', () => {
    const m = manager(null);
    let err: unknown;
    try {
      m.createSession({ cols: 80, rows: 24 });
    } catch (e) {
      err = e;
    }
    expect(isStoreError(err) && err.status).toBe(503);
    expect((err as Error).message).toContain('no backend (test)');
    expect(m.availability).toEqual({ available: false, reason: 'no backend (test)' });
    expect(m.list()).toEqual([]);
  });

  it.each([
    ['cols 0', { cols: 0, rows: 24 }],
    ['cols 1001', { cols: 1001, rows: 24 }],
    ['rows 1.5', { cols: 80, rows: 1.5 }],
    ['cols as text', { cols: '80', rows: 24 }],
    ['rows missing', { cols: 80 }],
    ['NaN', { cols: Number.NaN, rows: 24 }],
    ['negative', { cols: -5, rows: 24 }],
  ])('invalid size (%s) → 400', (_label, size) => {
    const m = manager(fakeBackend().backend);
    let err: unknown;
    try {
      m.createSession(size as unknown as CreateSessionOptions);
    } catch (e) {
      err = e;
    }
    expect(isStoreError(err) && err.status).toBe(400);
  });

  it('the limits 1 and 1000 are accepted', () => {
    const m = manager(fakeBackend().backend);
    expect(m.createSession({ cols: 1, rows: 1000 })).toMatchObject({ cols: 1, rows: 1000 });
  });

  it('an unknown or missing shell kind → 400 naming the available ones', () => {
    const m = manager(fakeBackend().backend);
    for (const shell of ['fish', WIN ? 'zsh' : 'cmd']) {
      let err: unknown;
      try {
        m.createSession({ cols: 80, rows: 24, shell: shell as TerminalShellKind });
      } catch (e) {
        err = e;
      }
      expect(isStoreError(err) && err.status, shell).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// fake backend: deterministic rules (flow control, prompt timing, pruning)
// ---------------------------------------------------------------------------

class FakePty implements PtyProcess {
  pid = 0;
  consoleProcesses?: () => Promise<number[]>;
  written: string[] = [];
  paused = false;
  killed: string[] = [];
  sizes: [number, number][] = [];
  private data: ((d: Buffer) => void)[] = [];
  private exit: ((e: PtyExit) => void)[] = [];
  onData(cb: (d: Buffer) => void) {
    this.data.push(cb);
  }
  onExit(cb: (e: PtyExit) => void) {
    this.exit.push(cb);
  }
  write(d: Buffer | string) {
    this.written.push(d.toString());
  }
  resize(c: number, r: number) {
    this.sizes.push([c, r]);
  }
  kill(sig?: string) {
    this.killed.push(sig ?? 'default');
    queueMicrotask(() => this.end({ exitCode: null, signal: 'SIGHUP' }));
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  emit(s: string | Buffer) {
    for (const cb of this.data) cb(typeof s === 'string' ? Buffer.from(s) : s);
  }
  end(e: PtyExit) {
    for (const cb of this.exit) cb(e);
    this.exit = [];
  }
}

function fakeBackend() {
  const ptys: FakePty[] = [];
  const spawns: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string }[] = [];
  const backend: PtyBackend = {
    name: 'fake',
    spawn(file, args, opts) {
      spawns.push({ file, args, env: opts.env, cwd: opts.cwd });
      const p = new FakePty();
      ptys.push(p);
      return p;
    },
  };
  return { backend, ptys, spawns };
}

describe('fake backend — rules', () => {
  afterEach(() => vi.useRealTimers());

  it('spawns the resolved shell in the project root with the halugraph environment', () => {
    const f = fakeBackend();
    const m = manager(f.backend, { platform: 'linux', shellSystem: { platform: 'linux', env: { SHELL: '/bin/zsh', PATH: '/bin' }, exists: (p) => ['/bin/zsh', '/bin/sh'].includes(p) } });
    const info = m.createSession({ cols: 80, rows: 24 });
    expect(info).toMatchObject({ shell: 'zsh', title: 'zsh', kind: 'shell', running: true, cols: 80, rows: 24 });
    expect(info.id).toMatch(/^t1-[0-9a-f]{6}$/);
    expect(f.spawns[0]).toMatchObject({ file: '/bin/zsh', args: ['-l'], cwd: root });
    expect(f.spawns[0].env).toMatchObject({ HALUGRAPH_URL: 'http://127.0.0.1:4747/', HALUGRAPH_ROOT: root, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'halugraph', HOME: home, HALUGRAPH_TERMINAL: info.id });
    expect(m.createSession({ cols: 80, rows: 24 }).id).toMatch(/^t2-/);
  });

  it("(tracked prompts) 'exited' names the session whose shell ended", async () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const exited: string[] = [];
    m.on('exited', (id: string) => exited.push(id));
    const a = m.createSession({ cols: 80, rows: 24 });
    m.createSession({ cols: 80, rows: 24 });
    f.ptys[0].end({ exitCode: 0, signal: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(exited).toEqual([a.id]);
  });

  it('(halugraph AI) CreateSessionOptions.ai → TerminalInfo.ai, kept after the exit and in the list; absent → no field', async () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const ai = m.createSession({ cols: 80, rows: 24, kind: 'agent', agent: 'opencode', title: 'OpenCode · halugraph AI', ai: 'halugraph' });
    expect(ai).toMatchObject({ kind: 'agent', agent: 'opencode', ai: 'halugraph', title: 'OpenCode · halugraph AI' });
    const own = m.createSession({ cols: 80, rows: 24, kind: 'agent', agent: 'opencode', title: 'OpenCode' });
    expect('ai' in own).toBe(false);
    expect('ai' in m.createSession({ cols: 80, rows: 24 })).toBe(false);
    f.ptys[0].end({ exitCode: 0, signal: null });
    await new Promise((r) => setTimeout(r, 0));
    const listed = m.list().find((t) => t.id === ai.id)!;
    expect(listed).toMatchObject({ running: false, exitCode: 0, ai: 'halugraph' });
    expect(m.get(ai.id)!.info().ai).toBe('halugraph');
  });

  it('(halugraph AI) defaultShellKind(): the kind a session without a shell would run; null when this system has none', () => {
    const zsh = manager(fakeBackend().backend, { platform: 'linux', shellSystem: { platform: 'linux', env: { SHELL: '/bin/zsh', PATH: '/bin' }, exists: (p) => ['/bin/zsh', '/bin/sh'].includes(p) } });
    expect(zsh.defaultShellKind()).toBe('zsh');
    const none = manager(fakeBackend().backend, { platform: 'linux', shellSystem: { platform: 'linux', env: { PATH: '' }, exists: () => false } });
    expect(none.defaultShellKind()).toBeNull();
    const pwsh = manager(fakeBackend().backend, {
      platform: 'win32',
      shellSystem: { platform: 'win32', env: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' }, exists: (p) => /powershell\.exe$/i.test(p) },
    });
    expect(pwsh.defaultShellKind()).toBe('powershell');
  });

  it('the initial command waits for the prompt: typed after 200 ms of quiet following output', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const m = manager(f.backend);
    m.createSession({ cols: 80, rows: 24, initialCommand: 'claude "Read AGENTS.md and strictly follow it."' });
    const p = f.ptys[0];
    await vi.advanceTimersByTimeAsync(1000);
    expect(p.written).toEqual([]); // no output yet: still waiting for the prompt
    p.emit('Welcome\r\n');
    await vi.advanceTimersByTimeAsync(150);
    p.emit('$ ');
    await vi.advanceTimersByTimeAsync(150);
    expect(p.written).toEqual([]);
    await vi.advanceTimersByTimeAsync(60);
    expect(p.written).toEqual(['claude "Read AGENTS.md and strictly follow it."\r']);
    p.emit('more output');
    await vi.advanceTimersByTimeAsync(5000);
    expect(p.written).toHaveLength(1); // typed once
  });

  it('the initial command is typed after 4 s even when the shell prints nothing', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const m = manager(f.backend);
    m.createSession({ cols: 80, rows: 24, initialCommand: 'codex' });
    await vi.advanceTimersByTimeAsync(3999);
    expect(f.ptys[0].written).toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(f.ptys[0].written).toEqual(['codex\r']);
  });

  it('an empty initial command types nothing; a session that exits first never gets it', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const m = manager(f.backend);
    m.createSession({ cols: 80, rows: 24, initialCommand: () => '' });
    m.createSession({ cols: 80, rows: 24, initialCommand: 'late' });
    f.ptys[1].end({ exitCode: 1, signal: null });
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.ptys[0].written).toEqual([]);
    expect(f.ptys[1].written).toEqual([]);
  });

  it('flow control: a client with > 1 MiB unsent pauses the PTY until it drained below 256 KiB', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const m = manager(f.backend);
    const info = m.createSession({ cols: 80, rows: 24 });
    const s = m.get(info.id)!;
    const slow = new Recorder();
    const fast = new Recorder();
    s.attach(slow);
    s.attach(fast);
    slow.bufferedAmount = 2 * 1024 * 1024;
    f.ptys[0].emit('x');
    expect(f.ptys[0].paused).toBe(true);
    slow.bufferedAmount = 512 * 1024;
    await vi.advanceTimersByTimeAsync(100);
    expect(f.ptys[0].paused).toBe(true);
    slow.bufferedAmount = 100;
    await vi.advanceTimersByTimeAsync(30);
    expect(f.ptys[0].paused).toBe(false);
  });

  it('flow control: a client stuck for 15 s is dropped (terminated) and the PTY resumes', async () => {
    vi.useFakeTimers();
    const f = fakeBackend();
    const m = manager(f.backend);
    const info = m.createSession({ cols: 80, rows: 24 });
    const s = m.get(info.id)!;
    const stuck = new Recorder();
    s.attach(stuck);
    stuck.bufferedAmount = 5 * 1024 * 1024;
    f.ptys[0].emit('x');
    expect(f.ptys[0].paused).toBe(true);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(stuck.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(stuck.terminated).toBe(true);
    expect(s.clientCount).toBe(0);
    expect(f.ptys[0].paused).toBe(false);
  });

  it('flow control: detaching the slow client resumes at once', () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    const slow = new Recorder();
    s.attach(slow);
    slow.bufferedAmount = 2 * 1024 * 1024;
    f.ptys[0].emit('x');
    expect(f.ptys[0].paused).toBe(true);
    s.detach(slow);
    expect(f.ptys[0].paused).toBe(false);
  });

  it('the replay keeps the last ~1 MiB (configurable) and never starts mid-character', () => {
    const f = fakeBackend();
    const m = manager(f.backend, { replayBytes: 10 });
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    f.ptys[0].emit('0123456789');
    f.ptys[0].emit(Buffer.from('😀ab'));
    const r = new Recorder();
    s.attach(r);
    expect(r.text()).toBe('6789😀ab');
  });

  it('a character split across PTY reads is sent whole', () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    const r = new Recorder();
    s.attach(r);
    const smile = Buffer.from('😀');
    f.ptys[0].emit(smile.subarray(0, 1));
    f.ptys[0].emit(smile.subarray(1, 3));
    expect(r.binary).toHaveLength(0);
    f.ptys[0].emit(smile.subarray(3));
    expect(r.binary.map((b) => b.toString())).toEqual(['😀']);
  });

  it('titles: OSC 0 / 2 change the title (control message + change event); the same title again is quiet', () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const changes = vi.fn();
    m.on('change', changes);
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    const r = new Recorder();
    s.attach(r);
    changes.mockClear();
    f.ptys[0].emit('\x1b]0;first\x07');
    f.ptys[0].emit('\x1b]2;first\x07');
    f.ptys[0].emit('\x1b]2;sec');
    f.ptys[0].emit('ond\x1b\\');
    expect(r.controls().filter((c) => c.type === 'title')).toEqual([
      { type: 'title', title: 'first' },
      { type: 'title', title: 'second' },
    ]);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(s.info().title).toBe('second');
  });

  it('resize reaches the PTY once per distinct size and emits a change', () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    const changes = vi.fn();
    m.on('change', changes);
    s.control('{"type":"resize","cols":80,"rows":24}');
    s.control('{"type":"resize","cols":100,"rows":24}');
    s.control('{"type":"resize","cols":100,"rows":24}');
    s.control('{"type":"resize","cols":1001,"rows":24}');
    s.control('{"type":"resize","cols":"100","rows":"30"}');
    s.control('{"type":"title","title":"clients cannot set it"}');
    s.control('null');
    s.control('[1,2]');
    expect(f.ptys[0].sizes).toEqual([[100, 24]]);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('exited sessions are kept for their tabs, at most 16 (the oldest dropped)', async () => {
    const f = fakeBackend();
    const m = manager(f.backend, { maxSessions: 100 });
    for (let i = 0; i < MAX_EXITED_SESSIONS + 3; i++) m.createSession({ cols: 80, rows: 24 });
    const first = m.list()[0].id;
    for (const p of f.ptys) p.end({ exitCode: 0, signal: null });
    await new Promise((r) => setTimeout(r, 0));
    expect(m.list()).toHaveLength(MAX_EXITED_SESSIONS);
    expect(m.get(first)).toBeUndefined();
  });

  it('several deletes of one session share one kill (both answer true); a later one false', async () => {
    const f = fakeBackend();
    const m = manager(f.backend, { platform: 'win32' });
    const id = m.createSession({ cols: 80, rows: 24 }).id;
    expect(await Promise.all([m.delete(id), m.delete(id)])).toEqual([true, true]);
    expect(await m.delete(id)).toBe(false);
    expect(f.ptys[0].killed).toEqual(['default']);
  });

  it('Windows: after a delete the orphan sweep runs in the background — the kill window, this process, the consoles still in use', async () => {
    const f = fakeBackend();
    const calls: OrphanSweep[] = [];
    let finish!: () => void;
    const m = manager(f.backend, { platform: 'win32', sweepOrphans: (o) => (calls.push(o), new Promise<void>((r) => (finish = r))) });
    const created = m.createSession({ cols: 80, rows: 24 });
    const a = created.id;
    m.createSession({ cols: 80, rows: 24 });
    f.ptys[0].pid = 4242;
    const t0 = Date.now();
    expect(await m.delete(a)).toBe(true); // resolves while the sweep still runs
    await waitFor(() => calls.length === 1, 'the sweep');
    expect(calls[0].ownerPid).toBe(process.pid);
    expect(calls[0].consolesInUse).toBe(1); // the other session
    // the killed shell: its children are found by parent pid (started after it; a margin for the clock)
    expect(calls[0].roots).toEqual([{ pid: 4242, since: Date.parse(created.createdAt) - ORPHAN_WINDOW_MS }]);
    expect(calls[0].since).toBeLessThanOrEqual(t0 - ORPHAN_WINDOW_MS + 5);
    expect(calls[0].since).toBeGreaterThanOrEqual(t0 - ORPHAN_WINDOW_MS - 1000);
    finish();
  });

  it('Windows: deletes during a sweep share ONE more sweep from the earliest kill; an exited shell needs none', async () => {
    const f = fakeBackend();
    const calls: OrphanSweep[] = [];
    const finishers: (() => void)[] = [];
    const m = manager(f.backend, { platform: 'win32', sweepOrphans: (o) => (calls.push(o), new Promise<void>((r) => finishers.push(r))) });
    const ids = [0, 1, 2, 3].map(() => m.createSession({ cols: 80, rows: 24 }).id);
    f.ptys.forEach((p, i) => (p.pid = 100 + i));
    await m.delete(ids[0]);
    await waitFor(() => calls.length === 1, 'the first sweep');
    const before = Date.now();
    await Promise.all([m.delete(ids[1]), m.delete(ids[2])]);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(1); // queued behind the running one
    finishers[0]();
    await waitFor(() => calls.length === 2, 'the queued sweep');
    expect(calls[1].since).toBeLessThanOrEqual(before - ORPHAN_WINDOW_MS + 50);
    expect(calls[1].consolesInUse).toBe(1);
    expect(calls[0].roots!.map((r) => r.pid)).toEqual([100]);
    expect(calls[1].roots!.map((r) => r.pid).sort()).toEqual([101, 102]); // both queued kills
    finishers[1]();
    f.ptys[3].end({ exitCode: 0, signal: null }); // exited on its own: nothing was killed
    await m.delete(ids[3]);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(2);
  });

  it('Windows: close() waits for the sweep — at most until 2.8 s after it began; POSIX: no sweep', async () => {
    const f = fakeBackend();
    let swept = false;
    const m = manager(f.backend, { platform: 'win32', sweepOrphans: () => new Promise<void>((r) => setTimeout(() => ((swept = true), r()), 100)) });
    m.createSession({ cols: 80, rows: 24 });
    await m.close();
    expect(swept).toBe(true);
    vi.useFakeTimers(); // the bound, not the machine's speed
    const hung = manager(f.backend, { platform: 'win32', sweepOrphans: () => new Promise<void>(() => undefined) });
    hung.createSession({ cols: 80, rows: 24 });
    let closed = false;
    const closing = hung.close().then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(2700);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(closed).toBe(true);
    await closing;
    vi.useRealTimers();
    const idle = manager(f.backend, { platform: 'win32', sweepOrphans: () => Promise.reject(new Error('never called')) });
    const t1 = Date.now();
    await idle.close(); // nothing ran: no sweep, no wait
    expect(Date.now() - t1).toBeLessThan(200);
    const posix = new TerminalManager({ root, url: () => '', backend: f.backend, availability: { available: true, backend: 'fake' }, env: testEnv, platform: 'linux' });
    managers.push(posix);
    const pid = posix.createSession({ cols: 80, rows: 24 }).id;
    f.ptys[f.ptys.length - 1].pid = 0; // (no real process: the POSIX kill falls back to the pty's hangup)
    const t2 = Date.now();
    await posix.delete(pid);
    await posix.close();
    expect(Date.now() - t2).toBeLessThan(2500); // the default POSIX path has no sweep to wait for
  }, 10_000);

  it('Windows: the kill ends the shell\'s tree and every process attached to the console FIRST, then closes it; they become sweep roots', async () => {
    const f = fakeBackend();
    const calls: OrphanSweep[] = [];
    const order: string[] = [];
    const m = manager(f.backend, { platform: 'win32', sweepOrphans: async (o) => void calls.push(o), treeKill: async (pid) => void order.push(`tree ${pid}`) });
    const created = m.createSession({ cols: 80, rows: 24 });
    const p = f.ptys[0];
    p.pid = 4242;
    const terminated: number[] = [];
    p.consoleProcesses = async () => (order.push('list'), [4242, 5151, process.pid, 0]);
    const origKill = p.kill.bind(p);
    p.kill = (sig?: string) => (order.push('close'), origKill(sig));
    const realKill = process.kill.bind(process);
    // records the terminations (no signal: TerminateProcess); liveness probes (signal 0) go through
    const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => (sig === 0 ? realKill(pid, 0) : (order.push(`terminate ${pid}`), terminated.push(pid), true))) as typeof process.kill);
    try {
      expect(await m.delete(created.id)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    // the list while the shell lives (the helper attaches through it), the shell's tree (taskkill /T: the
    // parent chain is still intact), what is left of the list (never this process, never pid 0) — all
    // before the console closes
    expect(order).toEqual(['list', 'tree 4242', 'terminate 4242', 'terminate 5151', 'close']);
    await waitFor(() => calls.length === 1, 'the sweep');
    expect(calls[0].roots!.map((r) => r.pid).sort()).toEqual([4242, 5151]);
  });

  it('Windows: the sweep may look for suspended programs only inside a killed Git Bash\'s installation', async () => {
    const f = fakeBackend();
    const calls: OrphanSweep[] = [];
    const bash = 'D:\\Tools\\Git\\bin\\bash.exe';
    const sys = { platform: 'win32' as const, env: { ProgramFiles: 'D:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: '' }, exists: (p: string) => p === bash || /cmd\.exe$/i.test(p) };
    const m = manager(f.backend, { platform: 'win32', shellSystem: sys, sweepOrphans: async (o) => void calls.push(o) });
    const git = m.createSession({ shell: 'gitbash', cols: 80, rows: 24 });
    await m.delete(git.id);
    await waitFor(() => calls.length === 1, 'the first sweep');
    expect(calls[0].images).toEqual(['D:\\Tools\\Git']);
    const cmd = m.createSession({ shell: 'cmd', cols: 80, rows: 24 });
    await m.delete(cmd.id);
    await waitFor(() => calls.length === 2, 'the second sweep');
    expect(calls[1].images).toEqual([]); // cmd starts nothing suspended: no suspended pass
  });

  it('(OpenCode) Windows: a terminal tells OpenCode where Git Bash is, found with the injected shell system (the same lookup as the shells)', () => {
    const f = fakeBackend();
    const bash = 'D:\\Tools\\Git\\bin\\bash.exe';
    const winEnv = { ProgramFiles: 'D:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: '' };
    const sys = { platform: 'win32' as const, env: winEnv, exists: (p: string) => p === bash || /cmd\.exe$/i.test(p) };
    // only the simulated machine's variables (on real Windows the developer's own `ProgramFiles` — in whatever
    // letter case — would point the lookup at the real Git; the fake backend starts nothing)
    const m = manager(f.backend, { platform: 'win32', shellSystem: sys, env: () => ({ ...winEnv }) });
    m.createSession({ shell: 'cmd', cols: 80, rows: 24 });
    expect(f.spawns[0].env.OPENCODE_GIT_BASH_PATH).toBe(bash);
    // no Git Bash in that system: nothing set (never one of the real machine's)
    const g = fakeBackend();
    const none = manager(g.backend, { platform: 'win32', shellSystem: { ...sys, exists: (p: string) => /cmd\.exe$/i.test(p) }, env: () => ({ ...winEnv }) });
    none.createSession({ shell: 'cmd', cols: 80, rows: 24 });
    expect(g.spawns[0].env).not.toHaveProperty('OPENCODE_GIT_BASH_PATH');
  });

  it('Windows: the kill is done once the shell\'s process is gone — it never waits for node-pty\'s late exit event (~1 s after, measured)', async () => {
    const f = fakeBackend();
    const m = manager(f.backend, { platform: 'win32' });
    const created = m.createSession({ cols: 80, rows: 24 });
    const p = f.ptys[0];
    p.pid = 2 ** 30; // no such process: "gone"
    p.kill = (sig?: string) => void p.killed.push(sig ?? 'default'); // the exit event never comes
    vi.useFakeTimers();
    let deleted: boolean | null = null;
    const deleting = m.delete(created.id).then((v) => (deleted = v));
    await vi.advanceTimersByTimeAsync(200);
    expect(deleted).toBe(true);
    expect(p.killed).toEqual(['default']);
    await deleting;
  });

  it('a session being killed takes no more input and reports none pending (else a flooding client paused its socket again and the close handshake waited 30 s — measured)', async () => {
    const f = fakeBackend();
    const m = manager(f.backend, { platform: 'win32' });
    const created = m.createSession({ cols: 80, rows: 24 });
    const session = m.get(created.id)!;
    const p = f.ptys[0] as FakePty & { pendingInput?: number };
    p.pid = 2 ** 30; // gone at once
    p.kill = (sig?: string) => void p.killed.push(sig ?? 'default'); // node-pty's exit event comes late
    Object.defineProperty(p, 'pendingInput', { value: 5 * 1024 * 1024, configurable: true });
    expect(session.pendingInput).toBe(5 * 1024 * 1024);
    const deleting = m.delete(created.id);
    session.input(Buffer.from('during'));
    expect(session.pendingInput).toBe(0);
    await deleting;
    expect(session.running).toBe(true); // the exit event has not come yet
    session.input(Buffer.from('after'));
    expect(p.written).toEqual([]);
    expect(session.pendingInput).toBe(0);
  });

  it('Windows: a shell pid that is still alive (or reused) keeps the kill waiting for the exit, then taskkill', async () => {
    const f = fakeBackend();
    const trees: number[] = [];
    const m = manager(f.backend, { platform: 'win32', treeKill: async (pid) => void trees.push(pid) });
    const created = m.createSession({ cols: 80, rows: 24 });
    const p = f.ptys[0];
    p.pid = process.pid; // alive
    p.kill = (sig?: string) => void p.killed.push(sig ?? 'default');
    vi.useFakeTimers();
    let deleted: boolean | null = null;
    const deleting = m.delete(created.id).then((v) => (deleted = v));
    await vi.advanceTimersByTimeAsync(1000);
    expect(deleted).toBe(null); // still waiting: the process lives
    await vi.advanceTimersByTimeAsync(300); // past the 1.2 s grace: taskkill of the tree, then the budget
    expect(trees).toEqual([process.pid, process.pid]); // before the close, and the fallback after the grace
    await vi.advanceTimersByTimeAsync(2000);
    expect(deleted).toBe(true);
    await deleting;
  });

  it('Windows: a console list that never answers delays the kill by at most 1 s', async () => {
    const f = fakeBackend();
    const m = manager(f.backend, { platform: 'win32' });
    const created = m.createSession({ cols: 80, rows: 24 });
    f.ptys[0].consoleProcesses = () => new Promise<number[]>(() => undefined);
    vi.useFakeTimers(); // the bound, not the machine's speed
    let deleted: boolean | null = null;
    const deleting = m.delete(created.id).then((v) => (deleted = v));
    await vi.advanceTimersByTimeAsync(900);
    expect(deleted).toBe(null); // still waiting for the list
    expect(f.ptys[0].killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(deleted).toBe(true); // gave up on the list, closed the console
    expect(f.ptys[0].killed).toEqual(['default']);
    await deleting;
  });

  it('a client whose send throws is dropped', () => {
    const f = fakeBackend();
    const m = manager(f.backend);
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    const bad = new Recorder();
    s.attach(bad);
    bad.send = () => {
      throw new Error('socket gone');
    };
    f.ptys[0].emit('x');
    expect(s.clientCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// *(M7)* lastIoAt (spec §11.2, §13.4): terminal input / output for the cloud's idle rule
// ---------------------------------------------------------------------------

describe('lastIoAt (M7)', () => {
  const T0 = Date.UTC(2026, 9, 1, 9, 0, 0);

  it('unset until input or output; then stamped at most every 10 s (≤ 10 s stale)', () => {
    let now = T0;
    const f = fakeBackend();
    const m = manager(f.backend, { now: () => now });
    const id = m.createSession({ cols: 80, rows: 24 }).id;
    const s = m.get(id)!;
    expect(m.list()[0].lastIoAt).toBeUndefined();
    expect(m.lastIoAt()).toBeNull();
    f.ptys[0].emit('prompt$ ');
    expect(m.list()[0].lastIoAt).toBe('2026-10-01T09:00:00.000Z');
    expect(m.lastIoAt()).toBe('2026-10-01T09:00:00.000Z');
    now = T0 + 9_999;
    s.input('ls\r');
    f.ptys[0].emit('a.txt\r\n');
    expect(m.list()[0].lastIoAt).toBe('2026-10-01T09:00:00.000Z'); // throttled
    now = T0 + 10_000;
    s.input('x');
    expect(m.list()[0].lastIoAt).toBe('2026-10-01T09:00:10.000Z');
    expect(m.lastIoAt()).toBe('2026-10-01T09:00:10.000Z');
  });

  it('input alone counts; an empty write does not', () => {
    let now = T0;
    const f = fakeBackend();
    const m = manager(f.backend, { now: () => now });
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    s.input('');
    expect(m.lastIoAt()).toBeNull();
    now += 1;
    s.input(Buffer.from('q'));
    expect(m.lastIoAt()).toBe(new Date(T0 + 1).toISOString());
  });

  it('a change of lastIoAt alone never emits "change" (no state broadcast)', () => {
    let now = T0;
    const f = fakeBackend();
    const m = manager(f.backend, { now: () => now });
    const s = m.get(m.createSession({ cols: 80, rows: 24 }).id)!;
    let changes = 0;
    m.on('change', () => changes++);
    for (let i = 0; i < 50; i++) {
      now += 11_000;
      f.ptys[0].emit(`line ${i}\r\n`);
      s.input('k');
    }
    expect(changes).toBe(0);
    expect(m.list()[0].lastIoAt).toBe(new Date(now).toISOString());
  });

  it('the manager keeps the newest over every session, also after one was deleted', async () => {
    let now = T0;
    const f = fakeBackend();
    const m = manager(f.backend, { now: () => now });
    const a = m.createSession({ cols: 80, rows: 24 }).id;
    m.createSession({ cols: 80, rows: 24 });
    f.ptys[0].emit('a');
    now = T0 + 30_000;
    f.ptys[1].emit('b');
    expect(m.lastIoAt()).toBe(new Date(T0 + 30_000).toISOString());
    now = T0 + 60_000;
    f.ptys[0].emit('c');
    await m.delete(a);
    expect(m.lastIoAt()).toBe(new Date(T0 + 60_000).toISOString());
  });
});

describe('(auto start, spec §13.4) a session that started by itself', () => {
  const T0 = Date.UTC(2026, 11, 30, 9, 0, 0);
  const iso = (ms: number) => new Date(ms).toISOString();
  function started() {
    const clock = { now: T0 };
    const f = fakeBackend();
    const m = manager(f.backend, { now: () => clock.now });
    const id = m.createSession({ cols: 80, rows: 24, kind: 'agent', agent: 'opencode', ai: 'halugraph', auto: true }).id;
    return { clock, f, m, s: m.get(id)! };
  }

  it('says so, and its redrawing keeps nothing awake until somebody uses it', () => {
    const { clock, f, m, s } = started();
    expect(s.info().auto).toBe(true);
    for (let i = 0; i < 5; i++) {
      clock.now += 20_000;
      f.ptys[0].emit('\x1b[2Jframe');
    }
    s.input('\x1b[?62;c');
    expect([m.lastIoAt(), m.autoUnused()]).toEqual([null, true]);
    expect(m.list()[0].lastIoAt).toBe(iso(clock.now));
    s.input('h');
    expect([m.lastIoAt(), m.autoUnused()]).toEqual([iso(clock.now), false]);
    clock.now += 20_000;
    f.ptys[0].emit('frame');
    expect(m.lastIoAt()).toBe(iso(clock.now));
  });

  it('says once when somebody uses it', () => {
    const { m, s } = started();
    const used = vi.fn();
    m.on('used', used);
    s.input('\x1b[I');
    expect(used).not.toHaveBeenCalled();
    s.input('h');
    s.input('i');
    m.autoUsed();
    expect(used).toHaveBeenCalledOnce();
  });

  it('something for the agent is use too', () => {
    const { clock, f, m } = started();
    f.ptys[0].emit('frame');
    m.autoUsed();
    clock.now += 1;
    f.ptys[0].emit('frame');
    expect([m.lastIoAt(), m.autoUnused()]).toEqual([iso(clock.now), false]);
  });

  it('a session started by hand counts from its first byte', () => {
    const f = fakeBackend();
    const m = manager(f.backend, { now: () => T0 });
    m.createSession({ cols: 80, rows: 24, kind: 'agent', agent: 'opencode', ai: 'halugraph' });
    expect(m.list()[0].auto).toBeUndefined();
    f.ptys[0].emit('x');
    expect([m.lastIoAt(), m.autoUnused()]).toEqual([iso(T0), false]);
  });

  it.each([
    ['\x1b[?62;4;22c', true],
    ['\x1b[>0;276;0c\x1b[12;40R', true],
    ['\x1b[?2026;2$y', true],
    ['\x1b[?1u', true],
    ['\x1b[I', true],
    ['\x1b]11;rgb:1e1e/1e1e/1e1e\x07\x1b]10;rgb:ffff/ffff/ffff\x1b\\', true],
    ['\x1bP>|xterm.js(6.0.0)\x1b\\', true],
    ['a', false],
    ['\r', false],
    ['\x1b', false],
    ['\x1b[A', false],
    ['\x1b[Ihello', false],
    ['\x1b[200~pasted\x1b[201~', false],
    ['\x1b[<0;5;5M', false],
    ['', false],
  ])('%j is the terminal\'s own answer: %s', (data, own) => {
    expect(isTerminalReply(data)).toBe(own);
    expect(isTerminalReply(Buffer.from(data))).toBe(own);
  });
});
