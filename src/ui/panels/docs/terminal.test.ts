/**
 * The terminal and agent-launcher parts of the user documentation (M5, spec §11) are written from the code,
 * and stay so: the labels, install commands, trust answers, messages, keys and defaults quoted in
 * docs/user/terminal-and-agents.md come from the functions and sources that produce them in the product
 * (the launcher model, the terminal commands, the server's availability reasons and shells). A change to
 * one of them fails here until the docs follow. *(OpenCode)* Also OpenCode's launch lines (`agentLaunchCommand`, with
 * and without the first prompt), its install command, its outdated sentence, the model note and the type-the-prompt
 * text of the launcher (`src/ui/launcher/model.ts`), and the hint texts of the server (`src/server/terminal/agents.ts`).
 * *(halugraph AI, spec §13.17)* The halugraph AI line on halugraph.com, as the server builds it (`halugraphAiLaunchCommand`).
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinCommands } from '../../commands/builtin';
import { commandKeys, formatKeybinding } from '../../commands/registry';
import { CHOICE_LABEL, OPENCODE_MODEL_NOTE, OPENCODE_TYPE_PROMPT, installCommand, outdatedSentence } from '../../launcher/model';
import { AGENT_PROMPT } from '../../../server/platform';
import { OPENCODE_NO_CONFIG_HINT, OPENCODE_PROVIDER_KEY_VARS, agentLaunchCommand, halugraphAiLaunchCommand } from '../../../server/terminal/agents';
import { AI_DIR_IN_CONTAINER } from '../../../shared/halugraphAi';
import { TERMINAL_OFF_REASON, prepareTerminals } from '../../../server/terminal/config';
import { DEFAULT_MAX_SESSIONS } from '../../../server/terminal/sessions';
import { resolveShell } from '../../../server/terminal/shells';
import { DOC_PAGES, DOC_PAGE_IDS } from './content';
import { PAGE_ORDER, resolveDocLink } from './pages';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const source = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const PAGE = 'terminal-and-agents';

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

/** Pages (and anchors) a page links to. */
function linkTargets(id: string): Array<{ page: string; anchor?: string }> {
  const out: Array<{ page: string; anchor?: string }> = [];
  for (const m of md(id).markdown.matchAll(/\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]*)>?\)/g)) {
    const link = resolveDocLink(m[1], id, DOC_PAGE_IDS);
    if (link.kind === 'page') out.push({ page: link.page, ...(link.anchor ? { anchor: link.anchor } : {}) });
  }
  return out;
}

