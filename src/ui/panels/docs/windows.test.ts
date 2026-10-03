/**
 * The Windows parts of the user documentation (M4, spec §10) are written from the code, and stay so:
 * the commands, startup lines, button labels and messages quoted in docs/user are generated here by the
 * very functions that produce them in the product (the connect card's `src/shared/shellCommands.ts`, the
 * server's `agentStartLine` / `deniedPortProblem` / `fileAccessProblem`, the UI's `portableNameProblem`)
 * and must appear verbatim. A change to one of them fails here until the docs follow. *(OpenCode)* Also OpenCode on
 * Windows: its install line (`installCommand`), and the variable halugraph's terminals set for it
 * (`OPENCODE_GIT_BASH_VAR`, `terminalEnv`) with the Git Bash path they find.
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHELL_INFO, WINDOWS_SHELLS, startAgentCommand, type WindowsShell } from '../../../shared/shellCommands';
import { WINDOWS_RESERVED_NAMES } from '../../../shared/names';
import { agentStartLine, deniedPortProblem } from '../../../server/platform';
import { fileAccessProblem } from '../../../server/store';
import { portableNameProblem } from '../../state/names';
import { installCommand } from '../../launcher/model';
import { OPENCODE_GIT_BASH_VAR, resolveShell, terminalEnv } from '../../../server/terminal/shells';
import { DOC_PAGES } from './content';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/** The example project folder the Windows docs use throughout (a space, like many real folders). */
const ROOT = 'C:\\Users\\you\\art\\my first app';

/** The environment each shell gives halugraph (what `userShell` detects it by). */
const SHELL_ENV: Record<WindowsShell, NodeJS.ProcessEnv> = {
  cmd: { USERPROFILE: 'C:\\Users\\you', PSModulePath: 'C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules' },
  powershell: {
    USERPROFILE: 'C:\\Users\\you',
    PSModulePath: 'C:\\Users\\you\\Documents\\WindowsPowerShell\\Modules;C:\\Program Files\\WindowsPowerShell\\Modules;C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules',
  },
  gitbash: { USERPROFILE: 'C:\\Users\\you', MSYSTEM: 'MINGW64' },
};

const md = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p;
};

/** Contents of all inline code spans and all lines of fenced code blocks. */
function codeTexts(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/^\s{0,3}```[^\n]*\n([\s\S]*?)\n\s{0,3}```/gm)) for (const l of m[1].split('\n')) out.add(l.trim());
  const noBlocks = text.replace(/^\s{0,3}```[^\n]*\n[\s\S]*?\n\s{0,3}```/gm, '');
  for (const m of noBlocks.matchAll(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g)) out.add(m[2].trim());
  return out;
}

