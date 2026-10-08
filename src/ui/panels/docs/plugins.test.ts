/**
 * *(plugins, spec §2.1, §2, §5 Git, §8)* What the user documentation says about the project's Claude Code plugins and
 * halugraph's own skills is read from the spec: the plugin ids of §2.1's *Plugins* literal (which
 * `templates/claude-plugins.test.ts` holds equal to the seeded `.claude/settings.json`), the `hlg-` names of §2.1's
 * *halugraph's skills* (which `templates/skills.test.ts` holds equal to the skill folders), Claude Code's own messages
 * the spec quotes, and `git rm --cached` of §5 *Git*. docs/user/agent.md › Skills and plugins names them and gives the
 * install / turn-off commands verbatim; its optional table lists only plugins of Anthropic's official catalogue, with
 * the allow rule an MCP plugin needs; troubleshooting.md has the plugin errors and the denied commands; no page tells
 * the user to set the variables halugraph's terminals and halugraph.com set. A change to one of them fails here until
 * the docs follow.
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOC_PAGES, DOC_PAGE_IDS } from './content';
import { resolveDocLink } from './pages';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SPEC = fs.readFileSync(path.join(REPO, 'docs/spec.md'), 'utf8');

const md = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p.markdown;
};

/** The markdown under a heading (up to the next heading of the same or a higher level). */
function section(text: string, heading: RegExp): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && heading.test(l.replace(/^#+ /, '')));
  if (start === -1) return '';
  const depth = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && /^#+/.exec(l)![0].length <= depth);
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** A top-level bullet of the spec (`* ` at column 0, with its indented continuation) that contains `lead`. */
function specBullet(text: string, lead: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith('* ') && l.includes(lead));
  if (start === -1) return '';
  const end = lines.findIndex((l, i) => i > start && l !== '' && !/^ {2}/.test(l));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** Lines of the fenced code blocks of a piece of markdown, trimmed. */
const fencedLines = (text: string) =>
  [...text.matchAll(/^\s{0,3}```[^\n]*\n([\s\S]*?)\n\s{0,3}```/gm)].flatMap((m) => m[1].split('\n').map((l) => l.trim()));

/** Inline code spans (fenced blocks removed first). */
const spans = (text: string) =>
  [...text.replace(/^\s{0,3}```[^\n]*\n[\s\S]*?\n\s{0,3}```/gm, '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/** Text without markdown emphasis / code marks, whitespace collapsed. */
const plain = (s: string) => s.replace(/[*_`]/g, '').replace(/\s+/g, ' ');

/** Pages (and anchors) a piece of markdown on page `id` links to. */
function links(text: string, id: string): Array<{ page: string; anchor?: string }> {
  const out: Array<{ page: string; anchor?: string }> = [];
  for (const m of text.matchAll(/\[(?:[^\]\\]|\\.)*\]\(\s*<?([^)\s>]*)>?\)/g)) {
    const link = resolveDocLink(m[1], id, DOC_PAGE_IDS);
    if (link.kind === 'page') out.push({ page: link.page, ...(link.anchor ? { anchor: link.anchor } : {}) });
  }
  return out;
}

/** The rows of the first markdown table in `text` (header and separator excluded), as cells. */
function tableRows(text: string): string[][] {
  const rows = text.split('\n').filter((l) => /^\|.*\|\s*$/.test(l));
  return rows.slice(2).map((l) => l.split('|').slice(1, -1).map((c) => c.trim()));
}

// ── what the spec defines ────────────────────────────────────────────────────────────────────────────────────────

const SPEC_21 = section(SPEC, /^2\.1 Template materialization/);
const PLUGINS_BULLET = specBullet(SPEC_21, '**Plugins (Claude Code only).**');
const SKILLS_BULLET = specBullet(SPEC_21, "**halugraph's skills.**");

/** The plugin ids of §2.1's `"enabledPlugins": {…}` literal. */
function specPluginIds(): string[] {
  const literal = /`"enabledPlugins": (\{[^`]*\})`/.exec(PLUGINS_BULLET.replace(/\s+/g, ' '))?.[1];
  if (!literal) return [];
  return Object.keys(JSON.parse(literal) as Record<string, boolean>);
}

/** The backticked `hlg-…` names of §2.1's *halugraph's skills*. */
const specSkillNames = () => [...new Set([...SKILLS_BULLET.matchAll(/`(hlg-[a-z0-9]+(?:-[a-z0-9]+)*)`/g)].map((m) => m[1]))];

const PLUGIN_IDS = specPluginIds();
const SKILL_NAMES = specSkillNames();
const VARIABLES = ['CLAUDE_CODE_SYNC_PLUGIN_INSTALL', 'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL'];

describe('spec §2.1 › the plugins and skills the docs are checked against', () => {
  it('the Plugins literal names two plugins, and halugraph\'s skills are eight hlg- names', () => {
    expect(PLUGIN_IDS).toEqual(['frontend-design@claude-plugins-official', 'example-skills@anthropic-agent-skills']);
    expect(SKILL_NAMES).toHaveLength(8);
  });
});

describe('docs/user/agent.md › Skills and plugins', () => {
  const sec = () => section(md('agent'), /^Skills and plugins$/);
  const optional = () => section(sec(), /^More plugins you can add$/);
  /** The section without its optional-plugins subsection. */
  const main = () => {
    const s = sec();
    const o = optional();
    return o === '' ? s : s.slice(0, s.indexOf(o));
  };

  it('has the section, before "Changing how the agent works"', () => {
    expect(sec()).not.toBe('');
    const headings = md('agent').split('\n').filter((l) => /^## /.test(l));
    expect(headings.indexOf('## Skills and plugins')).toBe(headings.indexOf('## Changing how the agent works') - 1);
  });

  it('names both plugin ids and the eight hlg- skills, and the two folders they live in', () => {
    const named = new Set([...spans(main()), ...fencedLines(main())].flatMap((s) => s.split(/\s+/)));
    for (const id of PLUGIN_IDS) expect(named, id).toContain(id);
    for (const name of SKILL_NAMES) expect(spans(main()), name).toContain(name);
    expect(spans(main())).toEqual(expect.arrayContaining(['.claude/skills/', '.codex/skills/']));
  });

  it('gives the install and turn-off commands verbatim, and how an older project stops saving the local settings', () => {
    const lines = fencedLines(main());
    for (const id of PLUGIN_IDS) expect(lines, id).toContain(`claude plugin install ${id} --scope local`);
    expect(lines.some((l) => PLUGIN_IDS.some((id) => l === `claude plugin disable ${id} --scope local`))).toBe(true);
    expect(lines).toContain('git rm --cached .claude/settings.local.json');
    expect(plain(main())).toContain('.claude/settings.local.json');
    expect(plain(main())).toMatch(/halugraph never saves it/);
  });

  it("says where the plugins load (halugraph's terminals), what the example skills may do in a compile, and what the settings stop", () => {
    const text = plain(main());
    expect(text).toMatch(/halugraph's terminals?/);
    expect(text).toContain('Start agent');
    expect(text).toContain('ideas only');
    expect(text).toMatch(/brand-guidelines[^.]*never applies/);
    expect(text).toMatch(/global, Python and browser installs/);
    expect(text).toMatch(/Codex and OpenCode have no plugins/);
    // what a compile keeps, whatever a skill says (spec §8 Skills, in the artist's words)
    for (const w of ['dark and light', 'from npm', 'no Anthropic branding', "the project's own Playwright"]) expect(text, w).toContain(w);
    // the troubleshooting entries are one click away
    const targets = links(main(), 'agent');
    expect(targets).toContainEqual({ page: 'troubleshooting', anchor: 'claude-code-lists-a-plugin-problem' });
    expect(targets).toContainEqual({ page: 'troubleshooting', anchor: 'a-command-was-denied' });
  });

  it('the optional table lists only plugins of the official catalogue, none of the defaults, and no browser-driving plugin', () => {
    const rows = tableRows(optional());
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const ids = rows.map((r) => /^`([^`]+)`$/.exec(r[0])?.[1] ?? r[0]);
    for (const id of ids) {
      expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*@claude-plugins-official$/);
      expect(PLUGIN_IDS).not.toContain(id);
    }
    expect(optional()).not.toMatch(/playwright@|chrome-devtools/);
    // the install line for any of them
    expect(fencedLines(optional())).toContain('claude plugin install <plugin> --scope local');
  });

  it('an MCP plugin names its exact allow rule and that Claude Code asks without it; playground is for your own computer; a global install is yours to run', () => {
    const row = (id: string) => tableRows(optional()).find((r) => r[0] === `\`${id}@claude-plugins-official\``)?.join(' | ') ?? '';
    expect(row('context7')).toContain('mcp__plugin_context7_context7');
    expect(row('context7')).toMatch(/\basks\b/);
    expect(row('figma')).toContain('mcp__plugin_figma_figma');
    expect(row('figma')).toMatch(/\basks\b/);
    expect(row('playground')).toContain('your own computer');
    expect(row('typescript-lsp')).toMatch(/yourself/);
    expect(plain(optional())).toMatch(/Why no other art plugins/);
  });
});

describe('docs/user/terminal-and-agents.md', () => {
  it("the Claude Code bullet says halugraph's terminal loads the plugins, and links to Skills and plugins", () => {
    const sec = section(md('terminal-and-agents'), /^Claude Code, Codex or OpenCode\?$/);
    expect(links(sec, 'terminal-and-agents')).toContainEqual({ page: 'agent', anchor: 'skills-and-plugins' });
    expect(plain(sec)).toMatch(/loads the project's plugins/);
    expect(plain(sec)).toMatch(/halugraph's own skills/);
  });
});

describe('docs/user/troubleshooting.md', () => {
  const plugin = () => section(md('troubleshooting'), /^Claude Code lists a plugin problem$/);
  const denied = () => section(md('troubleshooting'), /^A command was denied$/);

  it('has both entries, right after "OpenCode asks before every command"', () => {
    const headings = md('troubleshooting').split('\n').filter((l) => /^## /.test(l));
    const at = headings.indexOf('## OpenCode asks before every command');
    expect(at).toBeGreaterThan(-1);
    expect(headings.slice(at + 1, at + 3)).toEqual(['## Claude Code lists a plugin problem', '## A command was denied']);
  });

  it("a plugin problem: both ids, every case Claude Code shows, the spec's quoted message, and how to hide one", () => {
    const text = plain(plugin());
    for (const id of PLUGIN_IDS) expect(spans(plugin()), id).toContain(id);
    // Claude Code's message for an enabled plugin it has not installed, as the spec quotes it (§2.1)
    const quoted = /says "enabled in project settings but (isn't installed here)"/.exec(PLUGINS_BULLET.replace(/\s+/g, ' '))?.[1];
    expect(quoted, 'the spec quotes the message').toBeTruthy();
    expect(text.toLowerCase()).toContain(quoted!.toLowerCase());
    for (const c of [/isn't installed here/i, /not found/i, /renamed or moved/i, /blocked/i, /still loads/i, /not loaded/i]) expect(text, String(c)).toMatch(c);
    expect(text).toMatch(/outside halugraph's terminal/);
    expect(text).toContain('Compiles work without them');
    expect(links(plugin(), 'troubleshooting')).toContainEqual({ page: 'agent', anchor: 'skills-and-plugins' });
    expect(spans(plugin())).toContain('claude plugin disable <plugin> --scope local');
  });

  it("a denied command: Claude Code's messages, the commands the settings deny, and that nothing needs fixing", () => {
    const text = plain(denied());
    expect(text).toContain('has been denied');
    expect(text).toContain('is in a directory that is denied');
    for (const w of ['npm', 'pip', 'uv', 'Playwright', 'another agent']) expect(text, w).toContain(w);
    expect(text).toContain('.claude/settings.json');
    expect(text).toMatch(/Nothing to fix/);
    // the spec measured the same message (§2.1, the deny rules)
    expect(SPEC_21.replace(/\s+/g, ' ')).toMatch(/\("Permission … has been denied"\)/);
  });

  it('no page tells the user to set the variables halugraph sets for Claude Code', () => {
    for (const p of DOC_PAGES) for (const v of VARIABLES) expect(p.markdown, `${p.id}: ${v}`).not.toContain(v);
  });
});
