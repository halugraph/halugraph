/**
 * Test-only helpers for the terminal tests (never imported by the server): a recording TerminalClient,
 * per-shell command dialects (POSIX sh / bash, Windows cmd / PowerShell / Git Bash), process probes that
 * work on both OSes, and `waitFor`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { TerminalControlMessage } from '../../shared/api';
import type { TerminalShellKind } from '../../shared/types';
import type { TerminalClient } from './sessions';

export async function waitFor<T>(fn: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** A TerminalClient that records every frame. */
export class Recorder implements TerminalClient {
  frames: (Buffer | string)[] = [];
  closed: { code: number; reason: string } | null = null;
  terminated = false;
  bufferedAmount = 0;

  send(data: Buffer | string): void {
    this.frames.push(data);
  }
  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }
  terminate(): void {
    this.terminated = true;
  }
  /** Binary frames. */
  get binary(): Buffer[] {
    return this.frames.filter((f): f is Buffer => Buffer.isBuffer(f));
  }
  /** All output as text. */
  text(): string {
    return Buffer.concat(this.binary).toString('utf8');
  }
  /** Output text with ANSI escape sequences and CRs removed. */
  plain(): string {
    return stripAnsi(this.text());
  }
  controls(): TerminalControlMessage[] {
    return this.frames.filter((f): f is string => typeof f === 'string').map((f) => JSON.parse(f) as TerminalControlMessage);
  }
  waitText(re: RegExp, ms?: number): Promise<RegExpMatchArray> {
    return waitFor(() => this.plain().match(re), `${re} in terminal output; got ${JSON.stringify(this.plain().slice(-600))} (raw: ${this.text().length} chars, tail ${JSON.stringify(this.text().slice(-300))})`, ms);
  }
  waitControl(pred: (m: TerminalControlMessage) => boolean, what: string, ms?: number): Promise<TerminalControlMessage> {
    return waitFor(() => this.controls().find(pred), `${what}; controls ${JSON.stringify(this.controls())}`, ms);
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78NOMDEHc]|\r/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

/** Commands for one shell, each producing output that is NOT in the typed text (no false positives from the echo). */
export interface Dialect {
  kind: TerminalShellKind;
  /** Prints "hi_42". */
  echo42: string;
  /** Prints "<name>=<value>" for an environment variable. */
  printEnv: (name: string) => string;
  /** Prints the working folder as "cwd=[<folder>]" (the typed text never contains that). */
  pwd: string;
  /** Prints "size=<rows>x<cols>". */
  size: string;
  /** Prints n lines "line1" … "line<n>", then "END_OF_OUTPUT". */
  lines: (n: number) => string;
  /** Prints unicode without typing it. */
  printUnicode: string;
  /** What printUnicode prints. */
  unicodeOut: string;
  /**
   * Typed text that comes back unchanged. Git Bash (MSYS) under ConPTY turns typed characters outside the
   * BMP (emoji) into U+FFFD — measured; its OUTPUT of emoji is fine — so it types BMP characters only.
   */
  typedUnicode: string;
  /** Sets the window title to "hlg title ✓" (OSC 0) — null when the shell cannot. */
  setTitle: string | null;
  /** Starts a long-lived background child with a marker in its command line. */
  background: (marker: number) => string;
}

export const POSIX_DIALECT = (kind: TerminalShellKind): Dialect => ({
  kind,
  echo42: 'echo hi_$((6*7))',
  printEnv: (n) => `echo ${n}=\${${n}}`,
  pwd: 'echo "cwd=[$(pwd)]"',
  size: 'echo "size=$(stty size | tr " " x)"',
  lines: (n) => `i=1; while [ $i -le ${n} ]; do echo line$i; i=$((i+1)); done; echo END_OF_OUT''PUT`,
  printUnicode: "printf 'uni=\\360\\237\\230\\200\\303\\274\\342\\234\\223\\n'",
  unicodeOut: 'uni=😀ü✓',
  typedUnicode: 'ü😀✓',
  setTitle: "printf '\\033]0;hlg title \\342\\234\\223\\007'",
  // ignores SIGHUP (SIG_IGN survives exec) → only the SIGKILL of the tree ends it
  background: (m) => `(trap '' HUP; exec sleep ${m}) &`,
});

export const WINDOWS_DIALECTS: Record<'cmd' | 'powershell' | 'gitbash', Dialect> = {
  cmd: {
    kind: 'cmd',
    echo42: 'set /a HLGX=6*7 >nul & call echo hi_%HLGX%',
    printEnv: (n) => `call echo ${n}=%${n}%`,
    pwd: 'call echo cwd=[%CD%]',
    size: 'for /f "tokens=2 delims=:" %a in (\'mode con ^| findstr Lines\') do @for /f "tokens=2 delims=:" %b in (\'mode con ^| findstr Columns\') do @for /f %x in ("%a") do @for /f %y in ("%b") do @echo size=%xx%y',
    lines: (n) => `(for /L %i in (1,1,${n}) do @echo line%i) & set /a HLGE=1 >nul & call echo END_OF_%HLGE:1=OUT%PUT`,
    printUnicode: 'powershell -NoProfile -Command "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Write-Output (\'uni=\' + [char]::ConvertFromUtf32(0x1F600) + [char]0xFC + [char]0x2713)"',
    unicodeOut: 'uni=😀ü✓',
    typedUnicode: 'ü✓',
    setTitle: 'title hlg title ✓',
    background: (m) => `start /b ping -n ${m} 127.0.0.1 >nul`,
  },
  powershell: {
    kind: 'powershell',
    echo42: 'echo "hi_$(6*7)"',
    printEnv: (n) => `echo "${n}=$env:${n}"`,
    pwd: 'echo "cwd=[$((Get-Location).Path)]"',
    size: 'echo "size=$($Host.UI.RawUI.WindowSize.Height)x$($Host.UI.RawUI.WindowSize.Width)"',
    lines: (n) => `1..${n} | % { "line$_" }; echo ("END_OF_" + "OUTPUT")`,
    printUnicode: "[Console]::OutputEncoding=[Text.Encoding]::UTF8; echo ('uni=' + [char]::ConvertFromUtf32(0x1F600) + [char]0xFC + [char]0x2713)",
    unicodeOut: 'uni=😀ü✓',
    // typed text stays in the BMP like Git Bash's: under ConPTY a typed emoji reaches the console as two
    // UTF-16 halves, and Windows PowerShell's line editor intermittently turns it into U+FFFD (seen under
    // load); printed emoji (printUnicode above) are reliable
    typedUnicode: 'ü✓€',
    setTitle: '$Host.UI.RawUI.WindowTitle = "hlg title " + [char]0x2713',
    background: (m) => `Start-Process -NoNewWindow ping -ArgumentList '-n','${m}','127.0.0.1' | Out-Null`,
  },
  gitbash: {
    ...POSIX_DIALECT('gitbash'),
    kind: 'gitbash',
    size: 'echo "size=$(tput lines)x$(tput cols)"',
    typedUnicode: 'ü✓€',
    background: (m) => `(ping -n ${m} 127.0.0.1 >/dev/null &)`,
  },
};

