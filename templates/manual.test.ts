/**
 * *(manual split, spec §2.3)* The project template's agent manual as an index: `AGENTS.md` keeps THE LOOP, every rule the
 * loop and its safety need, and its thirteen headings (an API: the server's texts, the frozen MCP relay, the client's
 * `--help`, `tools/doc` and `process/` cite them); the rest lives in `process/client.md` (the client's commands with
 * every flag) and `process/agent-<agent>.md` (each agent's own notes, loaded by that agent's own mechanism).
 *
 *  1. the seeded `AGENTS.md` has exactly the headings of spec §2.3's table, in order;
 *  2. each section still holds what its citations rely on (a needle list per heading);
 *  3. every "AGENTS.md §N" in the template, the server's texts, the relay and the client resolves — the server's,
 *     relay's and client's to the topic they cite it for — and the moved files name the file of every `§N`;
 *  4. every path the manual and the notes name exists in the template;
 *  5. each notes file has its loader and each loader its file (spec §2.3's file table, `AGENT_NOTES`);
 *  6. no import syntax in `AGENTS.md`;
 *  7. the notes: lead agent only, defer to `AGENTS.md`, no loop command, no section number, their own MCP names;
 *  8. the budgets of `agentsMdBudget.ts` (and spec §2.3 names the same numbers);
 *  9. the index names every top-level `process/*.md`;
 * 10. the mixed state: the manuals at d40f3a4 (before M6) and 34c5c1d (before OpenCode) next to the files `halugraph
 *     init` adds to such a project — needs the repository's history (skipped in a shallow clone; the title says so);
 * 11. what left AGENTS.md (promoting a recurring custom port, TypeScript errors, when to `ask`, "explain the rest",
 *     `errors clear`) is still where the agent reads it, on the path where it matters.
 *
 * The opt-in load check with the real CLIs and fake models is `manual-load.test.ts`.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_NOTES, AGENT_NOTES_BUDGET, AGENTS_MD_BUDGET, CLIENT_MD_BUDGET, SESSION_MANUAL_BUDGET } from './agentsMdBudget';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');
const REPO = path.join(HERE, '..');
const SPEC = fs.readFileSync(path.join(REPO, 'docs', 'spec.md'), 'utf8');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');
/** A template file's text, or '' when it is missing (each test then fails for its own reason). */
const readOrEmpty = (rel: string) => (fs.existsSync(path.join(ROOT, ...rel.split('/'))) ? read(rel) : '');
/** A project path (`.claude/x`) → its template path (`_claude/x`). */
const templatePath = (rel: string) => rel.replace(/(^|\/)\.(?=[a-z])/g, '$1_');
const exists = (rel: string) => fs.existsSync(path.join(ROOT, ...rel.split('/'))) || fs.existsSync(path.join(ROOT, ...templatePath(rel).split('/')));
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');

const AGENTS = read('AGENTS.md');
const CLAUDE = read('CLAUDE.md');
const OPENCODE = JSON.parse(read('opencode.json')) as { instructions?: string[] };
const CLIENT_MD = readOrEmpty('process/client.md');
const MOVED = ['process/client.md', ...AGENT_NOTES.map((n) => n.file)];

// ---------------------------------------------------------------------------
// Spec §2.3 (parsed)
// ---------------------------------------------------------------------------

/** The markdown section starting at `heading` up to the next heading of the same or a higher level ('' when missing). */
function specSection(heading: string): string {
  const start = SPEC.indexOf(heading);
  if (start < 0) return '';
  const level = /^#+/.exec(heading)![0].length;
  const rest = SPEC.slice(start + heading.length);
  const next = rest.search(new RegExp(`\\n#{1,${level}} `));
  return next < 0 ? rest : rest.slice(0, next);
}

/** The rows (cells trimmed) of the markdown table whose header line starts with `header`, header and separator removed (none when missing). */
function tableAfter(text: string, header: string): string[][] {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(header));
  if (at < 0) return [];
  const rows: string[][] = [];
  for (const line of lines.slice(at + 2)) {
    if (!line.startsWith('|')) break;
    rows.push(line.replace(/\\\|/g, '\u0000').split('|').slice(1, -1).map((c) => c.replace(/\u0000/g, '|').trim()));
  }
  return rows;
}