/** Text without markdown emphasis / code marks, whitespace collapsed (for sentences quoted from the UI). */
const plain = (s: string) => s.replace(/[*_`]/g, '').replace(/\s+/g, ' ');

describe('docs/user/terminal-and-agents.md (M5)', () => {
  const page = () => md(PAGE).markdown;

  it('is a page of the guide, right after the agent page', () => {
    expect(PAGE_ORDER).toContain(PAGE);
    expect(PAGE_ORDER.indexOf(PAGE)).toBe(PAGE_ORDER.indexOf('agent') + 1);
  });

  it.each(['index', 'editor', 'agent', 'getting-started', 'keyboard-and-mouse', 'troubleshooting', 'faq'])('%s links to it', (id) => {
    expect(linkTargets(id).map((t) => t.page)).toContain(PAGE);
  });

  it('has the sections an artist looks for', () => {
    const headings = md(PAGE).headings.map((h) => h.text);
    for (const h of ['The terminal', 'Start the agent', 'Install Claude Code, Codex or OpenCode', 'The first time: trust the folder', 'OpenCode: set up a model first', 'Claude Code, Codex or OpenCode?', 'Safety', 'When something does not work']) {
      expect(headings, h).toContain(h);
    }
  });

  it('names the launcher, its options and its placements as the app shows them', () => {
    const text = page();
    for (const label of Object.values(CHOICE_LABEL)) expect(text, label).toContain(`**${label}**`);
    // the status bar item, the card title and its Start button
    expect(text).toContain('**Start agent**');
    expect(text).toContain('Start the compiler agent');
    expect(source('src/ui/launcher/AgentLauncher.tsx')).toContain('Start the compiler agent');
    expect(source('src/ui/layout/StatusBar.tsx')).toMatch(/\n\s*Start agent\n/);
    for (const where of ['Agent', 'Welcome', 'Preview', 'status bar', 'simple view', 'hands-on tour']) expect(text, where).toContain(where);
  });

  it('quotes the launch line the server types into the terminal', () => {
    const code = codeTexts(page());
    expect(code).toContain(`claude "${AGENT_PROMPT}"`);
    expect(code).toContain(`codex "${AGENT_PROMPT}"`);
    expect(source('src/server/terminal/agents.ts')).toContain('AGENT_PROMPT');
    // (OpenCode) the prompt goes after --prompt (a bare word is the folder to open); with no model set up: plain
    for (const shell of ['bash', 'zsh', 'sh'] as const) {
      expect(agentLaunchCommand('opencode', shell, undefined, 'linux')).toBe(`opencode --prompt "${AGENT_PROMPT}"`);
      expect(agentLaunchCommand('opencode', shell, undefined, 'linux', undefined, [], false)).toBe('opencode');
    }
    expect(code).toContain(agentLaunchCommand('opencode', 'bash', undefined, 'linux'));
    expect(code).toContain(agentLaunchCommand('opencode', 'bash', undefined, 'linux', undefined, [], false));
  });

  it('(halugraph AI) the model section offers halugraph AI on halugraph.com: no sign-in, a daily budget, and its line', () => {
    const model = section(page(), /^OpenCode: set up a model first$/);
    expect(codeTexts(model)).toContain(`${AI_DIR_IN_CONTAINER}/opencode --prompt "${AGENT_PROMPT}"`);
    expect(plain(model)).toMatch(/On halugraph\.com the OpenCode card also offers halugraph AI \(see \[halugraph AI\]\(cloud\.md#halugraph-ai\)\): no sign-in, a daily budget, and the line/);
    expect(linkTargets(PAGE)).toContainEqual({ page: 'cloud', anchor: 'halugraph-ai' });
    expect(page()).not.toMatch(/Halugraph AI/);
  });

  it('(halugraph AI) that line is the one the server types for the launcher in a bash terminal (halugraphAiLaunchCommand)', () => {
    const line = halugraphAiLaunchCommand('bash', `${AI_DIR_IN_CONTAINER}/opencode`, 'linux');
    expect(line).toBe(`/tmp/halugraph-ai/opencode --prompt "${AGENT_PROMPT}"`);
    expect(codeTexts(page())).toContain(line);
  });

  it('(OpenCode) says what the card shows when OpenCode started without the first prompt, in its own words', () => {
    const start = plain(section(page(), /^Start the agent$/));
    expect(start).toContain(plain(OPENCODE_TYPE_PROMPT));
    expect(start).toMatch(/no model/i);
    expect(start).toContain('/connect');
  });

  it('(OpenCode) the model section has the facts of the launcher\'s model note, and how to turn the free model off', () => {
    const model = section(page(), /^OpenCode: set up a model first$/);
    const text = plain(model);
    // the note the launcher shows under Start OpenCode (the trust-note slot)
    for (const fact of ['/connect', 'opencode auth login', 'without the first prompt', 'free trial model of OpenCode Zen', 'collect feedback']) {
      expect(plain(OPENCODE_MODEL_NOTE), fact).toContain(fact);
      expect(text, fact).toContain(fact);
    }
    expect(codeTexts(model)).toContain('"disabled_providers": ["opencode"]');
    expect(codeTexts(model)).toContain('~/.config/opencode/opencode.json');
    // the first-time section points there: OpenCode asks no trust question
    const trust = plain(section(page(), /^The first time: trust the folder$/));
    expect(trust).toMatch(/OpenCode asks no trust question/);
    expect(trust).toContain('opencode.json');
    expect(linkTargets(PAGE)).toContainEqual({ page: PAGE, anchor: 'opencode-set-up-a-model-first' });
  });

  it('(OpenCode, review) the API keys the model section says count are the launcher\'s provider keys; another tool\'s key does not count', () => {
    const model = section(page(), /^OpenCode: set up a model first$/);
    const keys = [...codeTexts(model)].filter((c) => /^[A-Z][A-Z0-9_]*_API_KEY$/.test(c));
    const counting = keys.filter((k) => OPENCODE_PROVIDER_KEY_VARS.includes(k));
    const notCounting = keys.filter((k) => !OPENCODE_PROVIDER_KEY_VARS.includes(k));
    expect(counting.length).toBeGreaterThanOrEqual(3);
    // exactly one example of a key that is no provider, said not to count
    expect(notCounting).toEqual(['TAVILY_API_KEY']);
    const raw = model.replace(/\s+/g, ' ');
    expect(raw).toMatch(/`TAVILY_API_KEY`[^.]*do(es)? not count/);
    expect(raw).not.toMatch(/such as `ANTHROPIC_API_KEY`/);
  });

  it('(OpenCode, review) the Manual instructions say to set up a model in OpenCode before telling it the sentence (the launcher holds the prompt back, by hand nothing does)', () => {
    const manual = plain(section(page(), /^Manual instructions$/));
    expect(manual).toMatch(/OpenCode[^.]*needs a model first/);
    expect(manual).toContain('/connect');
    expect(manual).toContain('opencode auth login');
    // before the sentence
    expect(manual.indexOf('needs a model first')).toBeLessThan(manual.indexOf('Then tell the agent'));
  });

  it('(OpenCode, review) a preview build (npm\'s beta / next / dev) starts — the docs say so next to "Needs an update"', () => {
    const start = plain(section(page(), /^Install Claude Code, Codex or OpenCode$/));
    expect(start).toMatch(/preview build \([^)]*\) starts/);
    expect(start).toContain('0.0.0-beta-');
  });

  it("lists the launcher's install and update commands, exactly, each in its agent's row and column", () => {
    const install = section(page(), /^Install Claude Code, Codex or OpenCode$/);
    // | **Claude Code** | `install` | `update` |
    const row = (agent: 'claude' | 'codex' | 'opencode') => {
      const line = install.split('\n').find((l) => l.startsWith(`| **${CHOICE_LABEL[agent]}** |`));
      expect(line, `no table row for ${agent}`).toBeTruthy();
      return line!.split('|').slice(2, 4).map((c) => /`([^`]+)`/.exec(c)?.[1]);
    };
    for (const agent of ['claude', 'codex', 'opencode'] as const) {
      expect(row(agent), agent).toEqual([installCommand(agent, 'missing'), installCommand(agent, 'outdated')]);
    }
    // the outdated-Codex paragraph quotes the update command too
    expect(codeTexts(install)).toContain(installCommand('codex', 'outdated'));
    // (OpenCode) npm must run its install script; the outdated OpenCode in the launcher's own words
    expect(plain(install)).toMatch(/install script/);
    expect(plain(install)).toMatch(/pnpm/);
    expect(plain(install)).toContain(plain(outdatedSentence('opencode')).replace(/ Install OpenCode again in a terminal:$/, ''));
    expect(codeTexts(install)).toContain(installCommand('opencode', 'outdated'));
  });

  it("uses the launcher's own words for each state of a CLI and for the install tip", () => {
    const launcher = plain(source('src/ui/launcher/AgentLauncher.tsx'));
    const text = plain(page());
    for (const words of ['Ready', 'Not installed', 'Needs an update', 'Unknown — could not check', 'Check again', 'Open a terminal', 'Open its terminal', 'Try again', 'Quit halugraph and start it again from a new terminal window']) {
      expect(launcher, words).toContain(words);
      expect(text, words).toContain(words);
    }
    const slow = 'It may be asking you something, or it may have stopped';
    expect(launcher).toContain(slow);
    expect(text).toContain(slow);
  });

  it('names the exact answer of each trust question, and the trap', () => {
    const launcher = plain(source('src/ui/launcher/AgentLauncher.tsx'));
    const trust = plain(section(page(), /^The first time: trust the folder$/));
    for (const answer of ['Yes, I trust this folder', '1. Trust and continue']) {
      expect(launcher, answer).toContain(answer);
      expect(trust, answer).toContain(answer);
    }
    // newer Claude Code (2.1.285) lists "No, exit" first and selected: Enter alone closes it (2.1.76 listed "Yes" first)
    expect(trust).toContain('No, exit');
    expect(trust).toMatch(/arrow keys/);
    // …but the order depends on the version (2.1.76 on Windows lists "1. Yes, I trust this folder" first and
    // selected, seen live): the page must not claim a fixed order, and must say to check the selection
    expect(trust).not.toMatch(/first option,? \W*No, exit/i);
    expect(trust).toMatch(/newer versions/i);
    expect(trust).toMatch(/which one is selected/i);
  });

  // *(M7, zip; spec §11.6)* an imported project's agent files on halugraph.com: one sentence, pointing to cloud.md
  it('the trust section points to halugraph.com’s note for imported agent files', () => {
    const trust = plain(section(page(), /^The first time: trust the folder$/));
    expect(trust).toContain("on halugraph.com, a project imported from a .zip or from GitHub with agent files that differ from halugraph's own gets a note instead");
    expect(section(page(), /^The first time: trust the folder$/)).toContain('(cloud.md#the-agent-in-your-workspace)');
  });

  it("quotes Codex's fallback command from the project's .codex/config.toml", () => {
    const config = source('templates/project/_codex/config.toml');
    const fallback = /^#\s+(codex -s workspace-write .*)$/m.exec(config)?.[1];
    expect(fallback).toBeTruthy();
    expect(codeTexts(page())).toContain(fallback!);
  });

  it('says which shell a terminal runs on each system', () => {
    const t = section(page(), /^What runs in it$/);
    expect(t).not.toBe('');
    const exists = (files: string[]) => (f: string) => files.includes(f);
    // Windows: Git Bash when installed, else Windows PowerShell
    const gitBash = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const winEnv = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\WINDOWS', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' };
    expect(resolveShell('default', { platform: 'win32', env: winEnv, exists: exists([gitBash]) }).kind).toBe('gitbash');
    expect(resolveShell('default', { platform: 'win32', env: winEnv, exists: exists(['C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']) }).kind).toBe('powershell');
    expect(t).toMatch(/Git Bash/);
    expect(t).toMatch(/PowerShell/);
    // Linux / macOS: the login shell ($SHELL), else /bin/sh
    expect(resolveShell('default', { platform: 'linux', env: { SHELL: '/bin/zsh' }, exists: exists(['/bin/zsh', '/bin/sh']) }).file).toBe('/bin/zsh');
    expect(resolveShell('default', { platform: 'linux', env: {}, exists: exists(['/bin/sh']) }).file).toBe('/bin/sh');
    for (const s of ['$SHELL', '/bin/sh', 'HALUGRAPH_URL', 'HALUGRAPH_ROOT']) expect(codeTexts(t), s).toContain(s);
  });

  it('documents the terminal keys and commands of the registry', () => {
    const text = page();
    const code = new Set([...codeTexts(text)].map((s) => s.replace(/\s*\+\s*/g, '+').toLowerCase()));
    const byId = new Map(builtinCommands().map((c) => [c.id, c]));
    for (const id of ['view.terminal', 'terminal.new']) {
      const cmd = byId.get(id)!;
      for (const k of commandKeys(cmd)) expect(code, `${id}: ${formatKeybinding(k, false)}`).toContain(formatKeybinding(k, false).toLowerCase());
    }
    expect(text).toContain(byId.get('terminal.screenReader')!.title);
    expect(code).toContain('ctrl+shift+f');
    expect(linkTargets(PAGE)).toContainEqual({ page: 'keyboard-and-mouse', anchor: 'terminal' });
  });

  it("uses the terminal tab's own words (close question, ended state, Restart)", () => {
    const text = plain(page());
    const manager = source('src/ui/terminal/terminals.ts');
    const view = source('src/ui/terminal/TerminalView.tsx');
    expect(manager).toContain("title: 'Close terminal?'");
    expect(text).toContain('Close terminal?');
    expect(view).toContain('Ended — the halugraph server restarted');
    expect(text).toContain('Ended — the halugraph server restarted');
    expect(text).toContain('Restart');
  });

  it(`names the cap of ${DEFAULT_MAX_SESSIONS} terminals`, () => {
    expect(page()).toMatch(new RegExp(`\\b${DEFAULT_MAX_SESSIONS}\\b terminals`));
  });

  it('quotes the reasons the server gives when terminals are off', async () => {
    const trouble = section(page(), /^When something does not work$/);
    expect(trouble).toContain(TERMINAL_OFF_REASON);
    const remote = await prepareTerminals('0.0.0.0', { load: async () => { throw new Error('not loaded for a remote host'); } });
    expect(remote.availability.available).toBe(false);
    expect(trouble).toContain(remote.availability.reason!);
    expect(source('src/server/terminal/backend.ts')).toContain('no terminal backend could be loaded');
    expect(trouble).toContain('no terminal backend could be loaded');
  });

  it('explains the switches in the security section, and they exist', () => {
    const safety = section(page(), /^Safety$/);
    const cli = source('src/server/cli.ts');
    for (const flag of ['--no-terminal', '--allow-remote-terminal', 'HALUGRAPH_NO_TERMINAL']) {
      expect(cli, flag).toContain(flag);
      expect(safety, flag).toContain(flag);
    }
    expect(safety).toMatch(/127\.0\.0\.1/);
    // honest about what the token does not do (src/server/terminal/README.md › Security)
    expect(safety).toMatch(/shared computer/i);
  });

  it('(OpenCode) troubleshooting: no halugraph tools (outside the folder, no opencode.json → `halugraph init .`), and Shift-drag selects text', () => {
    const trouble = section(page(), /^When something does not work$/);
    const tools = plain(section(trouble, /^OpenCode has no halugraph tools$/));
    expect(tools).toMatch(/project folder/);
    expect(codeTexts(trouble)).toContain('halugraph init .');
    expect(codeTexts(trouble)).toContain('opencode mcp list');
    // the launcher's hint says the same (and names the same command)
    expect(OPENCODE_NO_CONFIG_HINT).toContain('`halugraph init .`');
    expect(plain(section(trouble, /^Selecting text in Claude Code's or OpenCode's tab$/))).toMatch(/Shift/);
  });

  it('covers the measured Windows facts an artist meets in Git Bash', () => {
    const trouble = plain(section(page(), /^When something does not work$/));
    expect(trouble).toMatch(/emoji/);
    expect(trouble).toMatch(/Ctrl\+C/);
    expect(trouble).toMatch(/paste/i);
  });
});

