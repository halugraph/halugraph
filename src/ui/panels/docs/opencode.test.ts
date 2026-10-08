/**
 * *(OpenCode, spec §6.5, §11.10)* What docs/user/agent.md says about OpenCode's permissions is computed here from the
 * seeded `templates/project/opencode.json` with the copy of OpenCode's matcher (`templates/opencodeRules.ts`): every
 * command the page says runs without asking is allowed, every one it says asks is asked (POSIX and Windows matching),
 * every file it lists is edited, refused or asked about as it says, *(OpenCode denies)* every command it says it
 * never runs is denied — and the blocks it tells the owner of an own `opencode.json` to paste are exactly the
 * template's. A change to the template fails here until the docs follow.
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bashVerdict, evaluate, fileRules, toolVerdict, wildcardMatch, type OpencodeConfigRules } from '../../../../templates/opencodeRules';
import { DOC_PAGES } from './content';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const source = (rel: string) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const md = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p;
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

/** Inline code spans of a piece of markdown (no fenced blocks). */
const spans = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/** Text without markdown emphasis / code marks, whitespace collapsed. */
const plain = (s: string) => s.replace(/[*_`]/g, '').replace(/\s+/g, ' ');

/** The bullet (with its continuation lines) that starts with `**<lead>**`. */
function bullet(text: string, lead: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`* **${lead}**`));
  if (start === -1) return '';
  const end = lines.findIndex((l, i) => i > start && !/^ {2}\S/.test(l));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** A documented example made concrete: `…` → an argument / a file, `<id>` → a compile id. */
const concrete = (example: string) => example.replace(/<id>/g, '20261003-101500').replace(/…/g, 'x').trim();

const TEMPLATE = JSON.parse(source('templates/project/opencode.json')) as OpencodeConfigRules & Record<string, unknown>;
const BUILD = fileRules(TEMPLATE, 'build');
const HEADING = /^OpenCode's permissions$/;

describe("docs/user/agent.md › OpenCode's permissions (computed from opencode.json)", () => {
  const perms = () => section(md('agent').markdown, HEADING);

  it('has the section, and the agent page and the launcher page link to it', () => {
    expect(perms()).not.toBe('');
    const links = [md('agent').markdown, md('terminal-and-agents').markdown].join('\n');
    expect(links).toMatch(/\]\((?:agent\.md)?#opencodes-permissions\)/);
  });

  it.each(['linux', 'win32'] as const)('commands it says run without asking are allowed, the ones it says ask are asked (%s matching)', (platform) => {
    const allowed = spans(bullet(perms(), 'Commands that run without asking:'));
    const asked = spans(bullet(perms(), 'Commands that ask first:'));
    expect(allowed.length).toBeGreaterThan(8);
    expect(asked.length).toBeGreaterThan(3);
    for (const c of allowed) expect(bashVerdict(concrete(c), BUILD, platform), c).toBe('allow');
    for (const c of asked) expect(bashVerdict(concrete(c), BUILD, platform), c).toBe('ask');
    // and the agent's own client, in its Windows spelling too
    expect(bashVerdict('tools/cmd/halugraph-client wait', BUILD, platform)).toBe('allow');
  });

  it.each(['linux', 'win32'] as const)('(review) never calls the allowed commands read-only: OpenCode matches a command with its redirections, so the page\'s example of a command that writes runs without asking (%s matching), and the file rules are said to cover its edit tools only', (platform) => {
    const allowedBullet = plain(bullet(perms(), 'Commands that run without asking:'));
    expect(allowedBullet).not.toMatch(/only read|read-only/);
    // the page's own examples of commands that write a file (a redirection) run without a question
    const writes = spans(perms()).filter((c) => /\s>>?\s/.test(c));
    expect(writes.length).toBeGreaterThan(0);
    for (const c of writes) expect(bashVerdict(concrete(c), BUILD, platform), c).toBe('allow');
    // …also into a file the edit rules refuse, and the other writers the review named (recorded, as documented)
    for (const c of ['echo x > assets/x.png', 'printf x >> AGENTS.md', 'sort -o AGENTS.md x', 'uniq a b', 'rg --pre cat x']) expect(bashVerdict(c, BUILD, platform), c).toBe('allow');
    expect(evaluate('edit', 'assets/x.png', BUILD).action).toBe('deny');
    expect(plain(perms())).toMatch(/edit tools?, not (to )?what a command writes/);
  });

  it.each(['linux', 'win32'] as const)("*(OpenCode denies)* commands it says it never runs are denied (%s matching), and the page points to what a denial means", (platform) => {
    const never = bullet(perms(), 'Commands it never runs:');
    const commands = spans(never).filter((c) => !c.endsWith('.json'));
    expect(commands.length).toBeGreaterThan(5);
    for (const c of commands) expect(bashVerdict(concrete(c), BUILD, platform), c).toBe('deny');
    // the same as Claude Code: the global, Python and browser installs and another agent's run of spec §2.1
    for (const w of ['npm', 'pip', 'uv', 'pipx', 'playwright', 'claude', 'codex', 'opencode']) expect(commands.some((c) => c.split(' ')[0] === w || c.includes(` ${w} `)), w).toBe(true);
    expect(never).toMatch(/\]\(troubleshooting\.md#a-command-was-denied\)/);
  });

  it('*(OpenCode denies)* troubleshooting: a denied command names OpenCode\'s message and opencode.json', () => {
    const denied = plain(section(md('troubleshooting').markdown, /^A command was denied$/));
    expect(denied).toContain('OpenCode');
    expect(denied).toContain('prevents you from using this specific tool call');
    expect(denied).toContain('opencode.json');
  });

  it('files it says are edited / refused / asked about are so', () => {
    const cases: [string, 'allow' | 'deny' | 'ask'][] = [
      ['Files it edits without asking:', 'allow'],
      ['Files it never edits:', 'deny'],
      ['Files it asks before editing:', 'ask'],
    ];
    for (const [lead, action] of cases) {
      const files = spans(bullet(perms(), lead)).filter((f) => !/\s/.test(f));
      expect(files.length, lead).toBeGreaterThan(1);
      for (const f of files) expect(evaluate('edit', concrete(f), BUILD).action, `${lead} ${f}`).toBe(action);
    }
  });

  it("the subagents and plan mode as opencode.json limits them; the halugraph tools; other servers' tools stay allowed (no rule names them)", () => {
    const text = plain(perms());
    for (const w of ['explore', 'general', 'plan', '.opencode/plans/']) expect(text, w).toContain(w);
    expect(spans(perms())).toContain('halugraph_…');
    expect(toolVerdict('halugraph_wait_for_event', BUILD)).toBe('allow');
    expect(toolVerdict('halugraph_wait_for_event', fileRules(TEMPLATE, 'general'))).toBe('hidden');
    expect(bashVerdict('tools/cmd/halugraph-client wait', fileRules(TEMPLATE, 'general'))).toBe('deny');
    expect(evaluate('edit', '.opencode/plans/a.md', fileRules(TEMPLATE, 'plan')).action).toBe('allow');
    expect(evaluate('edit', 'agents/memory.md', fileRules(TEMPLATE, 'plan')).action).toBe('deny');
    // the owner's decision: another MCP server's tools keep OpenCode's default (allowed) — the file has no rule for them
    expect(fileRules(TEMPLATE, 'build').some((r) => wildcardMatch('github_create_issue', r.permission))).toBe(false);
    expect(text).toMatch(/other MCP servers[^.]*allowed/i);
  });

  it('your own OpenCode settings: what still holds, and agent.build.permission for a deny that must; a custom agent; a nested project', () => {
    const text = plain(perms());
    expect(text).toContain('~/.config/opencode/opencode.json');
    expect(text).toContain('agent.build.permission');
    expect(text).toMatch(/"permission": "ask"/);
    expect(text).toMatch(/custom agent|agent of your own/i);
    expect(text).toMatch(/inside a larger git repository/i);
    // the sample with agent.build.permission is valid JSON with a deny under build
    const sample = [...perms().matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => JSON.parse(m[1]) as { agent?: { build?: { permission?: { bash?: Record<string, string> } } } });
    expect(sample.some((j) => Object.values(j.agent?.build?.permission?.bash ?? {}).includes('deny'))).toBe(true);
  });

  it('a project with its own opencode.json: the blocks to paste are exactly the template\'s (key order included: the last matching rule wins)', () => {
    const own = section(md('agent').markdown, /^A project with its own opencode\.json$/);
    expect(own).not.toBe('');
    const block = /```json\n([\s\S]*?)\n```/.exec(own)?.[1];
    expect(block, 'a ```json block to paste').toBeTruthy();
    const pasted = JSON.parse(block!) as Record<string, unknown>;
    const { $schema: _schema, ...rest } = TEMPLATE;
    expect(JSON.stringify(pasted)).toBe(JSON.stringify(rest));
    // an older project gets the whole file from `halugraph init .`, and the .gitignore line by hand
    expect(plain(own)).toContain('halugraph init .');
    expect(plain(own)).toContain('.opencode/plans/');
    expect(source('templates/project/_gitignore')).toMatch(/^\.opencode\/plans\/$/m);
  });
});