const S23 = specSection('### 2.3 The agent manual');
/** `| heading (after `## `) | since | keeps |`: [heading, since, keeps]. */
const HEADINGS = tableAfter(S23, '| heading (after `## `) | since | keeps |');
/** `| file | holds | how it is loaded |`: [file, holds, loader]. */
const FILES = tableAfter(S23, '| file | holds | how it is loaded |');

/** Spec §6.2's event types and §6.1's client commands (with their sub-commands and aliases). */
const EVENTS = tableAfter(specSection('### 6.2 Events'), '| type |').map(([type]) => type.replace(/`/g, ''));
function specCommands(): { commands: string[]; subs: Map<string, string[]>; aliases: [string, string][] } {
  const commands: string[] = [];
  const subs = new Map<string, string[]>();
  const aliases: [string, string][] = [];
  for (const [cell] of tableAfter(specSection('### 6.1 Client'), '| command |')) {
    const forms = [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const form of forms) {
      const [cmd, second] = form.split(/\s+/);
      if (!commands.includes(cmd)) commands.push(cmd);
      if (second && /^[a-z]+$/.test(second)) subs.set(cmd, [...(subs.get(cmd) ?? []), second].filter((s, i, a) => a.indexOf(s) === i));
    }
    if (/^`[a-z-]+` \/ `[a-z-]+`$/.test(cell)) aliases.push([forms[0], forms[1]]);
  }
  return { commands, subs, aliases };
}
const SPEC_COMMANDS = specCommands();

// ---------------------------------------------------------------------------
// The seeded manual, by section
// ---------------------------------------------------------------------------

/** The `## ` headings of a manual (text after `## `), in order. */
const headingsOf = (manual: string) => manual.split('\n').filter((l) => l.startsWith('## ')).map((l) => l.slice(3));

/** Section `n` of a manual: from its `## n. ` heading to the next `## `. */
function section(manual: string, n: number): string {
  const start = manual.search(new RegExp(`^## ${n}\\. `, 'm'));
  expect(start, `## ${n}.`).toBeGreaterThanOrEqual(0);
  const next = manual.indexOf('\n## ', start + 3);
  return next < 0 ? manual.slice(start) : manual.slice(start, next);
}

// ---------------------------------------------------------------------------
// Citations (a pure checker: test 3 runs it on the real sources and on a mutated copy in memory)
// ---------------------------------------------------------------------------

/** A citation of a markdown file's section: `AGENTS.md §2`, `` `AGENTS.md` §13 ``, `§3 of AGENTS.md` (also across a line break). */
interface Citation {
  file: string;
  section: number;
  /** Where the `§` is in the text. */
  index: number;
}

const MD_PATH = '((?:[\\w.-]+/)*[\\w.-]+\\.md)';

/** Every section citation in `text`, in order. */
function citations(text: string): Citation[] {
  const out: Citation[] = [];
  for (const m of text.matchAll(new RegExp(`(\`?)${MD_PATH}\\1(?:'s)?\\s+(§)(\\d+)`, 'g'))) {
    out.push({ file: m[2], section: Number(m[4]), index: m.index + m[0].length - m[4].length - 1 });
  }
  for (const m of text.matchAll(new RegExp(`(§)(\\d+)\\s+of\\s+(\`?)${MD_PATH}\\3`, 'g'))) out.push({ file: m[4], section: Number(m[2]), index: m.index });
  return out.sort((a, b) => a.index - b.index);
}

/** The heading a citation of `AGENTS.md` points at in a manual with these headings (undefined: none). */
function resolve(c: Citation, headings: string[]): string | undefined {
  return headings.find((h) => h.startsWith(`${c.section}. `));
}

/** The `§` signs in `text` that no citation names a file for. */
function bareSections(text: string): number[] {
  const cited = new Set(citations(text).map((c) => c.index));
  return [...text.matchAll(/§/g)].map((m) => m.index).filter((i) => !cited.has(i));
}

const isAgentsMd = (c: Citation) => path.posix.basename(c.file) === 'AGENTS.md';

/**
 * What the server's texts, the frozen relay and the client's `--help` cite each section for: the words next to the
 * citation, and what that section of the seeded manual must hold. A section with no pin is never cited there.
 */
const CODE_PINS: Record<number, { context: RegExp; needle: string }> = {
  1: { context: /hello/, needle: 'hello --name' },
  2: { context: /loop|wait/i, needle: 'Never end the loop' },
  5: { context: /message|asks|graphs by default/i, needle: 'graphs/<name>.yml' },
  8: { context: /command/i, needle: 'Exit codes' },
  9: { context: /ping --wait|not running/, needle: 'ping --wait 540' },
  12: { context: /codex|session ID|--timeout 280/i, needle: '--timeout 280' },
  13: { context: /MCP|tool/, needle: 'wait_for_event' },
};

/** The problems of the `AGENTS.md` citations in a source the server, the relay or the client ships (empty: none). */
function codeCitationProblems(name: string, text: string, manual: string): string[] {
  const problems: string[] = [];
  for (const c of citations(text).filter(isAgentsMd)) {
    const near = flat(text.slice(Math.max(0, c.index - 160), c.index + 80));
    const pin = CODE_PINS[c.section];
    if (!pin) problems.push(`${name}: AGENTS.md §${c.section} has no topic pin ("${near}")`);
    else if (!pin.context.test(near)) problems.push(`${name}: AGENTS.md §${c.section} cited for something else ("${near}")`);
    else if (!resolve(c, headingsOf(manual))) problems.push(`${name}: AGENTS.md §${c.section} does not exist`);
    else if (!section(manual, c.section).includes(pin.needle)) problems.push(`${name}: AGENTS.md §${c.section} lost "${pin.needle}"`);
  }
  return problems;
}

/** Every agent-facing text file of the template (markdown, the Codex files), project-relative. */
function templateTexts(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(ROOT, abs).split(path.sep).join('/');
      if (e.isDirectory()) walk(abs);
      else if (rel.endsWith('.md') || rel.startsWith('_codex/')) out.push(rel);
    }
  };
  walk(ROOT);
  return out.sort();
}