describe('the other pages know about Codex and the launcher (M5)', () => {
  it('agent.md: Codex is an option, registers as Codex, and the launcher starts it', () => {
    const agent = md('agent').markdown;
    expect(agent).toMatch(/Codex/);
    expect(codeTexts(agent)).toContain('tools/cmd/halugraph-client hello --name Codex');
    expect(source('templates/project/AGENTS.md')).toContain('tools/cmd/halugraph-client hello --name Codex');
    expect(agent).toContain('**Start agent**');
  });

  it('getting-started.md: connecting starts with Start agent; the manual way stays', () => {
    const connect = section(md('getting-started').markdown, /^Connect the agent$/);
    expect(connect).toContain('Start');
    expect(connect).toMatch(/Codex/);
    expect(connect).toMatch(/Manual instructions/);
  });

  it('faq.md: the agent can be Claude Code or Codex', () => {
    expect(section(md('faq').markdown, /^Which AI does halugraph use\?$/)).toMatch(/Codex/);
  });

  it('(OpenCode) every page that names the agents names OpenCode too; the hello name; the FAQ says it is built in, with the free-model caveat', () => {
    for (const id of ['index', 'agent', 'getting-started', 'faq', 'editor', 'troubleshooting', 'terminal-and-agents']) expect(md(id).markdown, id).toMatch(/\bOpenCode\b/);
    const agent = md('agent').markdown;
    expect(codeTexts(agent)).toContain('tools/cmd/halugraph-client hello --name OpenCode');
    expect(source('templates/project/AGENTS.md')).toContain('--name OpenCode');
    const faq = md('faq').markdown;
    const which = plain(section(faq, /^Which AI does halugraph use\?$/));
    expect(which).toMatch(/OpenCode/);
    expect(which).toMatch(/OpenCode Zen/);
    expect(plain(section(faq, /different agent/))).toMatch(/OpenCode/);
    expect(linkTargets('faq')).toContainEqual({ page: PAGE, anchor: 'claude-code-codex-or-opencode' });
    expect(linkTargets('getting-started')).toContainEqual({ page: PAGE, anchor: 'install-claude-code-codex-or-opencode' });
    // the old anchors are gone everywhere
    for (const p of DOC_PAGES) expect(p.markdown, p.id).not.toMatch(/#install-claude-code-or-codex\b|#claude-code-or-codex\)/);
    // getting started: OpenCode's version check, and its first start needs a model
    const need = plain(section(md('getting-started').markdown, /^What you need$/));
    expect(need).toContain('opencode --version');
    expect(plain(section(md('getting-started').markdown, /^Connect the agent$/))).toMatch(/OpenCode[^.]*model/);
  });

  it('no page still calls Ctrl+` the Agent panel key', () => {
    for (const p of DOC_PAGES) expect(p.markdown, p.id).not.toMatch(/`` Ctrl\+` `` \| Show the Agent panel/);
  });
});