/** Pids of processes whose command line contains `needle` (POSIX: ps; Windows: Win32_Process). */
export function pidsWithCommandLine(needle: string): number[] {
  if (process.platform === 'win32') {
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${needle.replace(/'/g, "''")}*' -and $_.Name -notmatch 'powershell' } | ForEach-Object { $_.ProcessId }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    return (r.stdout ?? '')
      .split(/\r?\n/)
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' });
  return (r.stdout ?? '')
    .split('\n')
    .filter((l) => l.includes(needle) && !l.includes('ps -A'))
    .map((l) => Number(l.trim().split(/\s+/)[0]))
    .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid);
}

/**
 * Windows: a PowerShell script that starts each command with CreateProcess — SUSPENDED (CREATE_SUSPENDED,
 * never resumed: what MSYS leaves when its shell dies mid-spawn), running, or `'after-start'` (running,
 * then suspended 0.7 s later: attached to the console but unable to handle its close event) — and prints
 * `created-<i>=<pid>` for each (a negative number is the Win32 error). With `waitForInput` it then waits
 * for a line on stdin before it exits (its children's creator stays alive until then).
 */
export function createProcessScript(commands: { cmd: string; suspended: boolean | 'after-start' }[], waitForInput = false): string {
  return [
    "$src = @'",
    'using System; using System.Runtime.InteropServices; using System.Text;',
    'public static class HlgCreate {',
    '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SI { public int cb; public string r; public string d; public string t; public int x, y, xs, ys, xc, yc, fa, f; public short sw, r2; public IntPtr r3, i, o, e; }',
    '  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hp, ht; public int pid, tid; }',
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);',
    '  public static int Start(string cmd, bool suspended) { var si = new SI(); si.cb = Marshal.SizeOf(si); PI pi; return CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, suspended ? 4u : 0u, IntPtr.Zero, null, ref si, out pi) ? pi.pid : -Marshal.GetLastWin32Error(); }',
    '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
    '  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr h);',
    '  public static int StartThenSuspend(string cmd) { int pid = Start(cmd, false); if (pid <= 0) return pid; System.Threading.Thread.Sleep(700); IntPtr h = OpenProcess(0x0800 /* PROCESS_SUSPEND_RESUME */, false, pid); return h == IntPtr.Zero || NtSuspendProcess(h) != 0 ? -1 : pid; }',
    '}',
    "'@",
    'Add-Type -TypeDefinition $src',
    ...commands.map((c, i) => {
      const cmd = c.cmd.replace(/'/g, "''");
      const call = c.suspended === 'after-start' ? `[HlgCreate]::StartThenSuspend('${cmd}')` : `[HlgCreate]::Start('${cmd}', $${c.suspended})`;
      return `Write-Output ("created" + "-${i}=" + ${call})`;
    }),
    ...(waitForInput ? ['[void][Console]::In.ReadLine()'] : []),
  ].join('\r\n');
}

/**
 * Live processes that a (now dead) shell in `shells` started: Windows — the parent pid is one of them and
 * that pid is not alive any more (else it may be another process by now); Linux — a member of one of their
 * sessions or a child by parent pid (a shell's session id outlives it); elsewhere — a child by parent pid.
 */
export function shellChildren(shells: readonly number[]): number[] {
  if (!shells.length) return [];
  const set = new Set(shells);
  if (process.platform === 'win32') {
    const script = `Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId FROM Win32_Process' | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    const rows = (r.stdout ?? '').split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number));
    const alive = new Set(rows.map((x) => x[0]));
    return rows.filter(([pid, ppid]) => set.has(ppid) && !alive.has(ppid) && pid !== process.pid).map(([pid]) => pid);
  }
  if (process.platform === 'linux') {
    const out: number[] = [];
    for (const n of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      try {
        const stat = fs.readFileSync(`/proc/${n}/stat`, 'utf8');
        const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (f[0] === 'Z') continue;
        if (set.has(Number(f[3])) || set.has(Number(f[1])) || set.has(Number(n))) out.push(Number(n));
      } catch {
        // gone meanwhile
      }
    }
    return out;
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  return (r.stdout ?? '')
    .split('\n')
    .map((l) => l.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => set.has(ppid) || set.has(pid))
    .map(([pid]) => pid);
}