/** The sources outside the manual that cite it and reach every project, old or new. */
const CODE_SOURCES: Record<string, string> = {
  'src/server/instructions.ts': fs.readFileSync(path.join(REPO, 'src', 'server', 'instructions.ts'), 'utf8'),
  'tools/cmd/halugraph-mcp.mjs': read('tools/cmd/halugraph-mcp.mjs'),
  'tools/cmd/halugraph-client': read('tools/cmd/halugraph-client'),
};

// ---------------------------------------------------------------------------

describe('1. the headings are an API (spec §2.3)', () => {
  it("the seeded AGENTS.md has exactly the thirteen headings of spec §2.3's table, in order", () => {
    expect(HEADINGS.map(([h]) => h)).toHaveLength(13);
    expect(headingsOf(AGENTS)).toEqual(HEADINGS.map(([h]) => h));
    HEADINGS.forEach(([h], i) => expect(h, h).toMatch(new RegExp(`^${i + 1}\\. `)));
  });
});

describe('2. each section keeps what its citations rely on', () => {
  const NEEDLES: Record<number, (string | RegExp)[]> = {
    1: ['hello --name "Claude Code"', '--name Codex', '--name OpenCode', 'agents/memory.md', 'status agent "Ready" --state idle', 'notify "Agent ready"', 'THE LOOP', '§13'],
    2: ['600000', '--timeout 100', '--timeout 280', 'Never end the loop', 'Re-read `AGENTS.md`', 'exits with code `2`', 'hand it to a background task', 'moved to the background', 'end your turn', /task\s+notification/, /`message` or\s+`answer`/, 'Never start a second'],
    3: [...EVENTS.map((e) => new RegExp(`^\\| \`${e}\` \\|`, 'm')), 'tools/cmd/halugraph-client events', '`cancel`', '`task start "<title>"`', '`--compile <id>`', 'Only you `wait`, `ask` and write `agents/memory.md`'],
    4: ['**Status discipline**', '"answered"', '"pending"', '"cancelled"'],
    5: ['**Work in graphs by default** (`process/graphs.md`)', 'halugraph-client edit --file agents/tmp/edit.json', '`maps/main`', 'graph <name> --resolved', 'graphs/<name>.yml', 'validate --graph', 'process/node-authoring.md', 'errors list', 'Compile (F5)', 'git commit', 'git push', 'git reset'],
    6: ['`error`', 'plan.md', '`ask`'],
    7: ['| path | owner | your rights |', '| `graphs/` | the user and you |', '| `nodes/` | the user | edit **only** when a `message` asks for it |', 'agents/compiles/<id>/input/', '`util/`', '**Memory.**'],
    8: ['Exit codes', '`127`', '**Browsers.**'],
    9: ['ping --wait 540', '600000'],
    10: ['- [ ]'],
    11: ['**Bash tool**', 'Git Bash', 'tools\\cmd\\halugraph-client.cmd', '`127`'],
    // codex.test.ts' needles, each on one line (they are matched raw)
    12: ['tools/cmd/halugraph-client hello --name Codex', 'tools/cmd/halugraph-client wait --timeout 280', 'ping --wait 280', 'Process running with session ID N', 'never start a second `wait`', '.codex/rules/halugraph.rules', 'trust', 'cannot reach halugraph from inside the Codex sandbox'],
    13: ['`hello`', 'wait_for_event', 'Never two', 'set_status', '§9'],
  };

  it.each(Object.keys(NEEDLES).map(Number))('§%i', (n) => {
    const s = section(AGENTS, n);
    for (const needle of NEEDLES[n]) {
      if (typeof needle === 'string') expect(s, `§${n}: ${needle}`).toContain(needle);
      else expect(s, `§${n}: ${needle}`).toMatch(needle);
    }
  });

  it('§8 names every client command of spec §6.1 (`cmd`, `cmd a|b…` with every sub-command, `info` (`project`))', () => {
    const s8 = section(AGENTS, 8);
    for (const cmd of SPEC_COMMANDS.commands) {
      const forms = [...s8.matchAll(new RegExp(`\`${cmd}((?: [a-z]+(?:\\|[a-z]+)*)?)\``, 'g'))].map((m) => m[1].trim());
      expect(forms.length, `§8 names \`${cmd}\``).toBeGreaterThan(0);
      const subs = SPEC_COMMANDS.subs.get(cmd);
      if (subs) expect(forms.some((f) => subs.every((s) => f.split('|').includes(s))), `§8: \`${cmd} ${subs.join('|')}\``).toBe(true);
    }
    expect(SPEC_COMMANDS.aliases).toContainEqual(['info', 'project']);
    for (const [cmd, alias] of SPEC_COMMANDS.aliases) expect(s8).toContain(`\`${cmd}\` (\`${alias}\`)`);
    expect(s8).toContain('process/client.md');
  });
});

