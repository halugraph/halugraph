/**
 * The copyable commands of shellCommands.ts, run through REAL shells (M4): every folder name below must
 * land the "agent" in exactly that folder. On Linux / macOS: sh and bash (POSIX quoting). On Windows:
 * cmd.exe, Windows PowerShell and Git Bash — `node scripts/win-test.mjs --key ui -- npx vitest run
 * --project ui src/ui/components/shellCommands.real.test.ts`. The shells of the other OS family cannot
 * run here; their quoting is covered by shellCommands.test.ts on both.
 *
 * `claude` is replaced by a node probe that records `process.cwd()`. This file is a test only: UI code
 * never imports `node:*`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cdCommand, startAgentCommand, type TerminalShell } from '../../shared/shellCommands';

const WIN = process.platform === 'win32';

/** Folder names that break naive quoting in at least one shell (all legal on Windows). */
const NAMES = [
  'my synth',
  'a&b (1) & c',
  "it's",
  '100% %USERNAME% %PATH% %%x',
  'Música 日本 ✨',
  '$HOME `x` !bang $(echo)',
  'semi;colon,comma=eq',
  'Ada’s ‘quote’ ‚low‛',
  '[brackets] {braces}',
  '^caret ~tilde #hash @at',
];

function gitBashExe(): string | null {
  const candidates = [process.env.ProgramFiles, process.env['ProgramW6432'], 'C:\\Program Files'].filter((x): x is string => !!x).map((p) => path.join(p, 'Git', 'bin', 'bash.exe'));
  const where = spawnSync('where', ['git'], { encoding: 'utf8' });
  for (const line of (where.stdout ?? '').split(/\r?\n/)) {
    const m = /^(.*)\\(cmd|bin|mingw64\\bin)\\git\.exe$/i.exec(line.trim());
    if (m) candidates.push(path.join(m[1], 'bin', 'bash.exe'));
  }
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** Run one command line the way a user pasting it into `shell` would. */
function runLine(shell: TerminalShell | 'sh', line: string) {
  const opts = { encoding: 'utf8' as const, timeout: 30_000, env: process.env };
  switch (shell) {
    case 'cmd':
      // /s: strip only the outer quotes; verbatim so node does not re-quote the line
      return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true });
    case 'powershell':
      return spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')], opts);
    case 'gitbash': {
      const exe = gitBashExe();
      if (!exe) throw new Error('Git Bash not found (Git for Windows is required on Windows: Claude Code runs its commands in it)');
      return spawnSync(exe, ['-s'], { ...opts, input: line });
    }
    case 'sh':
      return spawnSync('/bin/sh', ['-c', line], opts);
    default:
      return spawnSync('bash', ['-c', line], opts);
  }
}

const SHELLS: Array<TerminalShell | 'sh'> = WIN ? ['cmd', 'powershell', 'gitbash'] : ['sh', 'posix'];

let base = '';
let probe = '';
let out = '';
beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg shell ✨ '));
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'hlgprobe'));
  out = path.join(tools, 'cwd.json');
  probe = path.join(tools, 'probe.cjs');
  fs.writeFileSync(probe, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.cwd()));\n`);
  for (const n of NAMES) fs.mkdirSync(path.join(base, n));
});
afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  fs.rmSync(path.dirname(probe), { recursive: true, force: true, maxRetries: 5 });
});

/** The probe command: forward slashes and no spaces, so it needs no quoting in any shell. */
const probeCommand = () => `node ${probe.replace(/\\/g, '/')}`;

describe.each(SHELLS)('real %s', (shell) => {
  const quoting: TerminalShell = shell === 'sh' ? 'posix' : shell;

  it.each(NAMES)('cd + agent lands in %j', (name) => {
    const dir = path.join(base, name);
    fs.rmSync(out, { force: true });
    const line = startAgentCommand(quoting, dir, probeCommand());
    const r = runLine(shell, line);
    const ran = fs.existsSync(out);
    expect(ran, `${line}\nexit ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(true);
    const cwd = JSON.parse(fs.readFileSync(out, 'utf8')) as string; // written by the probe above
    // realpath: macOS /var → /private/var; Windows 8.3 short names in TEMP
    expect(fs.realpathSync.native(cwd).normalize('NFC')).toBe(fs.realpathSync.native(dir).normalize('NFC'));
  });

  it('a folder that does not exist stops the line before the agent starts (cd fails)', () => {
    if (shell === 'powershell') {
      // `;` runs the next command anyway (Windows PowerShell 5.1 has no `&&`): the folder exists while the
      // server runs in it, so assert only that the cd itself fails loudly
      const r = runLine(shell, cdCommand('powershell', path.join(base, 'missing')));
      expect(r.stderr).toMatch(/Cannot find path|does not exist/);
      return;
    }
    fs.rmSync(out, { force: true });
    runLine(shell, startAgentCommand(quoting, path.join(base, 'missing'), probeCommand()));
    expect(fs.existsSync(out)).toBe(false);
  });
});
