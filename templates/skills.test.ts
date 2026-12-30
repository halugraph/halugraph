/**
 * *(plugins)* halugraph's own skills for the agent — spec §2.1 *halugraph's skills*, §8 *Skills*, §9.1.
 *
 * The template ships eight `hlg-` skills, one `SKILL.md` each, in two byte-identical copies: `_claude/skills/`
 * (seeded as `.claude/skills/`, read by Claude Code and OpenCode) and `_codex/skills/` (`.codex/skills/`, read by
 * Codex). `_claude/skills/` is the source: change it, then copy the file to `_codex/skills/` (#2 names the copy).
 *
 * Offline:
 *  1. names: spec §2.1's backticked `hlg-…` names = the folders of both copies = compile.md §8's table (both ways)
 *  2. byte-identical copies
 *  3. only `SKILL.md` in each folder; nothing under `skills/` starts with `_` or `.`
 *  4. frontmatter: exactly `name` (= the folder) and a one-line, double-quoted `description` (≤ 210 characters)
 *  5. ≤ 10 KB, UTF-8 without BOM, LF, a final newline, no tab
 *  6. no placeholder, URL, CDN, global / Python install, `npx`, agent or vendor name; another skill only "instead of"
 *  7. fenced code avoids what the runtime replaces (`Math.random(`, `new AudioContext(`, `setAnimationLoop(` …)
 *  8. every `ctx.…`, `ctx.app.…` and `__hlg.…` member exists in `hlg-runtime.ts`; every project file named exists
 *  9. every node type named exists in `nodes/`
 * 10. the precedence sentence (spec §2.1, verbatim), a `## Checking it (Step 11)` section, content markers
 * 11. a seeded project has both copies, byte for byte, and they are agent files (spec §13.15)
 * 16. the computing snippets run (stripped with esbuild): the look-ahead scheduler (a tempo change re-anchors, no
 *     step in the past, no burst after a stall), `bandEdges` (strictly increasing), the quality helper (holds at 1
 *     on a capped display, steps down and settles when frame time follows the pixel count); among fakes, the
 *     recording (stopping or disposing it stops its tracks, disconnects the tap and leaves no listener) and
 *     `cssRgb` / `cssColor` (an unparseable colour is reported and magenta, never a silent black)
 *
 * Opt-in (a fake model or no model call, a scratch home per case; never a real model, never the user's home; on Linux
 * inside an empty network namespace when one can be made; no process left behind):
 * 12. `HALUGRAPH_TEST_CLAUDE=<claude>`: `claude -p` against `claudeFakeApi.ts`, in `claudeTestEnv.ts`' allowlisted
 *     environment and home, lists each skill once
 * 13. `HALUGRAPH_TEST_CODEX=<codex>`: `codex debug prompt-input` lists each once under `.codex/skills`: with its
 *     description in a trusted folder (the project's `omit_skill_descriptions = false`), at least by name in an untrusted
 *     one (Codex 0.180 leaves the descriptions out there, 0.160 does not)
 * 14. `HALUGRAPH_TEST_OPENCODE=<opencode>`: `opencode run` (fake model) lists each once from `.claude/skills` and
 *     offers the `skill` tool
 * 15. `HALUGRAPH_TEST_SKILL_SNIPPETS=1` (network for npm): every fenced `ts` snippet type-checks with the app
 *     template's tsconfig, `hlg-runtime.ts` and TypeScript, with `three`, `@types/three`, `p5`, `simplex-noise` and
 *     `tone` (the versions below) installed into a temp folder; a main-thread `sampleRate` fails with TS2304; every
 *     `three/examples/jsm/…` path a skill names exists in that `three`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { isAgentFilePath as isAgentFileKnown } from '../scripts/agent-files-known.mjs';
import { withOpencodeGuards } from '../src/cloud/testing/opencodeGuards';
import { isAgentFilePath } from '../src/cloud/workspace/agentFiles';
import { materializeTemplate } from '../src/server/templates';
import { forceKill, removeTree } from '../src/server/testSpawn';
import { makeRng } from '../src/shared/testHelpers';
import type { ClaudeJob, ClaudeRun } from './claudeFakeApi';
import { CLAUDE_TEST_MARK, claudeTestEnv, claudeTestHome, networkNamespace, processesWithMark, runClaudeIsolated, tempEntriesNamed } from './claudeTestEnv';
import { FakeModel } from './opencodeFakeModel';
import { sh } from './testPlatform';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TEMPLATE = path.join(HERE, 'project');
const SPEC = path.join(REPO, 'docs', 'spec.md');
const COMPILE_MD = path.join(TEMPLATE, 'process', 'compile.md');
const VITE_APP = path.join(TEMPLATE, 'process', 'templates', 'vite-app');
const RUNTIME = path.join(VITE_APP, 'src', 'hlg-runtime.ts');
const IS_WINDOWS = process.platform === 'win32';
const CLAUDE = process.env.HALUGRAPH_TEST_CLAUDE;
const CODEX = process.env.HALUGRAPH_TEST_CODEX;
const OPENCODE = process.env.HALUGRAPH_TEST_OPENCODE;
const SNIPPETS = process.env.HALUGRAPH_TEST_SKILL_SNIPPETS === '1';
// the opt-in cases run real CLIs and npm
if (CLAUDE || CODEX || OPENCODE || SNIPPETS) vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

/** The two copies: template folder → the folder a seeded project has. `claude` is the source. */
const COPIES = [
  { key: 'claude', template: '_claude/skills', seeded: '.claude/skills', readers: 'Claude Code, OpenCode' },
  { key: 'codex', template: '_codex/skills', seeded: '.codex/skills', readers: 'Codex' },
] as const;
const MAX_BYTES = 10 * 1024;
const MAX_DESCRIPTION = 210;
const NAME_RE = /^hlg-[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A backticked skill name: `hlg-web-audio`. */
const TICKED_NAME_RE = /`(hlg-[a-z0-9]+(?:-[a-z0-9]+)*)`/g;

/** Text phrases each skill must carry (plan T2 #10; whitespace folded). */
const MARKERS: Record<string, string[]> = {
  'hlg-web-audio': ['src.onended', 'Math.max(t, audio.currentTime)'],
  'hlg-audio-reactive': ['three flashes a second', 'waitForFunction'],
  'hlg-shaders': ['aspectRatio', 'checkFramebufferStatus'],
  'hlg-three': ['never setAnimationLoop', 'aspectRatio', 'computeBoundingSphere', 'dim one unit away and nearly black a few units away'],
  'hlg-generative-art': ['mulberry32', 'instance mode', 'instead of algorithmic-art'],
  'hlg-web-midi': ["input.state !== 'connected'", 'output.clear?.()'],
  'hlg-capture': ['synchronously', 'Save recording'],
  'hlg-render-performance': ['posts it a message', 'the **only** resolution scale'],
};

/** Other skills a project's agent may have (the two plugins of spec §2.1): named only where a skill takes their place. */
const OTHER_SKILLS = ['algorithmic-art', 'brand-guidelines', 'canvas-design', 'doc-coauthoring', 'frontend-design', 'internal-comms', 'mcp-builder', 'skill-creator', 'slack-gif-creator', 'theme-factory', 'web-artifacts-builder', 'webapp-testing'];

/** What no skill may say (spec §2.1: no placeholder, URL, CDN, global or Python install; agent-neutral). */
const TEXT_BANS: [RegExp, string][] = [
  [/\{\{/, 'a `{{` — the template fills `{{KEY}}` placeholders in .md files (spec §2.1)'],
  [/\bhttps?:\/\//i, 'a URL'],
  [/\b(?:src|href)\s*=\s*["']?\/\//i, 'a protocol-relative address'],
  [/\b(?:unpkg|jsdelivr|cdnjs|gstatic|googleapis|esm\.sh|skypack|jspm|bootcdn|staticfile)\b/i, 'a library or font CDN'],
  [/\bcdn\.[a-z0-9-]+\.[a-z]/i, 'a CDN host'],
  [/\bnpm\s+(?:-g\b|--global\b|(?:install|i|add)\b[^\n`]*\s(?:-g|--global|--location[= ]global)\b)/, 'a global npm install'],
  [/--global\b/, 'a global install'],
  [/\b(?:pip3?|pipx|uvx|conda)\b|\buv\s+(?:pip|tool|add|run)\b|\bpython3?\s+-m\b/, 'a Python package tool'],
  [/\b(?:curl|wget)\b/, 'a download'],
  [/\bplaywright\s+install\b/i, 'a browser download'],
  [/@latest\b/, 'a tool at its latest version'],
  [/\bnpx\s/, '`npx` (a package fetched on the fly)'],
  [/\b(?:pnpm|yarn)\b/, 'another package manager'],
  [/\b(?:Claude|Codex|OpenCode|Anthropic|OpenAI|ChatGPT|Gemini|Copilot)\b/, 'an agent or vendor name'],
];

/** What fenced code never does in a halugraph app (the runtime has its own way: compile.md §7, §8). */
const FENCE_BANS = ['Math.random(', 'new AudioContext(', 'webkitAudioContext', 'setAnimationLoop(', 'requestAnimationFrame(', 'localStorage', '<script', 'eval(', 'new Function('];

/** Node type categories (folders of `nodes/`). */
const NODE_TYPE_RE = /(?<![\w./-])((?:audio|graphics|media|midi|time|math|ui|input|data|text|logic)\/(?:\*|[a-z0-9]+(?:-[a-z0-9]+)*))/g;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const read = (file: string) => fs.readFileSync(file, 'utf8');
const fold = (s: string) => s.replace(/\s+/g, ' ').trim();
const sorted = (a: Iterable<string>) => [...a].sort();

/** The skill folders of one copy (empty when the copy is missing). */
function folders(copy: (typeof COPIES)[number]): string[] {
  const dir = path.join(TEMPLATE, copy.template);
  return fs.existsSync(dir) ? sorted(fs.readdirSync(dir)) : [];
}

const SKILLS = folders(COPIES[0]).filter((n) => fs.existsSync(path.join(TEMPLATE, COPIES[0].template, n, 'SKILL.md')));
const skillFile = (name: string, copy: (typeof COPIES)[number] = COPIES[0]) => path.join(TEMPLATE, copy.template, name, 'SKILL.md');
const skillText = (name: string) => read(skillFile(name));

interface Fence {
  lang: string;
  code: string;
  /** 1-based line of the first code line in SKILL.md. */
  line: number;
}

/** The fenced code blocks of a markdown text (``` at the start of a line, optionally indented). */
function fences(md: string): Fence[] {
  const out: Fence[] = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const open = /^( *)```(\w*)\s*$/.exec(lines[i]);
    if (!open) continue;
    const indent = open[1].length;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length && !/^ *```\s*$/.test(lines[j]); j += 1) body.push(lines[j].slice(Math.min(indent, lines[j].length - lines[j].trimStart().length)));
    out.push({ lang: open[2], code: body.join('\n'), line: i + 2 });
    i = j;
  }
  return out;
}

/** The frontmatter lines (between the first two `---` lines) and the body, or null. */
function frontmatter(md: string): { lines: string[]; body: string } | null {
  if (!md.startsWith('---\n')) return null;
  const end = md.indexOf('\n---\n', 3);
  if (end < 0) return null;
  return { lines: md.slice(4, end).split('\n'), body: md.slice(end + 5) };
}

/** spec §2.1's *halugraph's skills* bullet (its lines up to the next top-level bullet or heading), or null. */
function specSkillsBullet(): string | null {
  const spec = read(SPEC);
  const start = spec.search(/^### 2\.1 /m);
  const end = spec.search(/^### 2\.2 /m);
  if (start < 0 || end < start) return null;
  const lines = spec.slice(start, end).split('\n');
  const i = lines.findIndex((l) => /^\* .*\*\*halugraph's skills\.?\*\*/.test(l));
  if (i < 0) return null;
  let j = i + 1;
  while (j < lines.length && !/^(?:\* |#)/.test(lines[j])) j += 1;
  return lines.slice(i, j).join('\n');
}

/** The precedence sentence every skill carries, quoted in spec §2.1's bullet (whitespace folded), or null. */
function precedenceSentence(): string | null {
  const bullet = specSkillsBullet();
  const m = bullet && /["“](`process\/compile\.md`[^"”]*)["”]/.exec(fold(bullet));
  return m ? m[1] : null;
}

/** compile.md §8 *Skills* (up to the next `## `), or null. */
function compileSkillsSection(): string | null {
  const md = read(COMPILE_MD);
  const start = md.search(/^## 8\. Skills\s*$/m);
  if (start < 0) return null;
  const rest = md.slice(start + 1);
  const next = rest.search(/^## /m);
  return next < 0 ? rest : rest.slice(0, next);
}

/** The skills of compile.md §8's table: rows whose last cell is one backticked `hlg-` name, in order. */
function compileTableSkills(section: string): string[] {
  const out: string[] = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/\\\|/g, '').split('|').slice(1, -1).map((c) => c.trim());
    const m = /^`(hlg-[a-z0-9]+(?:-[a-z0-9]+)*)`$/.exec(cells[cells.length - 1] ?? '');
    if (m) out.push(m[1]);
  }
  return out;
}

/** Member names of an `export interface <name>` in hlg-runtime.ts. */
function interfaceMembers(src: string, name: string): Set<string> {
  const start = src.search(new RegExp(`^export interface ${name}\\b`, 'm'));
  if (start < 0) throw new Error(`hlg-runtime.ts has no interface ${name}`);
  const end = src.indexOf('\n}', start);
  const members = new Set<string>();
  for (const line of src.slice(start, end).split('\n').slice(1)) {
    const m = /^ {2}(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*[(<:]/.exec(line);
    if (m) members.add(m[1]);
  }
  return members;
}

// ---------------------------------------------------------------------------
// 1–11: the files
// ---------------------------------------------------------------------------

describe('halugraph skills: names (spec §2.1, compile.md §8)', () => {
  it('#1 spec §2.1 names exactly the skill folders of both copies, and compile.md §8 has a row for each', () => {
    const bullet = specSkillsBullet();
    expect(bullet, "docs/spec.md §2.1 has a bullet '* *(plugins)* **halugraph's skills.** …' (spec §2.1 halugraph's skills)").not.toBeNull();
    const spec = new Set([...bullet!.matchAll(TICKED_NAME_RE)].map((m) => m[1]));
    expect(spec.size, 'spec §2.1 names the skills').toBeGreaterThan(0);
    for (const n of spec) expect(n, 'a skill name: hlg- and lowercase words joined by -').toMatch(NAME_RE);
    for (const copy of COPIES) {
      const dirs = folders(copy);
      expect(dirs.filter((d) => !spec.has(d)), `folders in templates/project/${copy.template}/ that spec §2.1 does not name`).toEqual([]);
      expect(sorted(spec).filter((n) => !dirs.includes(n)), `skills spec §2.1 names that templates/project/${copy.template}/ lacks`).toEqual([]);
    }
    const section = compileSkillsSection();
    expect(section, 'templates/project/process/compile.md has "## 8. Skills"').not.toBeNull();
    const table = compileTableSkills(section!);
    expect(table.filter((n, i) => table.indexOf(n) !== i), 'compile.md §8 table: a skill in two rows').toEqual([]);
    expect(sorted(table), 'compile.md §8 table: exactly the skills of spec §2.1, one row each').toEqual(sorted(spec));
  });

  it('#3 each skills/ folder holds only skill folders — no file, nothing starting with _ or . (templates.ts maps _x to .x)', () => {
    for (const copy of COPIES) {
      const dir = path.join(TEMPLATE, copy.template);
      const odd = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isDirectory() || !NAME_RE.test(e.name)) : [];
      expect(odd.map((e) => e.name), `templates/project/${copy.template}/`).toEqual([]);
    }
  });

  it('every skill has a content-marker entry here (a renamed or new skill needs its markers)', () => {
    expect(SKILLS.length, 'templates/project/_claude/skills/<name>/SKILL.md').toBeGreaterThan(0);
    expect(SKILLS).toEqual(sorted(Object.keys(MARKERS)));
  });
});

describe.each(SKILLS.length ? SKILLS : ['(no skills)'])('skill %s', (name) => {
  const has = SKILLS.includes(name);
  const text = has ? skillText(name) : '';

  it('#2 both copies are byte for byte the same', () => {
    expect(has, 'templates/project/_claude/skills/<name>/SKILL.md exists').toBe(true);
    const codex = skillFile(name, COPIES[1]);
    const copy = `copy it: cp templates/project/${COPIES[0].template}/${name}/SKILL.md templates/project/${COPIES[1].template}/${name}/SKILL.md`;
    expect(fs.existsSync(codex), `templates/project/${COPIES[1].template}/${name}/SKILL.md is missing — ${copy}`).toBe(true);
    expect(fs.readFileSync(codex).equals(fs.readFileSync(skillFile(name))), `the copies differ — ${copy}`).toBe(true);
  });

  it('#3 each copy of the folder holds only SKILL.md', () => {
    for (const copy of COPIES) {
      const dir = path.join(TEMPLATE, copy.template, name);
      if (!fs.existsSync(dir)) continue; // #2 says which copy is missing
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      expect(entries.map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`), `${copy.template}/${name}/: one file, no scripts (three agents, two operating systems)`).toEqual(['SKILL.md']);
    }
  });

  it('#4 frontmatter: exactly name (= the folder) and a one-line, double-quoted description of at most 210 characters', () => {
    const fm = frontmatter(text);
    expect(fm, 'starts at byte 0 with "---\\n" and has a closing "---" line').not.toBeNull();
    expect(fm!.lines.map((l) => l.split(':')[0]), 'exactly two keys, name then description (no allowed-tools: Claude Code would ask for a Skill rule)').toEqual(['name', 'description']);
    expect(fm!.lines[0]).toBe(`name: ${name}`);
    expect(name).toMatch(NAME_RE);
    expect(name.length).toBeLessThanOrEqual(64);
    const d = /^description: "([^"\\]*)"$/.exec(fm!.lines[1]);
    expect(d, 'description: "…" on one line, without " or \\ inside').not.toBeNull();
    const description = d![1];
    expect([...description].length, `description: ${[...description].length} characters`).toBeLessThanOrEqual(MAX_DESCRIPTION);
    expect(description).toContain('halugraph');
    expect(description, 'says when to use it').toMatch(/\bUse (?:when|for|to)\b/);
    const parsed = parseYaml(text.slice(4, text.indexOf('\n---\n', 3))) as Record<string, unknown>;
    expect(parsed, 'the YAML parses to the same two keys').toEqual({ name, description });
  });

  it('#5 at most 10 KB, UTF-8 without BOM, LF only, a final newline, no tab', () => {
    const bytes = fs.readFileSync(skillFile(name));
    expect(bytes.length, `${bytes.length} bytes`).toBeLessThanOrEqual(MAX_BYTES);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes), 'valid UTF-8').not.toThrow();
    expect(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, 'no BOM').toBe(false);
    expect(text.includes('\r'), 'LF line endings').toBe(false);
    expect(text.endsWith('\n'), 'ends with a newline').toBe(true);
    expect(text.endsWith('\n\n'), 'one final newline').toBe(false);
    expect(text.includes('\t'), 'no tab').toBe(false);
  });

  it('#6 no placeholder, URL, CDN, global or Python install, npx, agent or vendor name', () => {
    const lines = text.split('\n');
    const hits: string[] = [];
    for (const [re, why] of TEXT_BANS) lines.forEach((l, i) => re.test(l) && hits.push(`line ${i + 1}: ${why}: ${l.trim()}`));
    expect(hits).toEqual([]);
  });

  it('#6 another skill is named only where this one takes its place ("instead of <skill>")', () => {
    const named = OTHER_SKILLS.filter((s) => new RegExp(`(?<![\\w-])${s}(?![\\w-])`).test(text));
    for (const s of named) expect(fold(text), `${name} names ${s}`).toContain(`instead of ${s}`);
  });

  it('#7 fenced code never does what the runtime does its own way', () => {
    const hits: string[] = [];
    for (const f of fences(text)) for (const ban of FENCE_BANS) f.code.split('\n').forEach((l, i) => l.includes(ban) && hits.push(`line ${f.line + i}: ${ban}`));
    expect(hits).toEqual([]);
  });

  it('#8 every ctx / ctx.app / __hlg member it names exists in hlg-runtime.ts, and every project file it names exists', () => {
    const src = read(RUNTIME);
    const node = interfaceMembers(src, 'NodeContext');
    const app = interfaceMembers(src, 'AppServices');
    const graph = interfaceMembers(src, 'Graph');
    const state = interfaceMembers(src, 'StateStore');
    const storage = interfaceMembers(src, 'AppStorage');
    const missing: string[] = [];
    const check = (re: RegExp, members: Set<string>, what: string) => {
      for (const m of text.matchAll(re)) if (!members.has(m[1])) missing.push(`${m[0]} (${what})`);
    };
    // `ctx.…` (not `x.ctx.…`) and `__hlg.…` (also as `window.__hlg.…`)
    const ROOT = String.raw`(?:(?<![\w$.])ctx|(?<![\w$])__hlg)`;
    check(/(?<![\w$.])ctx\.(?!app\.)([A-Za-z_$][\w$]*)/g, node, 'NodeContext');
    check(new RegExp(String.raw`${ROOT}\.app\.(?!state\.|storage\.)([A-Za-z_$][\w$]*)`, 'g'), app, 'AppServices');
    check(new RegExp(String.raw`${ROOT}\.app\.state\.([A-Za-z_$][\w$]*)`, 'g'), state, 'StateStore');
    check(new RegExp(String.raw`${ROOT}\.app\.storage\.([A-Za-z_$][\w$]*)`, 'g'), storage, 'AppStorage');
    check(/(?<![\w$])__hlg\.graph\.([A-Za-z_$][\w$]*)/g, graph, 'Graph');
    expect(missing).toEqual([]);
    // project files by project-relative path: the seeded ones must exist (agents/compiles/… is made by a compile)
    const files = [...text.matchAll(/`((?:process|tools|nodes|graphs|assets|util)\/[^`\s<>*…]+)`/g)].map((m) => m[1]);
    expect(files.filter((f) => !fs.existsSync(path.join(TEMPLATE, ...f.replace(/\/$/, '').split('/')))), 'project files named that the template lacks').toEqual([]);
  });

  it('#9 every node type it names exists in nodes/', () => {
    const named = [...new Set([...text.matchAll(NODE_TYPE_RE)].map((m) => m[1]))];
    const missing = named.filter((t) => (t.endsWith('/*') ? !fs.existsSync(path.join(TEMPLATE, 'nodes', t.slice(0, -2))) : !fs.existsSync(path.join(TEMPLATE, 'nodes', `${t}.yaml`))));
    expect(missing).toEqual([]);
  });

  it("#10 carries spec §2.1's precedence sentence verbatim, a Step 11 section and its content markers", () => {
    const sentence = precedenceSentence();
    expect(sentence, 'spec §2.1 halugraph\'s skills quotes the sentence "`process/compile.md` … `plan.md`."').not.toBeNull();
    const folded = fold(text);
    expect(folded).toContain(sentence!);
    expect(text).toMatch(/^## Checking it \(Step 11\)$/m);
    for (const marker of MARKERS[name] ?? []) expect(folded, `${name}: ${marker}`).toContain(marker);
  });
});

describe('halugraph skills in a seeded project (spec §2.1, §13.15)', () => {
  let base = '';
  let project = '';
  beforeAll(async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-skills-')));
    project = path.join(base, 'hlg skills ✨', 'my project — Kλang');
    await materializeTemplate(TEMPLATE, project, { PROJECT_NAME: 'my project', PROJECT_DESCRIPTION: 'skills check', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-08T00:00:00.000Z' });
  });
  afterAll(async () => {
    if (base) await removeTree(base);
  });

  it('#11 has both copies, byte for byte as in the template, and each is an agent file', () => {
    expect(SKILLS.length).toBeGreaterThan(0);
    for (const copy of COPIES) {
      expect(sorted(fs.readdirSync(path.join(project, copy.seeded))), `${copy.seeded}/ (${copy.readers})`).toEqual(SKILLS);
      for (const name of SKILLS) {
        const rel = `${copy.seeded}/${name}/SKILL.md`;
        expect(fs.readFileSync(path.join(project, ...rel.split('/'))).equals(fs.readFileSync(skillFile(name))), rel).toBe(true);
        expect(isAgentFilePath(rel), `agentFiles.ts: ${rel}`).toBe(true);
        expect(isAgentFileKnown(rel), `agent-files-known.mjs: ${rel}`).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 16: the computing snippets run
// ---------------------------------------------------------------------------

/** The one `ts` block of `skill` that contains `marker`. */
function block(skill: string, marker: string): string {
  const hits = fences(skillText(skill)).filter((f) => f.lang === 'ts' && f.code.includes(marker));
  if (hits.length !== 1) throw new Error(`${skill}: ${hits.length} ts blocks contain ${marker} (expected one)`);
  return hits[0].code;
}
const strip = (code: string, format?: 'cjs') => transformSync(code, { loader: 'ts', format, target: 'es2022' }).code;

interface Scheduler {
  schedule(): void;
  setStepLength(seconds: number): void;
  start(): void;
}

/** hlg-web-audio's look-ahead scheduler, with its own start line (from the block's `// start():` comment). */
function scheduler(audio: { currentTime: number }, playStep: (step: number, time: number) => void): Scheduler {
  const code = block('hlg-web-audio', 'function schedule(');
  const start = /\/\/ start\(\): (.*?); timer = /.exec(code);
  if (!start) throw new Error('hlg-web-audio: the scheduler block lost its "// start(): …; timer = …" line');
  return new Function('audio', 'playStep', `${strip(code)}\nreturn { schedule, setStepLength, start() { ${start[1]}; } };`)(audio, playStep) as Scheduler;
}

interface Played {
  step: number;
  time: number;
  /** The audio clock when it was scheduled. */
  now: number;
  /** Which schedule() call scheduled it. */
  call: number;
}

/** Calls schedule() every 25 ms (± a seeded jitter) for `seconds`; `change` sets a step length, `stall` skips calls. */
function runScheduler(o: { seconds: number; seed: number; change?: { at: number; length: number }; stall?: { at: number; for: number } }): Played[] {
  const rng = makeRng(o.seed);
  const audio = { currentTime: 0 };
  const played: Played[] = [];
  let call = 0;
  const s = scheduler(audio, (step, time) => played.push({ step, time, now: audio.currentTime, call }));
  s.start();
  let changed = false;
  for (let i = 1; i * 0.025 < o.seconds; i += 1) {
    audio.currentTime = i * 0.025 + rng.next() * 0.012;
    if (o.stall && audio.currentTime >= o.stall.at && audio.currentTime < o.stall.at + o.stall.for) continue;
    if (o.change && !changed && audio.currentTime >= o.change.at) {
      s.setStepLength(o.change.length);
      changed = true;
    }
    call += 1;
    s.schedule();
  }
  return played;
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const gaps = (p: Played[]) => p.slice(1).map((x, i) => x.time - p[i].time);

/** hlg-audio-reactive's `bandEdges`. */
const bandEdges = () => new Function(`${strip(block('hlg-audio-reactive', 'function bandEdges('))}\nreturn bandEdges;`)() as (bins: number, sampleRate: number, count: number) => Uint16Array;

/** hlg-render-performance's quality helper (a fresh module per call), on a page whose address has `search`. */
function qualityHelper(search: string): { quality(): number; trackFrame(dt: number): void } {
  const module = { exports: {} as Record<string, unknown> };
  new Function('module', 'exports', 'location', strip(block('hlg-render-performance', 'export function trackFrame('), 'cjs'))(module, module.exports, { search });
  return module.exports as { quality(): number; trackFrame(dt: number): void };
}

/** Runs the helper for `seconds` of frames whose length `dtOf(scale)` gives; returns the scale changes (time, scale). */
function runQuality(dtOf: (scale: number) => number, seconds: number, seed: number, search = ''): { final: number; changes: [number, number][] } {
  const rng = makeRng(seed);
  const h = qualityHelper(search);
  const changes: [number, number][] = [];
  let last = h.quality();
  for (let t = 0; t < seconds; ) {
    const dt = dtOf(h.quality()) * (0.97 + rng.next() * 0.06);
    h.trackFrame(dt);
    t += dt;
    if (h.quality() !== last) changes.push([t, (last = h.quality())]);
  }
  return { final: h.quality(), changes };
}

describe('#16 the computing snippets run (esbuild strips them; plan T2 #16)', () => {
  it('hlg-web-audio scheduler: steady steps on the audio clock, each once, none in the past', () => {
    for (const seed of [1, 2, 3]) {
      const p = runScheduler({ seconds: 4, seed });
      expect(p.length, `seed ${seed}`).toBeGreaterThan(25);
      expect(p.map((x) => x.step), `seed ${seed}: steps 0, 1, 2 … once each`).toEqual(p.map((_, i) => i));
      expect(gaps(p).every((g) => near(g, 0.125)), `seed ${seed}: every step 0.125 s after the last`).toBe(true);
      expect(p.filter((x) => x.time < x.now), `seed ${seed}: scheduled in the past`).toEqual([]);
    }
  });

  it('hlg-web-audio scheduler: a tempo change re-anchors — 0.125 s steps, then 0.5 s steps, no jump', () => {
    for (const seed of [4, 5, 6]) {
      const p = runScheduler({ seconds: 8, seed, change: { at: 2, length: 0.5 } });
      const g = gaps(p);
      const first = g.findIndex((x) => !near(x, 0.125));
      expect(first, `seed ${seed}: the step length changed`).toBeGreaterThan(8);
      expect(g.slice(first).every((x) => near(x, 0.5)), `seed ${seed}: after the change every step is 0.5 s (gaps ${g.slice(first - 2, first + 3).map((x) => x.toFixed(3))})`).toBe(true);
      expect(g.length - first, `seed ${seed}: steps at the new length`).toBeGreaterThan(8);
      expect(p.filter((x) => x.time < x.now), `seed ${seed}: scheduled in the past`).toEqual([]);
    }
  });

  it('hlg-web-audio scheduler: after a 2 s stall it skips what was missed — no burst, none in the past, still on the grid', () => {
    for (const seed of [7, 8, 9]) {
      const p = runScheduler({ seconds: 7, seed, stall: { at: 3, for: 2 } });
      const after = p.find((x) => x.now >= 5)!;
      expect(after, `seed ${seed}: steps after the stall`).toBeDefined();
      const burst = p.filter((x) => x.call === after.call);
      expect(burst.length, `seed ${seed}: steps scheduled by the first call after the stall`).toBeLessThanOrEqual(2);
      expect(p.filter((x) => x.time < x.now), `seed ${seed}: scheduled in the past`).toEqual([]);
      const t0 = p[0].time;
      expect(p.every((x) => near(x.time, t0 + x.step * 0.125)), `seed ${seed}: every step on the 0.125 s grid of its number`).toBe(true);
      expect(p.slice(1).every((x, i) => x.step > p[i].step), `seed ${seed}: step numbers increase`).toBe(true);
    }
  });

  it('hlg-audio-reactive bandEdges: strictly increasing bins from at least bin 2, fewer, wider bands at small FFTs', () => {
    const edges = bandEdges();
    const bands: Record<number, number> = {};
    for (const fftSize of [256, 512, 1024, 2048, 4096, 8192]) {
      for (const sampleRate of [22050, 44100, 48000, 96000]) {
        for (const count of [1, 8, 16, 32, 64]) {
          const e = [...edges(fftSize / 2, sampleRate, count)];
          const what = `fftSize ${fftSize}, ${sampleRate} Hz, ${count} bands: ${e.join(',')}`;
          expect(e.length, what).toBeGreaterThanOrEqual(2);
          expect(e.length - 1, what).toBeLessThanOrEqual(count);
          expect(e.slice(1).every((b, i) => b > e[i]), `strictly increasing — ${what}`).toBe(true);
          expect(e[0], `no DC bin — ${what}`).toBeGreaterThanOrEqual(2);
          expect(e[e.length - 1], what).toBeLessThanOrEqual(fftSize / 2 - 1);
          if (sampleRate === 48000 && count === 32) bands[fftSize] = e.length - 1;
        }
      }
    }
    expect(bands[512], 'fftSize 512 merges bands that would share a bin').toBeLessThan(32);
    expect(bands[512]).toBeLessThan(bands[2048]);
    expect(bands[2048]).toBeGreaterThanOrEqual(28);
  });

  it('hlg-render-performance quality(): 0.5 in the test mode, whatever the frames', () => {
    const r = runQuality(() => 0.1, 30, 10, '?hlg-quality=low');
    expect(r.final).toBe(0.5);
    expect(r.changes).toEqual([]);
  });

  it('hlg-render-performance quality(): stays at 1 on a fast display and on a display capped at 30 fps', () => {
    expect(runQuality(() => 1 / 60, 120, 11).changes, 'fast: never changes').toEqual([]);
    const capped = runQuality(() => 1 / 30, 300, 12);
    expect(capped.final, 'capped at 30 fps: a smaller canvas is not faster, so it holds at 1').toBe(1);
    expect(capped.changes.length, `capped: one step down and its undo at most (${JSON.stringify(capped.changes)})`).toBeLessThanOrEqual(2);
    expect(capped.changes.filter(([t]) => t > 10), 'capped: no change after the first seconds').toEqual([]);
  });

  it('hlg-render-performance quality(): steps down when frame time follows the pixel count, and settles', () => {
    for (const [what, dtOf, seed] of [
      ['GPU-bound on a 60 Hz display (30 fps at full size)', (s: number) => Math.max(1 / 60, (s * s) / 30), 13],
      ['GPU-bound, no frame cap (25 fps at full size)', (s: number) => s * s * 0.04, 14],
      ['partly CPU-bound (8 ms + pixels)', (s: number) => 0.008 + s * s * 0.03, 15],
    ] as const) {
      const r = runQuality(dtOf, 600, seed);
      expect(r.final, `${what}: below 1`).toBeLessThan(1);
      expect(r.final, `${what}: never below 0.5`).toBeGreaterThanOrEqual(0.5);
      expect(Math.min(...r.changes.map(([, s]) => s)), what).toBeGreaterThanOrEqual(0.5);
      // a resolution that pumps up and down every few seconds is visible: retries of a level that was too slow back off
      const late = r.changes.filter(([t]) => t > 300);
      expect(late.length, `${what}: changes in the last 5 minutes (${JSON.stringify(late.map(([t, s]) => [Math.round(t), s]))})`).toBeLessThanOrEqual(4);
    }
  });

  it('hlg-capture recording: stopping releases everything — tracks stopped, the tap disconnected, no listener left', async () => {
    const w = recordingWorld();
    w.api.startRecording();
    const first = w.recorders[0];
    expect(first.state).toBe('recording');
    expect(w.connections.size, 'the master bus feeds the tap while it records').toBe(1);
    w.api.recording()!.stop(true);
    await tick();
    expect(w.saved, 'stopped by the user: downloaded at once').toEqual([{ how: 'download', size: 6, name: 'art.mp4' }]);
    expect(w.tracks.map((t) => `${t.kind} ${t.stopped ? 'stopped' : 'live'}`), 'the canvas capture and the sound track').toEqual(['video stopped', 'audio stopped']);
    expect(w.connections.size, 'the master bus no longer feeds the tap').toBe(0);
    expect([...w.live], 'ctx.listen listeners still alive: each keeps the recorder, its stream and its chunks until dispose').toEqual([]);
    expect([first.ondataavailable, first.onstop], "the recorder's handlers").toEqual([null, null]);
    expect(w.api.recording(), 'no recording').toBeNull();
    // the length cap stops the next one: no activation is left, so it offers a button
    w.api.startRecording();
    w.api.recording()!.stop(false);
    await tick();
    expect(w.saved[1]).toEqual({ how: 'offerSave', size: 6, name: 'art.mp4' });
    expect(w.tracks.every((t) => t.stopped)).toBe(true);
    expect(w.connections.size + w.live.size).toBe(0);
    expect(w.errors).toEqual([]);
  });

  it('hlg-capture recording: dispose stops and releases it without saving; no stream is made when nothing can record', async () => {
    const w = recordingWorld();
    w.api.startRecording();
    for (const fn of w.disposers) fn();
    await tick();
    expect(w.tracks.every((t) => t.stopped)).toBe(true);
    expect(w.connections.size + w.live.size).toBe(0);
    expect(w.saved, 'nothing saved after dispose').toEqual([]);
    const none = recordingWorld(() => false);
    none.api.startRecording();
    expect(none.errors.map(String)).toEqual(['This browser cannot record video']);
    expect(none.tracks, 'no capture stream to leak').toEqual([]);
    expect(none.recorders).toEqual([]);
  });

  it('hlg-shaders cssRgb and hlg-three cssColor: any CSS colour the canvas parses; one it cannot is reported and magenta, never a silent black', () => {
    const w = colourWorld();
    const rgb = new Function('document', 'CSS', 'ctx', `${strip(block('hlg-shaders', 'function cssRgb('))}\nreturn cssRgb;`)(w.document, w.CSS, w.ctx) as (css: string) => number[];
    const three = new Function('document', 'CSS', 'ctx', 'THREE', `${strip(block('hlg-three', 'function cssColor('))}\nreturn cssColor;`)(w.document, w.CSS, w.ctx, w.THREE) as (css: string, out: { r: number; g: number; b: number }) => { r: number; g: number; b: number };
    const color = (css: string) => {
      const c = three(css, new w.THREE.Color());
      return [c.r, c.g, c.b];
    };
    for (const [name, fn] of [['cssRgb', rgb], ['cssColor', color]] as const) {
      w.errors.length = 0;
      expect(fn('#ff3d7f'), name).toEqual([1, 61 / 255, 127 / 255]);
      expect(fn(' oklch(0.7 0.15 200)'), `${name}: getPropertyValue keeps the leading space`).toEqual([0, 185 / 255, 195 / 255]);
      expect(fn('black'), `${name}: a real black stays black`).toEqual([0, 0, 0]);
      expect(w.errors, name).toEqual([]);
      for (const bad of ['', 'var(--hlg-acent)', 'not-a-colour']) expect(fn(bad), `${name}(${JSON.stringify(bad)})`).toEqual([1, 0, 1]);
      expect(w.errors.length, `${name}: each unparseable colour is reported`).toBe(3);
      expect(String(w.errors[1])).toContain('var(--hlg-acent)');
    }
  });
});

const tick = () => new Promise((r) => setTimeout(r, 5));

interface FakeTrack {
  kind: string;
  stopped: boolean;
  stop(): void;
}

/** hlg-capture's recording block among fakes of the browser objects it uses, recording what happens to them. */
function recordingWorld(supported: (type: string) => boolean = (t) => t === 'video/mp4') {
  const tracks: FakeTrack[] = [];
  const track = (kind: string) => {
    const t: FakeTrack = { kind, stopped: false, stop: () => void (t.stopped = true) };
    tracks.push(t);
    return t;
  };
  const stream = (ts: FakeTrack[]) => ({ getTracks: () => [...ts], getAudioTracks: () => ts.filter((t) => t.kind === 'audio'), addTrack: (t: FakeTrack) => void ts.push(t) });
  const connections = new Set<unknown>();
  const master = { connect: (n: unknown) => (connections.add(n), n), disconnect: (n?: unknown) => (n === undefined ? connections.clear() : void connections.delete(n)) };
  const live = new Set<string>();
  const disposers: (() => void)[] = [];
  const errors: unknown[] = [];
  let listeners = 0;
  const ctx = {
    listen: (_target: unknown, type: string) => {
      const key = `${type} #${++listeners}`;
      live.add(key);
      return () => void live.delete(key);
    },
    onDispose: (fn: () => void) => void disposers.push(fn),
    error: (e: unknown) => void errors.push(e),
    app: { state: { get: (key: string) => (key === 'audio:master' ? master : undefined) } },
  };
  const recorders: FakeRecorder[] = [];
  class FakeRecorder {
    static isTypeSupported = supported;
    state = 'inactive';
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    constructor(readonly stream: unknown, readonly options: { mimeType: string }) {
      recorders.push(this);
    }
    start(): void {
      this.state = 'recording';
    }
    stop(): void {
      if (this.state === 'inactive') throw new Error('InvalidStateError: the recorder is not recording');
      this.state = 'inactive';
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob(['frames']) });
        this.onstop?.();
      }, 0);
    }
  }
  const saved: { how: string; size: number; name: string }[] = [];
  const save = (how: string) => (file: Blob, name: string) => void saved.push({ how, size: file.size, name });
  const canvas = { captureStream: () => stream([track('video')]) };
  const audio = { createMediaStreamDestination: () => ({ stream: stream([track('audio')]) }) };
  const code = `${strip(block('hlg-capture', 'new MediaRecorder('))}\nreturn { startRecording, recording: () => recording };`;
  const api = new Function('ctx', 'canvas', 'audio', 'artwork', 'download', 'offerSave', 'MediaRecorder', code)(ctx, canvas, audio, 'art', save('download'), save('offerSave'), FakeRecorder) as {
    startRecording(): void;
    recording(): { stop(byUser: boolean): void } | null;
  };
  return { api, tracks, connections, live, disposers, errors, recorders, saved };
}

/** A 1×1 2D canvas that, like a browser's, ignores a fillStyle it cannot parse; `CSS.supports`; a three.js `Color`. */
function colourWorld() {
  const known: Record<string, number[]> = { '#ff3d7f': [255, 61, 127], 'oklch(0.7 0.15 200)': [0, 185, 195], black: [0, 0, 0] };
  const errors: unknown[] = [];
  const context = () => {
    let fill = '#000000';
    let px = [0, 0, 0];
    return {
      get fillStyle() {
        return fill;
      },
      set fillStyle(v: string) {
        if (v.trim() in known) fill = v.trim();
      },
      fillRect: () => void (px = known[fill] ?? [0, 0, 0]),
      getImageData: () => ({ data: Uint8ClampedArray.from([...px, 255]) }),
    };
  };
  class Color {
    r = 0;
    g = 0;
    b = 0;
    setRGB(r: number, g: number, b: number): this {
      Object.assign(this, { r, g, b });
      return this;
    }
  }
  return {
    errors,
    document: { createElement: () => ({ width: 0, height: 0, getContext: context }) },
    CSS: { supports: (property: string, value: string) => property === 'color' && value.trim() in known },
    ctx: { error: (e: unknown) => void errors.push(e) },
    THREE: { Color, SRGBColorSpace: 'srgb' },
  };
}

// ---------------------------------------------------------------------------
// 12–14: the real CLIs list each skill once (opt-in; fake models, scratch homes)
// ---------------------------------------------------------------------------

const PROMPT = 'Say ok.';

/** The frontmatter description of `name`. */
const descriptionOf = (name: string) => /^description: "([^"]*)"$/m.exec(skillText(name))![1];
/** How often `needle` occurs in `hay`. */
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

/** A seeded project in a fresh temp folder (a space and unicode in its path). */
async function seededProject(prefix: string): Promise<{ base: string; project: string }> {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const project = path.join(base, 'skills check ✨');
  await materializeTemplate(TEMPLATE, project, { PROJECT_NAME: 'skills check', PROJECT_DESCRIPTION: 'the skills listing check', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-08T00:00:00.000Z' });
  return { base, project };
}

/**
 * Codex's and OpenCode's allowlisted environment: a scratch home (+ XDG folders) and temp folder, the mark of
 * `processesWithMark`, Windows' own variables. Nothing else of the runner (Claude Code's is `claudeTestEnv`).
 */
function scratchEnv(base: string, home: string, mark: string): Record<string, string> {
  const tmp = path.join(base, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const env: Record<string, string> = {
    PATH: (IS_WINDOWS ? [path.dirname(process.execPath), process.env.PATH ?? process.env.Path ?? ''] : [path.dirname(process.execPath), '/usr/bin', '/bin']).join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    TMPDIR: tmp,
    TERM: 'dumb',
    LANG: 'C.UTF-8',
    [CLAUDE_TEST_MARK]: mark,
  };
  if (IS_WINDOWS) {
    Object.assign(env, { TEMP: tmp, TMP: tmp });
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT']) if (process.env[k]) env[k] = process.env[k]!;
  }
  return env;
}

/** No process of the run is left (they all carry `mark`; Windows: the descendants of `rootPids`). */
async function expectNoSurvivors(mark: string, rootPids: number[]): Promise<void> {
  const until = Date.now() + 10_000;
  let left = processesWithMark(mark, rootPids);
  while (left.length && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    left = processesWithMark(mark, rootPids);
  }
  expect(left, 'processes the CLI left behind').toEqual([]);
}

const NS = CLAUDE || CODEX ? networkNamespace() : { why: '' };

/** Each skill is listed once as `- <name>: <description>` (Claude Code's and Codex's listing line), and no other `hlg-` skill. */
function expectListedOnce(text: string, what: string): void {
  for (const name of SKILLS) expect(count(text, `- ${name}: ${descriptionOf(name)}`), `${what}: "- ${name}: <its description>" once`).toBe(1);
  const others = [...new Set([...text.matchAll(/^- (hlg-[a-z0-9-]+):/gm)].map((m) => m[1]))].filter((n) => !SKILLS.includes(n));
  expect(others, `${what}: hlg- skills that are not the template's`).toEqual([]);
}

describe.skipIf(!CLAUDE)(
  `#12 Claude Code lists each skill once${!CLAUDE ? ' (skipped: set HALUGRAPH_TEST_CLAUDE=<path to claude> — a scratch home and the fake Messages API, never a model)' : 'why' in NS ? ` (no network namespace — ${NS.why})` : ` (inside an empty network namespace: ${NS.prefix[0]})`}`,
  () => {
    let base = '';
    let run: ClaudeRun;
    let tempBefore: string[] = [];
    const mark = randomBytes(8).toString('hex');

    beforeAll(async () => {
      const seeded = await seededProject('hlg-skills-claude-');
      base = seeded.base;
      tempBefore = tempEntriesNamed(path.basename(base));
      const home = await claudeTestHome(base);
      const env = claudeTestEnv({ base, home, extra: { [CLAUDE_TEST_MARK]: mark } });
      fs.mkdirSync(env.TMPDIR, { recursive: true });
      const job: ClaudeJob = { claude: CLAUDE!, args: ['-p', '--permission-mode', 'default', '--output-format', 'json', PROMPT], cwd: seeded.project, env, steps: [], timeoutMs: 120_000 };
      run = await runClaudeIsolated(job, NS, path.join(base, 'job'));
    });
    afterAll(async () => {
      if (base) await removeTree(base);
    });

    it('the run ends normally and every model request went to the fake API', () => {
      expect(run.status, run.stderr.slice(-2000)).toBe(0);
      expect(run.requests.filter((q) => q.path === '/v1/messages').length).toBeGreaterThan(0);
    });

    it('the first main-loop request lists each hlg- skill once, with its description', () => {
      const first = run.requests.find((q) => q.path === '/v1/messages' && q.tools.length > 0);
      expect(first, 'a request that offers tools').toBeDefined();
      expect(first!.tools).toContain('Skill');
      expectListedOnce(first!.text, 'Claude Code');
    });

    it('leaves no process behind, and nothing in the real temp folder', async () => {
      await expectNoSurvivors(mark, [run.pid]);
      expect(tempEntriesNamed(path.basename(base)).filter((e) => !tempBefore.includes(e) && e !== path.basename(base)), `left in ${os.tmpdir()}`).toEqual([]);
    });
  },
);

describe.skipIf(!CODEX)(`#13 Codex lists each skill once, under <project>/.codex/skills${CODEX ? '' : ' (skipped: set HALUGRAPH_TEST_CODEX=<path to codex> — debug prompt-input makes no model call)'}`, () => {
  let base = '';
  let project = '';
  const mark = randomBytes(8).toString('hex');
  beforeAll(async () => {
    ({ base, project } = await seededProject('hlg-skills-codex-'));
  });
  afterAll(async () => {
    if (base) await removeTree(base);
  });

  it.each(['trusted', 'untrusted'] as const)('codex debug prompt-input in a folder that is %s', async (trust) => {
    const home = path.join(base, `codex-home-${trust}`);
    fs.mkdirSync(home); // CODEX_HOME must exist
    const key = IS_WINDOWS ? `'${project}'` : JSON.stringify(project);
    if (trust === 'trusted') fs.writeFileSync(path.join(home, 'config.toml'), `[projects.${key}]\ntrust_level = "trusted"\n`);
    const env = { ...scratchEnv(base, home, mark), CODEX_HOME: home };
    const argv = [...('why' in NS ? [] : NS.prefix), CODEX!, 'debug', 'prompt-input', PROMPT];
    const r = spawnSync(argv[0], argv.slice(1), { cwd: project, env, encoding: 'utf8', timeout: 120_000, shell: IS_WINDOWS && !/\.exe$/i.test(CODEX!) });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    // `- <name>: <description> (file: rN/<name>/SKILL.md)` (0.180, untrusted: no description), the roots table says which folder rN is
    const out = r.stdout.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    if (trust === 'trusted') expectListedOnce(out, 'Codex');
    const listed = [...out.matchAll(/^- (hlg-[a-z0-9-]+):/gm)].map((m) => m[1]);
    expect(listed.sort(), 'each skill once').toEqual([...SKILLS].sort());
    const root = path.join(project, '.codex', 'skills');
    for (const name of SKILLS) {
      const file = new RegExp(`- ${name}: [^\\n]*\\(file: (r\\d+)/${name}/SKILL\\.md\\)`).exec(out);
      expect(file, `${name}: its file`).not.toBeNull();
      const rootLine = new RegExp(`- \`${file![1]}\` = \`([^\`]+)\``).exec(out);
      expect(rootLine, `the root ${file![1]}`).not.toBeNull();
      expect(path.resolve(rootLine![1].replace(/\\\\/g, '\\')), `${name}: listed from .codex/skills`).toBe(path.resolve(root));
    }
    await expectNoSurvivors(mark, r.pid ? [r.pid] : []);
  });
});

/** npm's `opencode.cmd` on Windows → the native executable next to it (so arguments need no cmd.exe quoting). */
function opencodeProgram(p: string): { file: string; shell: boolean } {
  if (IS_WINDOWS && /\.cmd$/i.test(p)) {
    const exe = path.join(path.dirname(p), 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');
    return fs.existsSync(exe) ? { file: exe, shell: false } : { file: p, shell: true };
  }
  return { file: p, shell: false };
}

describe.skipIf(!OPENCODE)(`#14 OpenCode lists each skill once, from .claude/skills, and offers the skill tool${OPENCODE ? '' : ' (skipped: set HALUGRAPH_TEST_OPENCODE=<path to opencode> — a scratch home and a scripted fake model, never a real one)'}`, () => {
  let base = '';
  let project = '';
  let model: FakeModel;
  let run: { status: number | null; stdout: string; stderr: string; pid: number };
  const mark = randomBytes(8).toString('hex');

  beforeAll(async () => {
    ({ base, project } = await seededProject('hlg-skills-opencode-'));
    const home = path.join(base, 'home');
    fs.mkdirSync(home);
    model = await new FakeModel((req) => (req.tools.length ? { text: 'ok' } : { text: 'A title' })).start();
    const env = {
      ...withOpencodeGuards(scratchEnv(base, home, mark)),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        enabled_providers: ['fake'],
        disabled_providers: ['opencode'],
        model: 'fake/m',
        small_model: 'fake/m',
        provider: { fake: { npm: '@ai-sdk/openai-compatible', name: 'Fake', options: { baseURL: model.url, apiKey: 'x' }, models: { m: { name: 'm', tool_call: true } } } },
      }),
    };
    const prog = opencodeProgram(OPENCODE!);
    const args = ['run', '--format', 'json', PROMPT];
    run = await new Promise((resolve) => {
      const child: ChildProcess = spawn(prog.file, prog.shell ? args.map((a) => `"${a}"`) : args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'], shell: prog.shell, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      const timer = setTimeout(() => forceKill(child), 240_000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, pid: child.pid ?? -1 });
      });
    });
  });
  afterAll(async () => {
    await model?.stop();
    if (base) await removeTree(base);
  });

  it('ends the run normally', () => {
    expect(run.status, `${run.stderr.slice(-3000)}\n${run.stdout.slice(-3000)}`).toBe(0);
  });

  it('the main request lists each hlg- skill once, from .claude/skills, and offers the skill tool', () => {
    const main = model.requests.find((q) => q.tools.length > 0);
    expect(main, 'a request that offers tools').toBeDefined();
    expect(main!.tools).toContain('skill');
    const root = path.join(project, '.claude', 'skills');
    for (const name of SKILLS) {
      expect(count(main!.system, `<name>${name}</name>`), `<name>${name}</name> once`).toBe(1);
      const entry = new RegExp(`<name>${name}</name>[\\s\\S]*?<location>([^<]+)</location>`).exec(main!.system);
      expect(entry, `${name}: its location`).not.toBeNull();
      const location = entry![1].trim().replace(/^file:\/\//, '');
      expect(path.resolve(location).startsWith(path.resolve(root)), `${name}: listed from .claude/skills (${location})`).toBe(true);
    }
    const others = [...new Set([...main!.system.matchAll(/<name>(hlg-[a-z0-9-]+)<\/name>/g)].map((m) => m[1]))].filter((n) => !SKILLS.includes(n));
    expect(others).toEqual([]);
  });

  it('leaves no process behind', async () => {
    await expectNoSurvivors(mark, [run.pid]);
  });
});

// ---------------------------------------------------------------------------
// 15: every TypeScript snippet type-checks (opt-in: network for npm)
// ---------------------------------------------------------------------------

/** The libraries the skills' snippets import, at the versions they were written against. */
const SNIPPET_LIBS = ['three@0.186.1', '@types/three@0.186.0', 'p5@2.3.4', 'simplex-noise@4.0.3', 'tone@15.1.22'];
/** The app template's own toolchain, at the repository's versions (= `agents/compiles/package.json`'s ranges). */
const toolchain = () => ['typescript', 'vite'].map((p) => `${p}@${(JSON.parse(read(path.join(REPO, 'node_modules', p, 'package.json'))) as { version: string }).version}`);

/**
 * The names a node module gives the snippets (a factory's locals and helpers): declared once, globally, so a
 * snippet's own declaration of the same name shadows it. `sampleRate` is deliberately not here.
 */
const SNIPPET_ENV = `// Names a node module's factory gives the skills' snippets (templates/skills.test.ts #15).
declare const ctx: import('./hlg-runtime.ts').NodeContext;
declare const audio: AudioContext;
declare const canvas: HTMLCanvasElement;
declare const seed: number;
declare const artwork: string;
declare const device: string;
declare const message: HTMLElement;
declare const scene: import('three').Scene;
declare const camera: import('three').PerspectiveCamera;
declare const controls: import('three/examples/jsm/controls/OrbitControls.js').OrbitControls | undefined;
declare function playStep(step: number, time: number): void;
declare function stepSimulation(dt: number): void;
declare function draw(): void;
declare function onMessage(event: MIDIMessageEvent): void;
declare function offerSave(file: Blob, name: string): void;
declare function download(blob: Blob, name: string): void;
declare function quality(): number;
`;

interface SnippetFile {
  rel: string;
  skill: string;
  /** SKILL.md line of the block's first code line, and how many lines the wrapper adds before it. */
  line: number;
  offset: number;
}

/** A block as a module: its imports on top; a module of its own (`export` / `declare`) as is, else inside an async function. */
function wrapSnippet(code: string): { text: string; offset: number } {
  const lines = code.split('\n');
  const imports = lines.filter((l) => /^import\s/.test(l));
  const body = lines.map((l) => (/^import\s/.test(l) ? '' : l));
  const head = [...imports];
  if (/\bTHREE\./.test(code) && !imports.some((l) => /\bTHREE\b/.test(l))) head.push("import * as THREE from 'three';");
  if (/^\s*(?:export|declare)\s/m.test(code)) return { text: `${[...head, ...body].join('\n')}\n`, offset: head.length };
  head.push('export async function snippet(): Promise<void> {');
  return { text: `${[...head, ...body, '}'].join('\n')}\n`, offset: head.length };
}

describe.skipIf(!SNIPPETS)(`#15 every TypeScript snippet type-checks${SNIPPETS ? '' : ' (skipped: set HALUGRAPH_TEST_SKILL_SNIPPETS=1 — installs the libraries from npm into a temp folder)'}`, () => {
  let dir = '';
  let files: SnippetFile[] = [];
  let tsc: { status: number | null; out: string };

  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-skill-snippets-')));
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "private": true, "type": "module" }\n');
    const install = sh(dir, `npm install --no-audit --no-fund --loglevel=error ${[...toolchain(), ...SNIPPET_LIBS].join(' ')}`, 600_000);
    expect(install.status, install.out.slice(-3000)).toBe(0);
    fs.copyFileSync(path.join(VITE_APP, 'tsconfig.json'), path.join(dir, 'tsconfig.json'));
    const src = path.join(dir, 'src');
    fs.mkdirSync(path.join(src, 'snippets'), { recursive: true });
    for (const f of ['hlg-runtime.ts', 'vite-env.d.ts']) fs.copyFileSync(path.join(VITE_APP, 'src', f), path.join(src, f));
    fs.writeFileSync(path.join(src, 'snippet-env.d.ts'), SNIPPET_ENV);
    // main-thread code must not see the audio thread's names (hlg-web-audio declares them inside the worklet file)
    fs.writeFileSync(path.join(src, 'main-thread.ts'), 'export const rate: number = sampleRate;\n');
    files = [];
    for (const skill of SKILLS) {
      fences(skillText(skill))
        .filter((f) => f.lang === 'ts')
        .forEach((f, i) => {
          const rel = `src/snippets/${skill}-${i + 1}.ts`;
          const w = wrapSnippet(f.code);
          fs.writeFileSync(path.join(dir, ...rel.split('/')), w.text);
          files.push({ rel, skill, line: f.line, offset: w.offset });
        });
    }
    const r = spawnSync(process.execPath, [path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--pretty', 'false', '-p', '.'], { cwd: dir, encoding: 'utf8', timeout: 300_000 });
    tsc = { status: r.status, out: `${r.stdout}${r.stderr}` };
  });
  afterAll(async () => {
    if (dir) await removeTree(dir);
  });

  it('there are snippets to check (every skill but hlg-web-midi has more than one)', () => {
    expect(files.length).toBeGreaterThanOrEqual(SKILLS.length);
  });

  it('tsc reports only the main-thread sampleRate (TS2304); every snippet compiles', () => {
    const errors = tsc.out.split('\n').filter((l) => /error TS\d+/.test(l));
    const where = (l: string) => {
      const m = /^(src\/snippets\/[^(]+)\((\d+),(\d+)\)/.exec(l.replace(/\\/g, '/'));
      const f = m && files.find((x) => x.rel === m[1]);
      return f ? `${f.skill} SKILL.md line ${f.line + Number(m[2]) - 1 - f.offset}: ${l}` : l;
    };
    const snippetErrors = errors.filter((l) => !/^src[\\/]main-thread\.ts/.test(l)).map(where);
    expect(snippetErrors, tsc.out.slice(-4000)).toEqual([]);
    const main = errors.filter((l) => /^src[\\/]main-thread\.ts/.test(l));
    expect(main.length, `main-thread.ts: ${main.join('\n')}`).toBe(1);
    expect(main[0]).toMatch(/error TS2304: Cannot find name 'sampleRate'/);
  });

  it('every three/examples/jsm path a skill names exists in the installed three', () => {
    const named = new Set(SKILLS.flatMap((s) => [...skillText(s).matchAll(/three\/examples\/jsm\/[A-Za-z0-9_./-]+/g)].map((m) => m[0].replace(/[.]$/, ''))));
    expect(named.size).toBeGreaterThan(0);
    expect([...named].filter((p) => !fs.existsSync(path.join(dir, 'node_modules', ...p.split('/'))))).toEqual([]);
  });
});
