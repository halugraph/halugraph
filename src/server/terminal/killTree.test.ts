/**
 * Process-tree helpers (killTree.ts): parsing, membership (session, group, descendants), the real
 * process table on this machine, and the Windows orphan sweep (what it ends — and everything it must not).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProcesses, parseProcStat, parsePsOutput, pidAlive, signalAll, suspendedOrphanScript, sweepSuspendedOrphans, taskkillTree, treeMembers } from './killTree';
import { createProcessScript, waitFor } from './testTerminal';

const WIN = process.platform === 'win32';

describe('parseProcStat', () => {
  it('reads pid, ppid, pgid, sid — also with spaces and parentheses in the command name', () => {
    expect(parseProcStat('123 (bash) S 1 123 123 34816 123 4194560 …')).toEqual({ pid: 123, ppid: 1, pgid: 123, sid: 123 });
    expect(parseProcStat('77 (my (weird) prog) R 5 6 7 0 -1')).toEqual({ pid: 77, ppid: 5, pgid: 6, sid: 7 });
  });
  it('garbage → null', () => {
    expect(parseProcStat('')).toBeNull();
    expect(parseProcStat('12 no parens')).toBeNull();
    expect(parseProcStat('12 (x) S a b c')).toBeNull();
  });
});

describe('parsePsOutput', () => {
  it('pid ppid pgid lines; sid unknown', () => {
    expect(parsePsOutput('  1     0     1\n 50    1   50\n\nbad line\n')).toEqual([
      { pid: 1, ppid: 0, pgid: 1, sid: -1 },
      { pid: 50, ppid: 1, pgid: 50, sid: -1 },
    ]);
  });
});

describe('treeMembers', () => {
  const procs = [
    { pid: 1, ppid: 0, pgid: 1, sid: 1 },
    { pid: 100, ppid: 1, pgid: 100, sid: 100 }, // the shell (session leader)
    { pid: 101, ppid: 100, pgid: 101, sid: 100 }, // a job in its own group
    { pid: 102, ppid: 101, pgid: 101, sid: 100 },
    { pid: 103, ppid: 1, pgid: 101, sid: 100 }, // re-parented, still in the session
    { pid: 104, ppid: 102, pgid: 104, sid: 104 }, // left the session (setsid) — a descendant
    { pid: 105, ppid: 104, pgid: 104, sid: 104 },
    { pid: 200, ppid: 1, pgid: 200, sid: 200 }, // unrelated
    { pid: 201, ppid: 1, pgid: 100, sid: -1 }, // in the shell's group (macOS: no sid)
  ];
  it('session members, group members and descendants — nothing else, root first', () => {
    const m = treeMembers(100, procs);
    expect(m[0]).toBe(100);
    expect(m.sort((a, b) => a - b)).toEqual([100, 101, 102, 103, 104, 105, 201]);
  });
  it('never pid 1, even when it is a "child" by the table', () => {
    expect(treeMembers(0, [{ pid: 1, ppid: 0, pgid: 1, sid: 1 }])).toEqual([0]);
  });
  it('a cycle in a broken table terminates', () => {
    expect(treeMembers(5, [
      { pid: 5, ppid: 6, pgid: 5, sid: 5 },
      { pid: 6, ppid: 5, pgid: 6, sid: 6 },
    ]).sort()).toEqual([5, 6]);
  });
});

describe('the real process table', () => {
  it.runIf(!WIN)('POSIX: lists this process with its parent', async () => {
    const procs = await listProcesses();
    const me = procs.find((p) => p.pid === process.pid);
    expect(me?.ppid).toBe(process.ppid);
  });

  it('Windows: the listing is empty (node-pty ends the console tree; taskkill is the fallback)', async () => {
    expect(await listProcesses('win32')).toEqual([]);
  });

  it('a missing /proc → empty (never throws)', async () => {
    expect(await listProcesses('linux', path.join(os.tmpdir(), 'hlg-no-such-proc'))).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('Linux: signalAll ends a detached process group (group and member pids)', async () => {
    const child = spawn('sh', ['-c', 'sleep 30 & sleep 30'], { detached: true, stdio: 'ignore' });
    const pid = child.pid!;
    await new Promise((r) => setTimeout(r, 200));
    const tree = treeMembers(pid, await listProcesses());
    expect(tree.length).toBeGreaterThanOrEqual(3);
    signalAll(tree, 'SIGKILL', pid);
    await waitFor(() => tree.every((p) => !pidAlive(p) || isZombieOf(p)), 'the group gone', 5000);
  });

  it('taskkillTree of a bad pid resolves at once', async () => {
    await taskkillTree(0);
    await taskkillTree(-3);
  });

  it.runIf(WIN)('Windows: taskkillTree ends a process and its children', async () => {
    const child = spawn('cmd.exe', ['/d', '/c', 'ping -n 60 127.0.0.1 >nul'], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => setTimeout(r, 500));
    await taskkillTree(child.pid!);
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'cmd ended', 10_000);
  });

  it('pidAlive', () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(0)).toBe(false);
    expect(pidAlive(-1)).toBe(false);
    expect(pidAlive(1.5)).toBe(false);
  });
});

/** A killed child of ours stays a zombie until node reaps it — counts as gone. */
function isZombieOf(pid: number): boolean {
  try {
    return /\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

describe('suspendedOrphanScript (Windows orphan sweep)', () => {
  it('the window start as a FILETIME, the owner and the gate as plain numbers', () => {
    const script = suspendedOrphanScript({ since: 0, ownerPid: 4242, consolesInUse: 3 });
    expect(script).toContain('[DateTime]::FromFileTimeUtc(116444736000000000)'); // 1970-01-01 in 100 ns since 1601
    expect(suspendedOrphanScript({ since: 1_700_000_000_123, ownerPid: 1, consolesInUse: 0 })).toContain('FromFileTimeUtc(133444736001230000)');
    expect(script).toContain('$_.ParentProcessId -eq 4242');
    expect(script).toContain('if ($consoles -le 3) { exit 0 }');
    // only processes whose every thread waits as Suspended, started in the window, with no older live parent
    expect(script).toMatch(/WaitReason -ne 'Suspended'/);
    expect(script).toMatch(/\$parent\.CreationDate -le \$p\.CreationDate/);
    expect(script).toContain('$roots = @{}');
    expect(script).not.toMatch(/\$roots\[\d/); // no roots given
  });

  it('images: the suspended pass only looks at programs inside these folders (quotes doubled; none → no suspended pass)', () => {
    const none = suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: 0 });
    expect(none).toContain('$images = @()');
    expect(none.indexOf('if ($images.Count -eq 0) { exit 0 }')).toBeLessThan(none.indexOf("WaitReason -ne 'Suspended'"));
    const script = suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: 0, images: ['C:\\Program Files\\Git', "D:\\it's $here\\"] });
    expect(script).toContain("$images = @('C:\\Program Files\\Git\\', 'D:\\it''s $here\\')");
    // the image of a process that never ran: its command line's first word (WMI has no ExecutablePath for it)
    expect(script).toContain('if (-not $exe)');
    for (const bad of ['relative\\dir', '\\\\server\\share', 'C:\\a\nb', '', 5 as unknown as string]) {
      expect(() => suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: 0, images: [bad] }), JSON.stringify(bad)).toThrow(/images/);
    }
  });

  it('roots: each killed shell with its start time; its children are ended with taskkill /T', () => {
    const script = suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: 0, roots: [{ pid: 4242, since: 0 }, { pid: 0, since: 5 }, { pid: 77, since: 1_700_000_000_123 }] });
    expect(script).toContain('$roots[4242] = [DateTime]::FromFileTimeUtc(116444736000000000)');
    expect(script).toContain('$roots[77] = [DateTime]::FromFileTimeUtc(133444736001230000)');
    expect(script).not.toContain('$roots[0]'); // an unknown pid names nothing
    expect(script).toContain('& taskkill.exe /PID $p.ProcessId /T /F');
    // the roots pass comes before the console gate (exact: it never needs the gate)
    expect(script.indexOf('$roots[[int]$p.ParentProcessId]')).toBeLessThan(script.indexOf('$consoles -le'));
  });

  it('refuses anything but whole numbers ≥ 0 (nothing else reaches the script)', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => suspendedOrphanScript({ since: bad, ownerPid: 1, consolesInUse: 0 })).toThrow(/since/);
      expect(() => suspendedOrphanScript({ since: 0, ownerPid: bad, consolesInUse: 0 })).toThrow(/ownerPid/);
      expect(() => suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: bad })).toThrow(/consolesInUse/);
    }
    expect(() => suspendedOrphanScript({ since: 0, ownerPid: '1; Stop-Computer' as unknown as number, consolesInUse: 0 })).toThrow();
    expect(() => suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: 0, roots: [{ pid: '1; x' as unknown as number, since: 0 }] })).toThrow(/roots\.pid/);
    expect(() => suspendedOrphanScript({ since: 0, ownerPid: 1, consolesInUse: 0, roots: [{ pid: 1, since: -5 }] })).toThrow(/roots\.since/);
  });

  it('a bad request resolves with nothing (never rejects)', async () => {
    expect(await sweepSuspendedOrphans({ since: -1, ownerPid: 1, consolesInUse: 0 })).toEqual([]);
  });

  // The positive case through a real pseudo console: sessions.test.ts 'delete ends a SUSPENDED program'.
  // POSIX has no such state (a stopped job is covered by the tree kill's SIGCONT + SIGKILL).
  it.runIf(WIN)('Windows: ends a suspended process whose creator is gone — never a running one, one with a live creator, one started before the window, or anything while the gate is shut; roots: the children of a gone shell', async () => {
    const tag = 5000 + (process.pid % 2000) * 2;
    // the full path: a process that never ran has no ExecutablePath in WMI — the sweep reads the command line
    const pingExe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE');
    const images = [path.dirname(pingExe)];
    const cmds = [`"${pingExe}" -n ${tag} 127.0.0.1`, `"${pingExe}" -n ${tag + 1} 127.0.0.1`];
    const early = { since: Date.now() - 2000 };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-sweep-'));
    const script = path.join(dir, 'create.ps1');
    fs.writeFileSync(script, createProcessScript([
      { cmd: cmds[0], suspended: true },
      { cmd: cmds[1], suspended: false },
    ], true));
    // the creator: waits for a line on stdin; its console host (conhost) is its child
    const creator = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    creator.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    const pids: number[] = [];
    try {
      await waitFor(() => /created-1=(-?\d+)/.test(out), `both created (${out})`, 30_000);
      pids.push(Number(/created-0=(-?\d+)/.exec(out)![1]), Number(/created-1=(-?\d+)/.exec(out)![1]));
      expect(pids.every((p) => p > 0), `CreateProcess failed: ${out}`).toBe(true);
      const [suspended, running] = pids;
      // the creator is alive: nothing is an orphan yet (not even as its child: the root is still running)
      expect(await sweepSuspendedOrphans({ since: early.since, ownerPid: creator.pid!, consolesInUse: 0, roots: [{ pid: creator.pid!, since: early.since }], images })).toEqual([]);
      expect(pidAlive(suspended)).toBe(true);
      creator.stdin!.end('\n');
      await waitFor(() => creator.exitCode !== null, 'the creator gone', 15_000);
      // the gate: as many consoles as sessions in use → nothing looked at
      expect(await sweepSuspendedOrphans({ since: early.since, ownerPid: creator.pid!, consolesInUse: 1, images })).toEqual([]);
      // started before the window → not ours; a root that started AFTER them is not their parent (a reused pid)
      expect(await sweepSuspendedOrphans({ since: Date.now() + 1000, ownerPid: creator.pid!, consolesInUse: 0, images })).toEqual([]);
      // another program's suspended process: its folder is not the killed shell's installation
      expect(await sweepSuspendedOrphans({ since: early.since, ownerPid: creator.pid!, consolesInUse: 0, images: [path.join(os.tmpdir(), 'not-its-folder')] })).toEqual([]);
      expect(await sweepSuspendedOrphans({ since: Date.now() + 1000, ownerPid: creator.pid!, consolesInUse: 1, roots: [{ pid: creator.pid!, since: Date.now() + 1000 }] })).toEqual([]);
      expect(pidAlive(suspended) && pidAlive(running)).toBe(true);
      // the orphan: suspended, creator gone, in the window, its console still held → ended; the running one stays
      const ended = await sweepSuspendedOrphans({ since: early.since, ownerPid: creator.pid!, consolesInUse: 0, images });
      expect(ended).toEqual([suspended]);
      await waitFor(() => !pidAlive(suspended), 'the suspended orphan gone', 5000);
      expect(pidAlive(running)).toBe(true);
      // the creator as a killed shell (a root): its running child is ended — exact, even with the gate shut
      // (the creator's own console host is its child too: this test started it with a console of its own)
      expect(await sweepSuspendedOrphans({ since: Date.now() + 1000, ownerPid: creator.pid!, consolesInUse: 1, roots: [{ pid: creator.pid!, since: early.since }] })).toContain(running);
      await waitFor(() => !pidAlive(running), 'the gone shell\'s child gone', 5000);
    } finally {
      creator.kill();
      for (const p of pids) if (p > 0) spawn('taskkill', ['/PID', String(p), '/F'], { stdio: 'ignore', windowsHide: true });
      await new Promise((r) => setTimeout(r, 500));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
