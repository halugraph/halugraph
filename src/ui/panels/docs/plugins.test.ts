/**
 * *(plugins, spec §2.1, §2, §5 Git, §8)* What the user documentation says about the project's Claude Code plugins and
 * halugraph's own skills is read from the spec: the plugin ids of §2.1's *Plugins* literal (which
 * `templates/claude-plugins.test.ts` holds equal to the seeded `.claude/settings.json`), the `hlg-` names of §2.1's
 * *halugraph's skills* (which `templates/skills.test.ts` holds equal to the skill folders), Claude Code's own messages
 * the spec quotes, and `git rm --cached` of §5 *Git*. docs/user/agent.md › Skills and plugins names them and gives the
 * install / turn-off commands verbatim; its optional table lists only plugins of Anthropic's official catalogue, with
 * the allow rule an MCP plugin needs; troubleshooting.md has the plugin errors and the denied commands; no page tells
 * the user to set the variables halugraph's terminals and halugraph.com set. On halugraph.com (spec §13.4) cloud.md's
 * *Plugins and skills in your workspace* names the example skills the image keeps (the catalogue's Apache-2.0 / MIT
 * ones) and quotes the messages §13.4 measured there; agent.md and troubleshooting.md point at it. A change to one of
 * them fails here until the docs follow.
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

// *(plugins, spec §13.4)* halugraph.com's workspace image holds the two plugins in a read-only seed: the user docs say
// which skills a workspace has (the catalogue's Apache-2.0 / MIT ones), that the version moves with halugraph.com, and
// quote the messages spec §13.4 measured for what a user cannot install or update there.
describe('halugraph.com: the plugins built into a workspace (spec §13.4)', () => {
  const SPEC_134 = section(SPEC, /^13\.4 Workspaces/);
  const SEED = (() => {
    const i = SPEC_134.indexOf("* *(plugins)* **Claude Code's plugins: a pinned, read-only seed.**");
    return i < 0 ? '' : SPEC_134.slice(i, SPEC_134.indexOf('\n* **Network.**', i)).replace(/\s+/g, ' ');
  })();
  const catalog = JSON.parse(fs.readFileSync(path.join(REPO, 'templates/claude-plugins-catalog.json'), 'utf8')) as {
    plugins: Record<string, { skills: string[]; skillLicenses: Record<string, string | null> }>;
  };
  const example = catalog.plugins['example-skills@anthropic-agent-skills'];
  const kept = example.skills.filter((s) => ['Apache-2.0', 'MIT'].includes(example.skillLicenses[s] ?? ''));
  const leftOut = example.skills.filter((s) => !kept.includes(s));
  /** A message spec §13.4 quotes, found by its start and its end (whitespace collapsed). */
  const specQuote = (start: string, end: string) => {
    const i = SEED.indexOf(start);
    const j = SEED.indexOf(end, i);
    expect(i, `spec §13.4 quotes "${start}"`).toBeGreaterThanOrEqual(0);
    expect(j, end).toBeGreaterThan(i);
    return SEED.slice(i, j + end.length);
  };
  const sec = () => section(md('cloud'), /^Plugins and skills in your workspace$/);
  const NUMBER = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

  it('cloud.md has the section under "The agent in your workspace"', () => {
    expect(sec()).not.toBe('');
    const agent = section(md('cloud'), /^The agent in your workspace$/);
    expect(agent).toContain('### Plugins and skills in your workspace');
  });

  it('names frontend-design and exactly the example skills the image keeps; the left-out ones with their reason', () => {
    const text = plain(sec());
    expect(text).toContain('frontend-design');
    const list = /example-skills with (\w+) of Anthropic's example skills — ([^.]+)\./.exec(text);
    expect(list, 'the list of example skills').not.toBeNull();
    expect(list![1]).toBe(NUMBER[kept.length]);
    expect(list![2].replace(/ and /, ', ').split(', ').map((s) => s.trim())).toEqual(kept);
    for (const s of leftOut) expect(text, s).toMatch(new RegExp(`${s} \\(it has no licence\\)`));
    // the same count as spec §13.4's *What is in it*
    expect(SEED).toContain(`\`example-skills\` has these ${NUMBER[kept.length]} skills`);
  });

  it('the reason is halugraph.com\'s Apache-2.0 / MIT rule (the fonts\' licence allows passing them on), and the one file without a licence is named', () => {
    const text = plain(sec());
    expect(text).not.toMatch(/licences allow halugraph\.com to pass on/);
    expect(text).toMatch(/a workspace holds only files under the Apache License 2\.0 or the MIT License \(halugraph\.com's choice\)/);
    expect(SEED).toContain('under the SIL Open Font License 1.1, which is neither Apache-2.0 nor MIT');
    expect(text).toContain("canvas-design's fonts (SIL Open Font License)");
    // spec §13.4: the skills marketplace's manifest is the one file without a licence; the user doc says so
    expect(SEED).toContain("**The one file without a licence** is `anthropics/skills`' manifest `.claude-plugin/marketplace.json`");
    expect(text).toMatch(/plus one without a licence that Claude Code needs to load them: the example skills' catalogue index \(marketplace\.json/);
  });

  it('which official plugins a workspace refuses: those whose files are in the official catalogue itself (three of More plugins you can add); figma comes from its maker\'s repository', () => {
    const text = plain(sec());
    // agent.md's table, and where each of its plugins lives in the official catalogue at the catalogue's commit
    // (upstream's marketplace.json: `./plugins/…` or `./external_plugins/…` in the repository, else a `url` source)
    const IN_CATALOGUE = ['playground', 'typescript-lsp', 'context7'];
    const ELSEWHERE = ['figma'];
    const table = [...section(md('agent'), /^More plugins you can add$/).matchAll(/^\| `([a-z0-9-]+)@claude-plugins-official` \|/gm)].map((m) => m[1]);
    expect([...table].sort()).toEqual([...IN_CATALOGUE, ...ELSEWHERE].sort());
    const refused = plain(sec().split('\n* ').find((b) => b.startsWith("**Plugins kept in Anthropic's official catalogue itself cannot be installed here**")) ?? '');
    expect(refused, 'the refusal bullet').not.toBe('');
    for (const p of IN_CATALOGUE) expect(refused, p).toContain(p);
    const elsewhere = /Most entries of that catalogue, ([^;]*) come from their makers' own repositories/.exec(refused)?.[1] ?? '';
    for (const p of ELSEWHERE) expect(elsewhere, p).toContain(p);
    expect(text).not.toMatch(/the ones in More plugins you can add included|A few\s+entries of that catalogue/);
    // spec §13.4 counts them
    expect(SEED).toMatch(/52 of the manifest's 315 entries/);
    const pointer = section(md('agent'), /^Skills and plugins$/).split('\n\n').find((p) => p.includes('cloud.md#plugins-and-skills-in-your-workspace')) ?? '';
    expect(plain(pointer)).not.toMatch(/most other plugins cannot be installed/);
    expect(plain(pointer)).toMatch(/the other plugins kept in Anthropic's official catalogue itself \(playground, typescript-lsp and context7 below among them\) cannot be installed there/);
  });

  it('a workspace made before the plugins were built in; nothing promised about downloads into the home that was not measured', () => {
    const text = plain(sec());
    expect(text).toMatch(/A workspace made before the plugins were built in switches to the built-in copy as well/);
    // measured on a similar home (spec §13.4), not yet on halugraph.com itself (§13.12)
    expect(text).toMatch(/switches to the built-in copy as well \(tried on a similar home, not on halugraph\.com yet\)/);
    expect(SEED).toContain('**A home made before the seed**');
    expect(text).not.toMatch(/nothing is downloaded into your home/);
  });

  it('the version moves with halugraph.com; nothing to install; the measured messages, quoted as spec §13.4 quotes them', () => {
    const text = plain(sec());
    expect(text).toMatch(/fixed version that changes only when halugraph\.com is updated/);
    expect(text).toMatch(/there is nothing to install/);
    // another official plugin, the document skills, an update, the expected plugin error
    const sourcePath = 'Source path does not exist: /opt/claude-plugins/marketplaces/claude-plugins-official/plugins/';
    expect(SEED).toContain(sourcePath);
    expect(text).toContain(sourcePath);
    expect(text).toContain(plain(specQuote("Marketplace 'anthropic-agent-skills' is seed-managed", 'update the seed.')));
    expect(SEED).toContain('Successfully installed plugin:');
    expect(text).toContain('Successfully installed');
    expect(SEED).toContain('✘ failed to load');
    expect(text).toContain('✘ failed to load');
    expect(SEED).toContain('Path not found:');
    expect(text).toContain('Path not found: …/skills/xlsx');
    // the left-out skill's empty folder: no plugin error (spec §13.4 measured "No plugin errors" in /plugin)
    expect(SEED).toContain('("No plugin errors")');
    expect(text).toMatch(/an empty folder stands in for it, so Claude Code's \/plugin screen shows no plugin error/);
    expect(text).not.toContain('Errors (1)');
    expect(text).toMatch(/document skills[^.]*their licence allows no copies/);
    // the measured remedy for an installed document-skills: uninstall it (never the unmeasured local disable)
    const uninstall = 'claude plugin uninstall document-skills@anthropic-agent-skills';
    expect(SEED).toContain(`\`${uninstall}\``);
    expect(text).toContain(uninstall);
    expect(SEED).toContain('✔ Successfully uninstalled plugin: document-skills (scope: user)');
    expect(text).toContain('✔ Successfully uninstalled plugin: document-skills');
    expect(sec()).not.toMatch(/disable\s+document-skills/);
    // never the install lines of the two default plugins: a workspace has them already
    for (const id of PLUGIN_IDS) expect(sec(), id).not.toContain(`claude plugin install ${id}`);
    expect(links(sec(), 'cloud')).toContainEqual({ page: 'agent', anchor: 'more-plugins-you-can-add' });
  });

  it('agent.md › Skills and plugins points at it in one line; troubleshooting has the workspace\'s document-skills failure (uninstall) and install refusal', () => {
    const agent = section(md('agent'), /^Skills and plugins$/);
    const pointer = agent.split('\n\n').filter((p) => p.includes('cloud.md#plugins-and-skills-in-your-workspace'));
    expect(pointer).toHaveLength(1);
    expect(plain(pointer[0])).toMatch(/^On halugraph\.com both plugins are built into your workspace/);
    expect(links(agent, 'agent')).toContainEqual({ page: 'cloud', anchor: 'plugins-and-skills-in-your-workspace' });
    const trouble = section(md('troubleshooting'), /^Claude Code lists a plugin problem$/);
    expect(plain(trouble)).toMatch(/On halugraph\.com, document-skills "✘ failed to load" with Path not found: …\/skills\/xlsx/);
    expect(plain(trouble)).toContain('claude plugin uninstall document-skills@anthropic-agent-skills removes it');
    expect(plain(trouble)).not.toContain('doc-coauthoring');
    expect(plain(trouble)).toMatch(/On halugraph\.com, "Source path does not exist"/);
    expect(links(trouble, 'troubleshooting')).toContainEqual({ page: 'cloud', anchor: 'plugins-and-skills-in-your-workspace' });
  });
});