describe('3. every citation resolves', () => {
  const headings = headingsOf(AGENTS);

  it('the checker: citation forms, across line breaks, and the § signs no file is named for', () => {
    const s = 'see AGENTS.md §2 and `AGENTS.md` §13, §3 of AGENTS.md, AGENTS.md\n§8';
    expect(citations(s).map((c) => [c.file, c.section, s[c.index]])).toEqual([
      ['AGENTS.md', 2, '§'],
      ['AGENTS.md', 13, '§'],
      ['AGENTS.md', 3, '§'],
      ['AGENTS.md', 8, '§'],
    ]);
    expect(bareSections(s)).toEqual([]);
    expect(citations('process/compile.md §4.1 and tools/doc/halugraph-mcp.md §2')).toMatchObject([{ file: 'process/compile.md', section: 4 }, { file: 'tools/doc/halugraph-mcp.md', section: 2 }]);
    expect(bareSections('(§4) and AGENTS.md §6, process/compile.md §2')).toEqual([1]);
    expect(resolve({ file: 'AGENTS.md', section: 13, index: 0 }, headings)).toBe('13. MCP tools');
    expect(resolve({ file: 'AGENTS.md', section: 14, index: 0 }, headings)).toBeUndefined();
  });

  it('the template: every "AGENTS.md §N" names one of the thirteen sections', () => {
    const problems: string[] = [];
    for (const rel of templateTexts()) {
      for (const c of citations(read(rel)).filter(isAgentsMd)) if (c.section < 1 || c.section > 13 || !resolve(c, headings)) problems.push(`${rel}: AGENTS.md §${c.section}`);
    }
    expect(problems).toEqual([]);
  });

  it("the server's texts, the relay and the client cite each section for what it holds", () => {
    const all = Object.entries(CODE_SOURCES).flatMap(([name, text]) => {
      expect(citations(text).filter(isAgentsMd).length, `${name} cites AGENTS.md`).toBeGreaterThan(0);
      return codeCitationProblems(name, text, AGENTS);
    });
    expect(all).toEqual([]);
  });

  it('negative case: a server text that cites the wrong section is reported (a copy in memory; no file is touched)', () => {
    const source = CODE_SOURCES['src/server/instructions.ts'];
    expect(source).toContain('Do what it asks (AGENTS.md §5):');
    expect(codeCitationProblems('instructions.ts', source.replace('(AGENTS.md §5)', '(AGENTS.md §6)'), AGENTS)).toEqual([expect.stringContaining('AGENTS.md §6 has no topic pin')]);
    expect(source).toContain('Run the loop from AGENTS.md §2 and');
    expect(codeCitationProblems('instructions.ts', source.replace('Run the loop from AGENTS.md §2 and', 'Run the loop from AGENTS.md §9 and'), AGENTS)).toEqual([expect.stringContaining('AGENTS.md §9 cited for something else')]);
    // and a manual that lost what a section is cited for
    expect(codeCitationProblems('instructions.ts', source, AGENTS.replace('Never end the loop', 'Keep looping'))).toContainEqual(expect.stringContaining('AGENTS.md §2 lost'));
  });

  it('the moved files name the file of every §N, and cite only the AGENTS.md sections every manual since the rebrand has (§1–§12)', () => {
    for (const rel of MOVED) {
      const text = read(rel);
      expect(bareSections(text), `${rel}: a § without its file`).toEqual([]);
      for (const c of citations(text).filter(isAgentsMd)) expect(c.section, `${rel}: AGENTS.md §${c.section}`).toBeLessThanOrEqual(12);
    }
    // text that moved out of AGENTS.md is cited by its file, never as a section of AGENTS.md
    expect(CLIENT_MD).toMatch(/\(AGENTS\.md §4\)/);
    expect(CLIENT_MD).toMatch(/\(AGENTS\.md §6\)/);
  });
});

