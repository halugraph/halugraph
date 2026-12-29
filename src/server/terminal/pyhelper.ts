/**
 * The last-resort PTY backend on Linux / macOS (spec §11): a stdlib python script that owns a pty and
 * relays it over pipes, for machines where no node-pty binary loads. Measured: ~1.5 ms echo, ~11 MB/s.
 *
 * Protocol (python ≥ 3.5; argv: cols rows file args…; spawned with 5 pipes, detached — its own session,
 * so a Ctrl+C in the server's terminal never reaches it):
 *   fd 0  bytes → pty (buffered non-blocking, so a big paste can never deadlock against output)
 *   fd 1  pty output bytes (blocking writes: a paused reader back-pressures the shell)
 *   fd 2  the helper's own errors (a traceback)
 *   fd 3  control in, JSON lines: {"cols":c,"rows":r} | {"signal":"SIGHUP"} (killpg + kill of the shell)
 *   fd 4  control out, JSON lines: {"pid":n} at start, {"exit":code|null,"signal":name|null} at the end
 * fd 0 ending (the server died) hangs the shell up (SIGHUP to its process group). The helper exits once
 * the shell was reaped (SIGCHLD through a wakeup pipe) and the pty output available then was relayed.
 * The child resets the signal dispositions python changed (SIGPIPE / SIGXFSZ ignored, SIGINT handled)
 * before exec — else `yes | head` in the terminal would print "Broken pipe" errors.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from './backend';
import { say } from '../siteWords';

export const PY_HELPER_SOURCE = String.raw`
import os, sys, pty, select, struct, fcntl, termios, signal, json, errno

def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    argv = sys.argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        for name in ('SIGPIPE', 'SIGXFSZ', 'SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGCHLD'):
            try:
                signal.signal(getattr(signal, name), signal.SIG_DFL)
            except (AttributeError, ValueError, OSError):
                pass
        try:
            os.execvp(argv[0], argv)
        except OSError as e:
            os.write(2, ('halugraph: cannot start %s: %s\r\n' % (argv[0], e.strerror)).encode('utf-8', 'replace'))
        os._exit(127)

    def send(obj):
        try:
            os.write(4, (json.dumps(obj) + '\n').encode())
        except OSError:
            pass

    def setsize(c, r):
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
        except OSError:
            pass

    def hangup(sig=signal.SIGHUP):
        for target in (lambda: os.killpg(pid, sig), lambda: os.kill(pid, sig)):
            try:
                target()
            except OSError:
                pass

    def write_all(fd, data):
        while data:
            n = os.write(fd, data)
            data = data[n:]

    wake_r, wake_w = os.pipe()
    os.set_blocking(wake_r, False)
    os.set_blocking(wake_w, False)
    signal.set_wakeup_fd(wake_w)
    signal.signal(signal.SIGCHLD, lambda *a: None)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    signal.signal(signal.SIGTERM, lambda *a: hangup())
    signal.signal(signal.SIGHUP, lambda *a: hangup())

    send({'pid': pid})
    setsize(cols, rows)
    os.set_blocking(master, False)
    pending = b''
    stdin_open = True
    ctl_open = True
    ctlbuf = b''
    status = None
    master_open = True

    def drain_master():
        # relay what the pty has now; False once it is closed (EIO: every slave fd is gone)
        while True:
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                return True
            except OSError:
                return False
            if not data:
                return False
            try:
                write_all(1, data)
            except OSError:
                hangup()
                return False

    while True:
        if status is None:
            try:
                done, st = os.waitpid(pid, os.WNOHANG)
                if done:
                    status = st
            except ChildProcessError:
                status = 0
        if status is not None:
            if master_open:
                drain_master()
            break
        rl = [wake_r]
        if master_open:
            rl.append(master)
        if stdin_open and len(pending) < (1 << 20):
            rl.append(0)
        if ctl_open:
            rl.append(3)
        wl = [master] if (pending and master_open) else []
        try:
            r, w, _ = select.select(rl, wl, [], 1.0)
        except InterruptedError:
            continue
        if wake_r in r:
            try:
                while os.read(wake_r, 512):
                    pass
            except OSError:
                pass
        if master in w:
            try:
                n = os.write(master, pending[:65536])
                pending = pending[n:]
            except BlockingIOError:
                pass
            except OSError:
                pending = b''
        if master in r:
            if not drain_master():
                master_open = False
        if 0 in r:
            data = os.read(0, 65536)
            if not data:
                stdin_open = False
                hangup()
            else:
                pending += data
        if 3 in r:
            data = os.read(3, 4096)
            if not data:
                ctl_open = False
            ctlbuf += data
            while b'\n' in ctlbuf:
                line, ctlbuf = ctlbuf.split(b'\n', 1)
                try:
                    m = json.loads(line.decode('utf-8'))
                except ValueError:
                    continue
                if 'cols' in m and 'rows' in m:
                    setsize(int(m['cols']), int(m['rows']))
                if m.get('signal'):
                    sig = getattr(signal, str(m['signal']), None)
                    if isinstance(sig, int):
                        hangup(sig)

    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else None
    sig = None
    if os.WIFSIGNALED(status):
        try:
            sig = signal.Signals(os.WTERMSIG(status)).name
        except ValueError:
            sig = str(os.WTERMSIG(status))
    send({'exit': code, 'signal': sig})

main()
`;

/** Arguments for `<python> …` that run the helper. */
export function pyHelperArgs(file: string, args: readonly string[], cols: number, rows: number): string[] {
  return ['-c', PY_HELPER_SOURCE, String(cols), String(rows), file, ...args];
}

