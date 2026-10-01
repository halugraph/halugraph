/**
 * The terminal reaper (reaper.ts): a detached helper that ends the registered terminal trees when the
 * server's pipe closes — however the server died. POSIX only; the Windows counterpart (ConPTY: the pseudo
 * console closes with the server, which ends every attached process) is proven by cli.test.ts "(M5) a
 * server killed hard …" on real Windows.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { pidAlive } from './killTree';
import { REAPER_SOURCE, startReaper, type Reaper } from './reaper';
import { pidsWithCommandLine, waitFor } from './testTerminal';

const WIN = process.platform === 'win32';
const spawned: ChildProcess[] = [];
const reapers: Reaper[] = [];
const markers: string[] = [];

afterEach(() => {
  for (const r of reapers.splice(0)) r.close();
  for (const c of spawned.splice(0)) {
    try {
      if (c.pid) process.kill(-c.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  for (const m of markers.splice(0)) for (const pid of pidsWithCommandLine(m)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
});

let seq = 0;
/** A session-leader shell (like a PTY shell: setsid) with background jobs that ignore SIGHUP. */
function fakeSession(): { leader: ChildProcess; marker: string } {
  const marker = `${20001 + (process.pid % 5000) * 4 + seq++}`;
  markers.push(`sleep ${marker}`);
  // job 1: ignores HUP (SIG_IGN survives exec); job 2: nohup + its own process group via a subshell
  // (the marker is in a variable: the leader's own command line must not contain "sleep <marker>")
  // `set -m`: job control like an interactive shell — each job in its OWN process group, so after the
  // leader died only the session id still ties them to it
  const script = `set -m; m=${marker}; (trap '' HUP; exec sleep $m) & (trap '' HUP TERM; exec sleep $m.5) & wait`;
  const leader = spawn('bash', ['-c', script], { detached: true, stdio: 'ignore' });
  spawned.push(leader);
  return { leader, marker };
}

describe.runIf(!WIN)('reaper (POSIX)', () => {
  it('ends every registered tree (session, group, descendants — also SIGHUP-ignoring ones) once the pipe closes', async () => {
    const { leader, marker } = fakeSession();
    await waitFor(() => pidsWithCommandLine(`sleep ${marker}`).length === 2, 'both children');
    const r = startReaper()!;
    reapers.push(r);
    r.add(leader.pid!);
    r.hangup(); // what the OS does when the server dies: the pipe closes
    await waitFor(() => pidsWithCommandLine(`sleep ${marker}`).length === 0 && !pidAlive(leader.pid!), 'the tree gone', 5000);
    await waitFor(() => !pidAlive(r.pid), 'the reaper gone', 3000);
  });

  it('ends the trees even after their shell died first (children re-parented; found by session id)', async () => {
    const { leader, marker } = fakeSession();
    await waitFor(() => pidsWithCommandLine(`sleep ${marker}`).length === 2, 'both children');
    const r = startReaper()!;
    reapers.push(r);
    r.add(leader.pid!);
    process.kill(leader.pid!, 'SIGKILL'); // the shell is gone, its SIGHUP-ignoring jobs stay
    await waitFor(() => !pidAlive(leader.pid!) || leader.exitCode !== null || leader.signalCode !== null, 'the shell gone');
    expect(pidsWithCommandLine(`sleep ${marker}`)).toHaveLength(2);
    r.hangup();
    // Linux finds them by session id; macOS (no session ids in ps) only by group / parent — best effort
    if (process.platform === 'linux') await waitFor(() => pidsWithCommandLine(`sleep ${marker}`).length === 0, 'the orphans gone', 5000);
  });

  it('leaves removed trees alone and exits at once when nothing is registered', async () => {
    const { leader, marker } = fakeSession();
    await waitFor(() => pidsWithCommandLine(`sleep ${marker}`).length === 2, 'both children');
    const r = startReaper()!;
    reapers.push(r);
    r.add(leader.pid!);
    r.remove(leader.pid!);
    const t0 = Date.now();
    r.hangup();
    await waitFor(() => !pidAlive(r.pid), 'the reaper gone', 3000);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(pidsWithCommandLine(`sleep ${marker}`)).toHaveLength(2);
    expect(pidAlive(leader.pid!)).toBe(true);
  });

  it('close() (a graceful shutdown) forgets everything and lets the reaper go; add/remove after it are no-ops', async () => {
    const { leader, marker } = fakeSession();
    await waitFor(() => pidsWithCommandLine(`sleep ${marker}`).length === 2, 'both children');
    const r = startReaper()!;
    r.add(leader.pid!);
    r.close();
    r.add(leader.pid!);
    r.remove(leader.pid!);
    await waitFor(() => !pidAlive(r.pid), 'the reaper gone', 3000);
    expect(pidsWithCommandLine(`sleep ${marker}`)).toHaveLength(2);
  });

  it('ignores garbage, pid 1, its own pid and non-numbers on the pipe', async () => {
    const r = startReaper()!;
    reapers.push(r);
    r.write('+1\n+0\n+-5\n+abc\nhello\n+\n' + `+${r.pid}\n` + `+${process.pid}x\n`);
    r.hangup();
    await waitFor(() => !pidAlive(r.pid), 'the reaper gone', 3000);
    expect(pidAlive(process.pid)).toBe(true);
  });

  it('is detached (its own session / group): a Ctrl+C or hangup of the server’s terminal never reaches it', async () => {
    const r = startReaper()!;
    reapers.push(r);
    await waitFor(() => r.pid > 0, 'its pid');
    if (process.platform === 'linux') {
      const fs = await import('node:fs');
      const stat = fs.readFileSync(`/proc/${r.pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      expect(Number(fields[3])).toBe(r.pid); // session id = its own pid
    }
    expect(REAPER_SOURCE).toMatch(/SIGINT/);
  });

  it('does not keep the server process alive', () => {
    // the child and its pipe are unref'd: a node process holding a reaper exits by itself
    const code = `const { startReaper } = await import(${JSON.stringify(new URL('./reaper.ts', import.meta.url).href)}); const r = startReaper(); r.add(999999); setTimeout(() => {}, 10);`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { stdio: 'ignore' });
    spawned.push(child);
    return new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the process holding a reaper did not exit')), 8000);
      child.on('exit', (c) => {
        clearTimeout(t);
        expect(c).toBe(0);
        resolve();
      });
    });
  });
});

describe.runIf(WIN)('reaper (Windows)', () => {
  it('is not needed there: startReaper() → null (ConPTY closes with the server; cli.test.ts proves it on real Windows)', () => {
    expect(startReaper()).toBeNull();
  });
});

describe('reaper platform choice', () => {
  it('startReaper({platform: "win32"}) → null on any OS', () => {
    expect(startReaper({ platform: 'win32' })).toBeNull();
  });
});