describe('4. the paths the manual and the notes name exist', () => {
  it('every process/…md, tools/doc/…md and agents/… path', () => {
    const missing: string[] = [];
    for (const rel of ['AGENTS.md', ...AGENT_NOTES.map((n) => n.file)]) {
      const text = read(rel);
      for (const m of text.matchAll(/\b((?:process|tools\/doc)\/[\w<> /.-]*?\.md|agents\/[\w<>./-]*)/g)) {
        const p = m[1];
        if (p === 'tools/doc/<name>.md') continue; // the tools/doc ↔ tools/cmd convention (§8), not a file
        if (p === 'process/agent-<your agent>.md') {
          for (const n of AGENT_NOTES) if (!exists(n.file)) missing.push(`${rel}: ${n.file}`);
          continue;
        }
        if (p.startsWith('agents/')) {
          // the agent writes inside these folders (agents/notes/pending.md, agents/compiles/<id>/…): the folder exists
          const top = p.split('/').slice(0, 2).join('/');
          if (!exists(top)) missing.push(`${rel}: ${p}`);
          continue;
        }
        if (/[<> ]/.test(p) || !exists(p)) missing.push(`${rel}: ${p}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('5. every notes file has its loader, and every loader its file', () => {
  it('CLAUDE.md: "@AGENTS.md", "@process/agent-claude-code.md" and one explanatory line', () => {
    const lines = CLAUDE.split('\n').filter((l) => l.trim() !== '');
    expect(lines).toHaveLength(3);
    expect(lines.slice(0, 2)).toEqual(['@AGENTS.md', '@process/agent-claude-code.md']);
    expect(lines[2].length).toBeGreaterThan(20);
    expect(lines[2]).not.toMatch(/^@/);
  });

  it('opencode.json: "instructions": ["process/agent-opencode.md"]', () => {
    expect(OPENCODE.instructions).toEqual(['process/agent-opencode.md']);
  });

  it('AGENTS.md §12 names process/agent-codex.md', () => {
    expect(section(AGENTS, 12)).toContain('`process/agent-codex.md`');
  });

  it('AGENT_NOTES = the notes files = what the loaders load, both ways', () => {
    const loaded = (loader: string): string[] => {
      if (loader === 'CLAUDE.md') return CLAUDE.split('\n').filter((l) => /^@process\//.test(l)).map((l) => l.slice(1));
      if (loader === 'opencode.json') return OPENCODE.instructions ?? [];
      return [...section(AGENTS, 12).matchAll(/`(process\/agent-[a-z-]+\.md)`/g)].map((m) => m[1]);
    };
    for (const n of AGENT_NOTES) {
      expect(exists(n.file), n.file).toBe(true);
      expect(loaded(n.loader), `${n.loader} loads ${n.file}`).toEqual([n.file]);
    }
    const files = fs.readdirSync(path.join(ROOT, 'process')).filter((f) => /^agent-.*\.md$/.test(f)).map((f) => `process/${f}`);
    expect(files.sort()).toEqual(AGENT_NOTES.map((n) => n.file).sort());
  });

  it("spec §2.3's file table: every file exists, its loader is the template's, and its notes rows = AGENT_NOTES", () => {
    const listed = FILES.map(([f]) => f.replace(/`/g, ''));
    expect([...listed].sort()).toEqual(['AGENTS.md', 'process/client.md', ...AGENT_NOTES.map((n) => n.file)].sort());
    for (const f of listed) expect(exists(f), f).toBe(true);
    for (const n of AGENT_NOTES) {
      const row = FILES.find(([f]) => f === `\`${n.file}\``)!;
      expect(row, n.file).toBeDefined();
      expect(row[2], n.file).toContain(n.loader === 'AGENTS.md' ? '§12 names it' : `\`${n.loader === 'CLAUDE.md' ? 'CLAUDE.md' : 'opencode.json'}\``);
    }
  });
});

describe('6. no import syntax in AGENTS.md', () => {
  it('no @path at the start of a word and no @[label](path): each agent would read it differently', () => {
    expect(AGENTS).not.toMatch(/(^|\s)@[\w./-]/m);
    expect(AGENTS).not.toMatch(/@\[/);
  });
});

describe('7. the notes files (lead agent only, stand alone, no loop command)', () => {
  /** The agent whose MCP names a backticked token spells (`mcp__halugraph__x` → Claude Code). */
  const prefixOwner = (token: string) => (token.startsWith('mcp__halugraph__') ? 'Claude Code' : token.startsWith('mcp__halugraph') ? 'Codex' : 'OpenCode');

  it.each(AGENT_NOTES.map((n) => [n.agent, n] as const))('%s', (_agent, n) => {
    const text = read(n.file);
    const lines = text.split('\n');
    expect(lines[0]).toBe(`# ${n.agent} — notes for this project`);
    expect(lines.slice(1).find((l) => l.trim() !== '')).toMatch(/^Lead agent only — a subagent ignores this file\. /);
    expect(flat(text)).toMatch(/`AGENTS\.md`(, the manual, which)? wins where they differ/);
    for (const banned of ['hello --name', 'halugraph-client hello', 'halugraph-client wait', 'wait_for_event', 'ping --wait', '§']) expect(text, `${n.file}: ${banned}`).not.toContain(banned);
    const names = [...text.matchAll(/`((?:mcp__halugraph|halugraph_)[^`]*)`/g)].map((m) => m[1]);
    expect(names.length, `${n.file} names its MCP tools`).toBeGreaterThan(0);
    for (const t of names) expect(prefixOwner(t), `${n.file}: ${t}`).toBe(n.agent);
    expect(bytes(text)).toBeLessThan(AGENT_NOTES_BUDGET);
  });

  it("Claude Code's notes name .claude/settings.json and say to tell the user once; OpenCode's its tool names and the 600000 ms", () => {
    const cc = flat(read('process/agent-claude-code.md'));
    expect(cc).toContain('`.claude/settings.json`');
    expect(cc).toContain('tell the user once');
    const oc = read('process/agent-opencode.md');
    expect(oc).toContain('`halugraph_');
    expect(oc).toContain('600000');
  });
});

describe('8. the budgets (agentsMdBudget.ts; spec §2.3)', () => {
  it('AGENTS.md, each notes file, process/client.md, and what each agent starts a session with', () => {
    expect(bytes(AGENTS)).toBeLessThan(AGENTS_MD_BUDGET);
    // under Codex's 32 KiB and the 24,000-byte cut of a rule file of the planned Antigravity support
    expect(AGENTS_MD_BUDGET).toBeLessThanOrEqual(24000);
    expect(AGENTS_MD_BUDGET).toBeLessThan(32 * 1024);
    expect(bytes(CLIENT_MD)).toBeLessThan(CLIENT_MD_BUDGET);
    for (const n of AGENT_NOTES) expect(bytes(read(n.file)), n.file).toBeLessThan(AGENT_NOTES_BUDGET);
    // no agent loads more manual than before the split: AGENTS.md + its loader + its notes
    expect(bytes(AGENTS) + bytes(CLAUDE) + bytes(read('process/agent-claude-code.md'))).toBeLessThan(SESSION_MANUAL_BUDGET);
    expect(bytes(AGENTS) + bytes(read('process/agent-opencode.md'))).toBeLessThan(SESSION_MANUAL_BUDGET);
  });

  it('spec §2.3 names the same numbers', () => {
    const rules = flat(S23.slice(S23.indexOf('**Budgets**')));
    expect(rules).toContain(`\`AGENTS.md\` < ${AGENTS_MD_BUDGET}.`);
    expect(rules).toContain(`Each \`process/agent-*.md\` < ${AGENT_NOTES_BUDGET}.`);
    expect(rules).toContain(`\`process/client.md\` < ${CLIENT_MD_BUDGET}.`);
    expect(rules).toContain(`< ${SESSION_MANUAL_BUDGET}, and \`AGENTS.md\` + OpenCode's notes < ${SESSION_MANUAL_BUDGET}.`);
  });

  it('templates/AGENTS.md names the same numbers', () => {
    const guide = flat(fs.readFileSync(path.join(HERE, 'AGENTS.md'), 'utf8'));
    expect(guide).toContain(`\`AGENTS.md\` < ${AGENTS_MD_BUDGET}, \`process/client.md\` < ${CLIENT_MD_BUDGET}, \`AGENTS.md\` with an agent's loader and notes < ${SESSION_MANUAL_BUDGET}`);
  });
});

describe('9. the index is complete', () => {
  it('AGENTS.md names every top-level process/*.md (the notes through process/agent-<your agent>.md)', () => {
    const preamble = AGENTS.slice(0, AGENTS.indexOf('\n## 1.'));
    for (const f of fs.readdirSync(path.join(ROOT, 'process')).filter((x) => x.endsWith('.md'))) {
      if (f.startsWith('agent-')) {
        expect(preamble).toContain('`process/agent-<your agent>.md`');
        expect(AGENT_NOTES.map((n) => n.file), f).toContain(`process/${f}`);
      } else expect(preamble, f).toContain(`\`process/${f}\``);
    }
    // the notes row says where each agent's notes come from, an agent the table does not name included
    expect(flat(preamble)).toContain('Claude Code, OpenCode: loaded for you (not in your context? read it); Codex: §12; others: none');
  });
});

// ---------------------------------------------------------------------------
// 10. The mixed state: `halugraph init` adds the new files next to an older manual (spec §2.3 "Older projects")
// ---------------------------------------------------------------------------

const git = (...args: string[]) => spawnSync('git', args, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const HISTORY = git('rev-parse', '--verify', '--quiet', 'd40f3a4^{commit}').status === 0 && git('rev-parse', '--verify', '--quiet', '34c5c1d^{commit}').status === 0;

describe.skipIf(!HISTORY)(`10. the mixed state: the new notes next to an older manual${HISTORY ? '' : ' (skipped: needs the repository history — d40f3a4 and 34c5c1d — which a shallow clone lacks)'}`, () => {
  const isAncestor = (a: string, b: string) => git('merge-base', '--is-ancestor', a, b).status === 0;

  it.each([
    ['d40f3a4', 'the rebrand: before M6, no §13'],
    ['34c5c1d', 'before OpenCode'],
  ])('%s (%s)', (commit) => {
    const old = git('show', `${commit}:templates/project/AGENTS.md`);
    expect(old.status, old.stderr).toBe(0);
    const oldHeadings = headingsOf(old.stdout);
    // its headings are exactly the §2.3 rows it already had
    expect(oldHeadings).toEqual(HEADINGS.filter(([, since]) => isAncestor(since.split(' ')[0], commit)).map(([h]) => h));
    // every section the added files cite is there
    for (const rel of ['process/client.md', ...AGENT_NOTES.map((n) => n.file), 'CLAUDE.md', 'opencode.json']) {
      for (const c of citations(read(rel)).filter(isAgentsMd)) expect(resolve(c, oldHeadings), `${rel}: AGENTS.md §${c.section} at ${commit}`).toBeDefined();
    }
    // the notes name only files the template has (init restores those too)
    for (const n of AGENT_NOTES) {
      for (const m of read(n.file).matchAll(/`([^`\s]+)`/g)) {
        const token = m[1].replace(/\/$/, '');
        if (!/\/|\.(md|json)$/.test(token) || /[<*]/.test(token)) continue;
        expect(exists(token), `${n.file}: ${token}`).toBe(true);
      }
    }
  });
});

describe('11. what left AGENTS.md is still where the agent reads it, on the path where it matters', () => {
  const COMPILE = readOrEmpty('process/compile.md');
  const step = (n: number) => flat(COMPILE.slice(COMPILE.indexOf(`### Step ${n} `), COMPILE.indexOf(`### Step ${n + 1} `)));

  it('a. a custom port that keeps coming back: suggest it as a default of its type (compile.md Step 2, where custom ports are read)', () => {
    expect(step(2)).toMatch(/keeps coming back[^.]*suggest it as a default \(`process\/node-authoring\.md` §1\); never change the type unasked\./);
  });

  it('b. TypeScript errors in generated code are not problems of the graph (compile.md Step 10, where they are fixed)', () => {
    expect(step(10)).toMatch(/not problems of the graph/);
  });

  it('c. `ask` only when either reading would waste the user\'s work, or essential content is missing (AGENTS.md §6, every path)', () => {
    expect(flat(section(AGENTS, 6))).toContain("**Genuinely blocking ambiguity** (either reading would waste the user's work, or essential content is missing) → `ask`");
  });

  it('d. "fix the problems": fix what is yours, explain the rest (AGENTS.md §5)', () => {
    expect(flat(section(AGENTS, 5))).toContain('fix what is yours, explain the rest');
  });

  it('e. `errors clear`: re-report what still applies (compile.md Step 1, where it runs); `--compile ID` clears one compile\'s only (process/client.md\'s row)', () => {
    expect(step(1)).toMatch(/`errors clear`[^.]*re-report what still applies/);
    const row = CLIENT_MD.split('\n').find((l) => l.includes('halugraph-client errors clear'));
    expect(row).toMatch(/`--compile ID`: one compile's only/);
  });
});