/** The markdown under a heading (up to the next heading of the same or a higher level). */
function section(text: string, heading: RegExp): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && heading.test(l.replace(/^#+ /, '')));
  if (start === -1) return '';
  const depth = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && /^#+/.exec(l)![0].length <= depth);
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

describe('docs/user on Windows', () => {
  it('no page says Windows is unsupported any more', () => {
    for (const p of DOC_PAGES) expect(p.markdown, p.id).not.toMatch(/Windows support is planned|not yet natively|on Windows use WSL for now/i);
  });

  it('getting-started has a Windows section with install, start and connect parts', () => {
    const win = section(md('getting-started').markdown, /^Windows$/);
    expect(win).not.toBe('');
    for (const what of ['Node.js', 'Git for Windows', 'Python', 'Claude Code', 'Git Bash', 'PowerShell', 'Command Prompt']) expect(win, what).toContain(what);
    const headings = md('getting-started').headings.map((h) => h.text);
    expect(headings).toEqual(expect.arrayContaining(['Install on Windows', 'Start halugraph on Windows', 'Connect Claude Code on Windows']));
  });

  it('shows the start line halugraph prints in each Windows shell, exactly', () => {
    const code = codeTexts(section(md('getting-started').markdown, /^Windows$/));
    for (const shell of WINDOWS_SHELLS) expect(code, shell).toContain(agentStartLine(ROOT, 'win32', SHELL_ENV[shell]));
  });

  it("lists the connect card's command for each shell button, with the button's label", () => {
    const win = section(md('getting-started').markdown, /^Connect Claude Code on Windows$/);
    const code = codeTexts(win);
    for (const shell of WINDOWS_SHELLS) {
      expect(code, shell).toContain(startAgentCommand(shell, ROOT));
      expect(win, shell).toContain(`**${SHELL_INFO[shell].short}**`);
    }
    // The card's hint under PowerShell, and the troubleshooting entry it leads to.
    expect(win).toMatch(/running scripts is disabled/);
    expect(md('troubleshooting').headings.map((h) => h.text).join('\n')).toMatch(/running scripts is disabled/);
  });

  it('troubleshooting has every Windows entry of the M4 checklist', () => {
    const win = section(md('troubleshooting').markdown, /^Windows$/);
    expect(win).not.toBe('');
    const headings = md('troubleshooting').headings.map((h) => h.text.toLowerCase()).join('\n');
    for (const topic of ['python3', 'microsoft store', 'wsl', 'git bash', 'antivirus', 'onedrive', 'long', 'firewall', 'smartscreen', 'names windows', 'reserved by windows', 'terminate batch job']) {
      expect(headings, topic).toContain(topic);
    }
  });

  it('quotes the names Windows refuses and the message the app shows, exactly', () => {
    const win = section(md('troubleshooting').markdown, /names Windows/i);
    const plain = win.replace(/`/g, '');
    expect(win).toContain(portableNameProblem('con')!);
    for (const n of ['con', 'prn', 'aux', 'nul']) expect(codeTexts(win), n).toContain(n);
    // com0–com9 / lpt0–lpt9 as ranges: both ends named, and the rule covers exactly those.
    for (const n of ['com0', 'com9', 'lpt0', 'lpt9']) expect(plain, n).toContain(n);
    expect(WINDOWS_RESERVED_NAMES.filter((n) => /^(com|lpt)\d$/.test(n))).toHaveLength(20);
    expect(plain).toMatch(/ends?\s+(with|in)\s+a\s+dot/);
  });

  it("quotes the server's messages for a held file and a reserved port", () => {
    const text = md('troubleshooting').markdown;
    const held = fileAccessProblem('EBUSY', 'graphs/main.yml', 'write', 'win32')!;
    expect(text).toContain(held.message);
    const port = deniedPortProblem(4747, 'port', 'win32');
    expect(text).toContain(port.message);
    expect(codeTexts(text)).toContain('netsh interface ipv4 show excludedportrange protocol=tcp');
  });

  it('names launcher files that exist', () => {
    const all = DOC_PAGES.map((p) => p.markdown).join('\n');
    expect(all).toContain('bin\\halugraph.cmd');
    expect(fs.existsSync(path.join(REPO, 'bin', 'halugraph.cmd'))).toBe(true);
    expect(all).toContain('tools\\cmd\\halugraph-client.cmd');
    expect(fs.existsSync(path.join(REPO, 'templates', 'project', 'tools', 'cmd', 'halugraph-client.cmd'))).toBe(true);
  });

  it('(OpenCode) getting-started: OpenCode\'s Windows installs (npm, Scoop, Chocolatey) and its version check', () => {
    const install = section(md('getting-started').markdown, /^Install on Windows$/);
    const row = install.split('\n').find((l) => l.startsWith('| **OpenCode**'));
    expect(row, 'an OpenCode row in the Windows install table').toBeTruthy();
    const code = codeTexts(row!);
    for (const c of [installCommand('opencode', 'missing'), 'scoop install opencode', 'choco install opencode']) expect(code, c).toContain(c);
    expect(codeTexts(install)).toContain('opencode --version');
    expect(row).toMatch(/Git Bash/);
  });

  it('(OpenCode) troubleshooting: commands in PowerShell or WSL → the variable halugraph\'s terminals set, with the Git Bash they find', () => {
    const t = section(md('troubleshooting').markdown, /^OpenCode runs its commands in PowerShell or WSL$/);
    expect(t).not.toBe('');
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const winEnv = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\WINDOWS', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' };
    const exists = (f: string) => f === gitBash || f === 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    // a PowerShell terminal (no Git Bash session) still gets the variable, set to the Git Bash halugraph finds
    const shell = resolveShell('powershell', { platform: 'win32', env: winEnv, exists });
    const env = terminalEnv(winEnv, shell, { url: 'http://127.0.0.1:4747/', root: 'C:\\Users\\you\\art\\synth' }, 'win32', exists);
    expect(env[OPENCODE_GIT_BASH_VAR]).toBe(gitBash);
    const code = codeTexts(t);
    expect(code).toContain(OPENCODE_GIT_BASH_VAR);
    expect(code).toContain(gitBash);
    expect(code).toContain('uname -s');
    expect(t).toMatch(/halugraph's own terminals/);
    // and the PowerShell scripts trouble names OpenCode's npm shim too
    expect(section(md('troubleshooting').markdown, /running scripts is disabled/)).toContain('opencode.cmd');
  });

  it('the FAQ says Windows works natively', () => {
    const faq = section(md('faq').markdown, /Windows/);
    expect(faq).toMatch(/^Yes/m);
    expect(faq).toMatch(/\[[^\]]+\]\(getting-started\.md#windows\)/);
  });
});