/** The PtyProcess of one running helper. */
class PythonPty implements PtyProcess {
  private shellPid = 0;
  private readonly child: ChildProcess;
  private readonly dataCbs: ((d: Buffer) => void)[] = [];
  private readonly exitCbs: ((e: PtyExit) => void)[] = [];
  private exitInfo: PtyExit | null = null;
  private stdoutEnded = false;
  private helperExited = false;
  private stderr = '';
  private exited = false;

  constructor(python: string, file: string, args: string[], opts: PtySpawnOptions) {
    this.child = spawn(python, pyHelperArgs(file, args, opts.cols, opts.rows), {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    });
    const [stdin, stdout, stderr, ctlIn, ctlOut] = this.child.stdio as [NodeJS.WritableStream, NodeJS.ReadableStream, NodeJS.ReadableStream, NodeJS.WritableStream, NodeJS.ReadableStream];
    for (const s of [stdin, ctlIn]) (s as unknown as { on(e: string, f: () => void): void }).on('error', () => undefined);
    stdout.on('data', (d: Buffer) => {
      for (const cb of this.dataCbs) cb(d);
    });
    stdout.on('end', () => {
      this.stdoutEnded = true;
      this.maybeExit();
    });
    stderr.on('data', (d: Buffer) => {
      if (this.stderr.length < 8192) this.stderr += d.toString('utf8');
    });
    let ctl = '';
    ctlOut.on('data', (d: Buffer) => {
      ctl += d.toString('utf8');
      let nl: number;
      while ((nl = ctl.indexOf('\n')) >= 0) {
        const line = ctl.slice(0, nl);
        ctl = ctl.slice(nl + 1);
        try {
          const m = JSON.parse(line) as { pid?: number; exit?: number | null; signal?: string | null };
          if (typeof m.pid === 'number') this.shellPid = m.pid;
          if ('exit' in m) this.exitInfo = { exitCode: m.exit ?? null, signal: m.signal ?? null };
        } catch {
          // not ours
        }
      }
    });
    this.child.on('error', (err) => {
      this.stderr += err.message;
      this.helperExited = true;
      this.stdoutEnded = true;
      this.maybeExit();
    });
    this.child.on('exit', (code, signal) => {
      this.helperExited = true;
      if (!this.exitInfo) {
        // the helper itself died (traceback, killed): report its own status
        this.exitInfo = { exitCode: code, signal };
        if (this.stderr.trim()) {
          const text = Buffer.from(say`\r\nhalugraph: the python pty helper failed: ${this.stderr.trim().split('\n').slice(-1)[0]}\r\n`);
          for (const cb of this.dataCbs) cb(text);
        }
      }
      this.maybeExit();
    });
  }

  private maybeExit(): void {
    if (this.exited || !this.helperExited || !this.stdoutEnded) return;
    this.exited = true;
    const info = this.exitInfo ?? { exitCode: null, signal: null };
    for (const cb of this.exitCbs) cb(info);
  }

  get pid(): number {
    return this.shellPid;
  }

  onData(cb: (data: Buffer) => void): void {
    this.dataCbs.push(cb);
  }

  /** A callback registered after the exit still gets it (asynchronously). */
  onExit(cb: (e: PtyExit) => void): void {
    if (this.exited) {
      const info = this.exitInfo ?? { exitCode: null, signal: null };
      queueMicrotask(() => cb(info));
    } else this.exitCbs.push(cb);
  }

  write(data: Buffer | string): void {
    const stdin = this.child.stdin;
    if (stdin && !stdin.destroyed && stdin.writable) stdin.write(data);
  }

  /** Bytes the helper has not read from its stdin yet (it buffers ≤ 1 MiB itself, then stops reading). */
  get pendingInput(): number {
    return this.child.stdin?.writableLength ?? 0;
  }

  resize(cols: number, rows: number): void {
    this.control({ cols, rows });
  }

  kill(signal = 'SIGHUP'): void {
    this.control({ signal });
  }

  pause(): void {
    this.child.stdout?.pause();
  }

  resume(): void {
    this.child.stdout?.resume();
  }

  /**
   * Last resort: end the helper itself. Its stdin closing hangs the shell up first; a helper still there
   * 300 ms later is killed (the timer ends with the helper, so it never keeps the server alive longer).
   */
  destroy(): void {
    this.child.stdin?.destroy();
    if (this.helperExited) return;
    const timer = setTimeout(() => {
      if (!this.helperExited) this.child.kill('SIGKILL');
    }, 300);
    this.child.once('exit', () => clearTimeout(timer));
  }

  private control(msg: object): void {
    const ctlIn = this.child.stdio[3] as NodeJS.WritableStream | null;
    if (ctlIn && (ctlIn as unknown as { writable: boolean }).writable) ctlIn.write(`${JSON.stringify(msg)}\n`);
  }
}

/** A PtyBackend that runs the python helper with `python`. */
export function pythonPtyBackend(python: string): PtyBackend {
  return {
    name: 'python-pty',
    spawn: (file, args, opts) => new PythonPty(python, file, [...args], opts),
  };
}
