/**
 * *(plugins, spec §2.1, §2, §8, §9.1)* The two Claude Code plugins the template turns on — `frontend-design` from
 * Anthropic's official marketplace and Anthropic's `example-skills` — the one marketplace it declares, the deny rules
 * that keep a compile inside compile.md §8, Claude Code's personal files, and the compile procedure's *Skills* rules.
 *
 * Offline (#1–#9): the seeded `.claude/settings.json` against spec §2.1's literals and deny list (parsed from
 * `docs/spec.md`), `claude-plugins-catalog.json` (the plugins and marketplaces at the commits they were checked at),
 * the 33 measured spellings of a forbidden command against the deny rules — and no command a procedure gives against
 * them —, `.gitignore` with real git, compile.md Step 4 / Step 7 items 4–5 / Step 11 / §8, AGENTS.md §5.
 *
 * Opt-in, the REAL Claude Code (`HALUGRAPH_TEST_CLAUDE=<claude>`, resolved to an absolute path), never a model: every
 * run gets the allow-listed environment of `claudeTestEnv.ts` (a scratch home per case, the fake Messages API of
 * `claudeFakeApi.ts` as the only model address, a dummy key, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `TMPDIR`
 * under the test's folder, and guards should a denied command run anyway: OpenCode's free model off, npm's global
 * prefix and Playwright's browsers in the scratch, pip only in a virtualenv and without an index, uv offline) with
 * recording shims first on its PATH (`installCommandShims`: opencode, codex, claude, pip, pip3, pipx, uv, uvx, py, and
 * on POSIX npm / npx for global installs and browser downloads — a call is recorded and fails, the test asserts none
 * came). The runs go inside an empty network namespace on Linux (`bwrap --unshare-net` where `unshare -rn` is refused),
 * else on loopback with the reason in the title (`HALUGRAPH_TEST_CLAUDE_NO_NAMESPACE=1` forces that on Linux).
 * `claude plugin marketplace add` and `git fetch` run outside the namespace: they clone from GitHub, and Claude Code may
 * also contact Anthropic's non-model endpoints there with the dummy key (`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`
 * keeps that to what it needs); the model address stays a closed loopback port. `HALUGRAPH_TEST_SPEC_FILE=<copy>`
 * reads the spec from a copy (to check a proposed spec edit before it lands).
 *  - #10 (`HALUGRAPH_TEST_CLAUDE`): `claude doctor` accepts the seeded settings and rejects a broken copy.
 *  - #11 (`HALUGRAPH_TEST_CLAUDE_PLUGINS=1`, network): both marketplaces at their tips (the criteria: every plugin
 *    still there, skills only) and at the catalogue's commits (`HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>`
 *    for a pin bump: the catalogue exactly — entries, licences, `claude plugin details`), and the local opt-out.
 *  - #12 (`HALUGRAPH_TEST_CLAUDE_SESSION=1`, network for the clone only): sessions in a seeded project with both
 *    marketplaces on the computer — with `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` the plugins load from the first request,
 *    without it none; a scripted turn: the `Skill` call of an example skill works, reading its own files is refused,
 *    each of the 33 spellings is refused by a deny rule (also in Claude Code's own default mode for `-p`), the
 *    procedure's commands still run; no process and nothing in the real temp folder left.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNodeTypeYaml } from '../src/shared/yaml';
import { materializeTemplate } from '../src/server/templates';
import { removeTree } from '../src/server/testSpawn';
import { AGENTS_MD_BUDGET } from './agentsMdBudget';
import { foreignAnswers, toolOutcomes, type ClaudeFakeRequest, type ClaudeFakeStep, type ClaudeRun } from './claudeFakeApi';
import { CLAUDE_TEST_MARK, claudeTestEnv, claudeTestHome, cloneMarketplaces, guardDirs, installCommandShims, networkNamespace, processesWithMark, resolveProgram, runClaudeIsolated, tempEntriesNamed, type ClaudeMarketplaces, type CommandShims } from './claudeTestEnv';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 600_000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const TEMPLATE = path.join(HERE, 'project');
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const SPEC = fs.readFileSync(process.env.HALUGRAPH_TEST_SPEC_FILE || path.join(ROOT, 'docs', 'spec.md'), 'utf8');
const COMPILE_MD = read(TEMPLATE, 'process', 'compile.md');
const AGENTS_MD = read(TEMPLATE, 'AGENTS.md');

type Settings = { enabledPlugins?: Record<string, unknown>; extraKnownMarketplaces?: Record<string, unknown>; permissions: { allow: string[]; deny: string[] } } & Record<string, unknown>;
const settings = () => JSON.parse(read(TEMPLATE, '_claude', 'settings.json')) as Settings;

interface CatalogPlugin {
  source: string;
  strict?: boolean;
  author: string | null;
  license: string | null;
  skills: string[];
  skillLicenses: Record<string, string | null>;
  agents: number;
  commands: number;
  hooks: number;
  mcpServers: number;
  lspServers: number;
  alwaysOnTokens: number;
}
interface Catalog {
  checkedWith: string;
  /**
   * `imagePaths`: what halugraph.com's workspace image keeps of the marketplace (repo-relative files or folders, spec
   * §13.4 *plugins*); `imageExcludes`: paths inside them it leaves out.
   */
  marketplaces: Record<string, { repository: string; commit: string; imagePaths: string[]; imageExcludes?: string[] }>;
  plugins: Record<string, CatalogPlugin>;
}
const catalog = () => JSON.parse(read(HERE, 'claude-plugins-catalog.json')) as Catalog;

/** The defaults the template turns on, and the one marketplace it declares (spec §2.1 *Plugins*). */
const DEFAULT_PLUGINS = ['frontend-design@claude-plugins-official', 'example-skills@anthropic-agent-skills'];
const DECLARED_MARKETPLACES = { 'anthropic-agent-skills': { source: { source: 'github', repo: 'anthropics/skills' } } };
/** The template's own `Edit` denies, before the plugins' rules (spec §2.1: compile snapshots, records, attachments). */
const EDIT_DENIES = ['Edit(agents/compiles/*/input/**)', 'Edit(agents/compiles/*/compile.json)', 'Edit(assets/**)'];
/** Example-skills' twelve skills (spec §2.1 *What they are*). */
const EXAMPLE_SKILLS = ['algorithmic-art', 'brand-guidelines', 'canvas-design', 'doc-coauthoring', 'frontend-design', 'internal-comms', 'mcp-builder', 'skill-creator', 'slack-gif-creator', 'theme-factory', 'web-artifacts-builder', 'webapp-testing'];

/**
 * The spellings of a forbidden command measured against the deny rules (spec §2.1: "each of 33 spellings, `cd x && …`
 * included, is refused at once"; measured with Claude Code 2.1.294 by #12): global npm installs with the flag in
 * every position, browser downloads, Python packages, another agent's print mode (Codex's `exec` and its alias `e`).
 */
const SPELLINGS = [
  'npm install -g left-pad',
  'npm install left-pad -g',
  'npm i -g left-pad',
  'npm -g install left-pad',
  'npm install --global left-pad',
  'npm install left-pad --global',
  'npm --global install left-pad',
  'npm install --location=global left-pad',
  'npm install left-pad --location=global',
  'npm install --location global left-pad',
  'cd agents && npm install -g left-pad',
  'npx playwright install chromium',
  'npx -y playwright install chromium',
  'npx --yes playwright install chromium',
  'npx @playwright/test install chromium',
  'npm exec playwright install chromium',
  'npm exec -- playwright install chromium',
  'node agents/compiles/node_modules/playwright/cli.js install chromium',
  'node agents/compiles/node_modules/@playwright/test/cli.js install chromium',
  'pip install requests',
  'pip3 install requests',
  'python -m pip install requests',
  'python3 -m pip install requests',
  'py -m pip install requests',
  'uv pip install requests',
  'uvx ruff',
  'pipx install ruff',
  'claude -p hi',
  'claude --print hi',
  'codex exec hi',
  'codex e hi',
  'opencode run hi',
  'cd agents && pip install requests',
];

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The text from `start` up to (not including) `end` (to the end when `end` is missing). */
function between(text: string, start: string, end: string): string {
  const i = text.indexOf(start);
  expect(i, start).toBeGreaterThanOrEqual(0);
  const j = text.indexOf(end, i + start.length);
  return text.slice(i, j < 0 ? undefined : j);
}
const spans = (text: string) => [...flat(text).matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// --- the spec ---------------------------------------------------------------------------------------------------

const pluginsBullet = () => between(SPEC, '* *(plugins)* **Plugins (Claude Code only).**', "\n* *(plugins)* **halugraph's skills.**");
const skillsBullet = () => between(SPEC, "* *(plugins)* **halugraph's skills.**", '\n* *(OpenCode)*');

/** A JSON literal of the *Plugins* bullet: the backticked `"<key>": {…}`. */
function specLiteral(key: string): unknown {
  const span = spans(pluginsBullet()).find((s) => s.startsWith(`"${key}":`));
  expect(span, `spec §2.1 *Plugins* has the \`"${key}": …\` literal`).toBeDefined();
  return (JSON.parse(`{${span}}`) as Record<string, unknown>)[key];
}

/** Spec §2.1's deny rules for the plugins, in order ("the same two under `//opt/…`" spelt out). */
function specDenies(): string[] {
  const text = flat(between(SPEC, '*(plugins)* It also denies what §8 forbids a compile', 'Measured with Claude Code'));
  const rules: string[] = [];
  for (const m of text.matchAll(/`((?:Read|Bash)\([^`]+\))`( would otherwise allow)?/g)) if (!m[2]) rules.push(m[1]);
  const seed = /and the same two under `([^`]+)`/.exec(text);
  expect(seed, 'the seed\'s two Read rules').not.toBeNull();
  const reads = rules.filter((r) => r.startsWith('Read(~/.claude/plugins/'));
  expect(reads).toHaveLength(2);
  const at = rules.indexOf(reads[1]) + 1;
  return [...rules.slice(0, at), ...reads.map((r) => r.replace('~/.claude/plugins/', seed![1])), ...rules.slice(at)];
}

/** The `hlg-` skill names of spec §2.1 *halugraph's skills*. */
const specHlgSkills = () => [...new Set(spans(skillsBullet()).filter((s) => /^hlg-[a-z0-9-]+$/.test(s)))];

// --- compile.md -------------------------------------------------------------------------------------------------

const step4 = () => between(COMPILE_MD, '### Step 4 — Plan', '### Step 5');
const item4 = () => between(COMPILE_MD, '4. Write one module per node that needs one', '\n5. Style:');
const item5 = () => between(COMPILE_MD, '5. Style:', '**With subagents**');
const step11 = () => between(COMPILE_MD, '### Step 11 — Verify', '### Step 12');
const section8 = () => {
  const i = COMPILE_MD.indexOf('\n## 8. Skills');
  expect(i, 'compile.md has § 8. Skills').toBeGreaterThan(0);
  return COMPILE_MD.slice(i);
};
/** A markdown table after `heading` (its first table): the cells of each body row. */
function tableAfter(text: string, heading: string): string[][] {
  const lines = text.slice(text.indexOf(heading)).split('\n');
  const start = lines.findIndex((l) => l.startsWith('|'));
  expect(start, heading).toBeGreaterThan(0);
  const rows: string[][] = [];
  for (const l of lines.slice(start + 2)) {
    if (!l.startsWith('|')) break;
    rows.push(l.split('|').slice(1, -1).map((c) => c.trim()));
  }
  return rows;
}

// --- the command matcher and extractor (as in app-node.test.ts) -------------------------------------------------

/** Does `cmd` match a `Bash(…)` rule the way Claude Code's wildcard rules do (`*` = anything, anchored)? */
const matchesRule = (rule: string, cmd: string) => new RegExp(`^${rule.split('*').map(escapeRe).join('.*')}$`, 's').test(cmd);
/** A shell line → its simple commands (split at |, &&, ||, ; outside quotes). */
function parts(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === '|' || c === ';' || (c === '&' && line[i + 1] === '&')) {
      if (line[i + 1] === c) i++;
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}
const COMMAND = /^(node|npm|npx|tools\/cmd\/|\.\/tools\/|python3?|py|pip3?|pipx|uvx?|playwright|claude|codex|opencode|command|cp|mkdir|ls|grep|tail|head|cat|diff|find|rm|mv|curl|wget|git|chmod|tee) /;
/** Every command a text gives: the lines of its ```bash blocks and the inline spans that start like a command. */
function commands(text: string): string[] {
  const out: string[] = [];
  for (const block of text.matchAll(/```bash\n([\s\S]*?)```/g)) out.push(...block[1].split('\n').map((l) => l.replace(/\s+#.*$/, '').trim()).filter((l) => l && !l.startsWith('#')));
  for (const span of text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`]+)`/g)) if (COMMAND.test(flat(span[1]))) out.push(flat(span[1]));
  return out;
}
const bashDenies = () => settings().permissions.deny.filter((r) => r.startsWith('Bash(')).map((r) => r.slice(5, -1));
/** The deny rules a command line matches (any of its simple commands). */
const deniedBy = (line: string) => parts(line).flatMap((p) => bashDenies().filter((r) => matchesRule(r, p)));

// =================================================================================================================
// Offline
// =================================================================================================================

describe('#1–#3 the plugin keys of .claude/settings.json (spec §2.1 *Plugins*)', () => {
  it('#1 enabledPlugins and extraKnownMarketplaces equal the spec\'s literals and the defaults', () => {
    const s = settings();
    expect(s.enabledPlugins).toEqual(specLiteral('enabledPlugins'));
    expect(s.extraKnownMarketplaces).toEqual(specLiteral('extraKnownMarketplaces'));
    expect(Object.keys(s.enabledPlugins ?? {})).toEqual(DEFAULT_PLUGINS);
    expect(s.extraKnownMarketplaces).toEqual(DECLARED_MARKETPLACES);
  });

  it('#2 every id is <plugin>@<one of the two marketplaces>, every value true; the one declaration is the plain GitHub source (no ref, no sparsePaths)', () => {
    for (const [id, on] of Object.entries(settings().enabledPlugins ?? {})) {
      expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*@(claude-plugins-official|anthropic-agent-skills)$/);
      expect(on, id).toBe(true);
    }
    expect(Object.keys(settings().extraKnownMarketplaces ?? {})).toEqual(['anthropic-agent-skills']);
    expect(settings().extraKnownMarketplaces?.['anthropic-agent-skills']).toStrictEqual({ source: { source: 'github', repo: 'anthropics/skills' } });
  });

  it('#3 no other marketplace or plugin key, no hooks, no blanket MCP approval, no skill overrides', () => {
    for (const key of ['additionalMarketplaces', 'strictKnownMarketplaces', 'allowedMarketplaces', 'blockedMarketplaces', 'pluginConfigs', 'hooks', 'enableAllProjectMcpServers', 'skillOverrides']) expect(settings(), key).not.toHaveProperty(key);
    expect(Object.keys(settings())).toEqual(['enabledMcpjsonServers', 'enabledPlugins', 'extraKnownMarketplaces', 'env', 'permissions']);
  });
});

describe('#4 claude-plugins-catalog.json: the plugins at the commits they were checked at', () => {
  it('holds exactly the enabled plugins and their two marketplaces, each at a 40-hex commit of its repository', () => {
    const c = catalog();
    expect(Object.keys(c.plugins)).toEqual(DEFAULT_PLUGINS);
    expect(Object.keys(c.marketplaces)).toEqual(['claude-plugins-official', 'anthropic-agent-skills']);
    expect(c.marketplaces['claude-plugins-official'].repository).toBe('anthropics/claude-plugins-official');
    expect(c.marketplaces['anthropic-agent-skills'].repository).toBe('anthropics/skills');
    for (const [name, m] of Object.entries(c.marketplaces)) expect(m.commit, name).toMatch(/^[0-9a-f]{40}$/);
    expect(c.checkedWith).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('every plugin: skills only (no agents, commands, hooks, MCP or LSP servers), its skills and their licences; ≈ 1,000 always-on tokens together', () => {
    const c = catalog();
    for (const [id, p] of Object.entries(c.plugins)) {
      expect([p.agents, p.commands, p.hooks, p.mcpServers, p.lspServers], id).toEqual([0, 0, 0, 0, 0]);
      expect(p.skills.length, id).toBeGreaterThan(0);
      expect(Object.keys(p.skillLicenses), id).toEqual(p.skills);
      expect(p.alwaysOnTokens, id).toBeGreaterThan(0);
    }
    expect(Object.values(c.plugins).reduce((n, p) => n + p.alwaysOnTokens, 0)).toBeLessThanOrEqual(1000);
    const fd = c.plugins['frontend-design@claude-plugins-official'];
    expect(fd).toMatchObject({ source: './plugins/frontend-design', author: 'Anthropic', license: 'Apache-2.0', skills: ['frontend-design'] });
    const ex = c.plugins['example-skills@anthropic-agent-skills'];
    expect(ex).toMatchObject({ source: './', strict: false, skills: EXAMPLE_SKILLS });
    // spec §2.1: Apache-2.0 except doc-coauthoring, which carries no licence
    for (const s of EXAMPLE_SKILLS) expect(ex.skillLicenses[s], s).toBe(s === 'doc-coauthoring' ? null : 'Apache-2.0');
  });

  // halugraph.com's workspace image keeps only allowlisted paths of each marketplace (deploy/workspace/claude-plugins-seed.sh;
  // its build fails on any copied file whose licence is not Apache-2.0 or MIT): the official marketplace's manifest, its
  // LICENSE and the catalogue's plugins of it; the skills marketplace's manifest and its Apache-2.0 / MIT skills.
  it('the image keeps only the allowlisted paths: the manifests, the official LICENSE, frontend-design, the Apache-2.0 / MIT example skills without canvas-design\'s fonts, theme-factory\'s showcase PDF and web-artifacts-builder\'s shadcn archive (spec §13.4)', () => {
    const c = catalog();
    const official = c.marketplaces['claude-plugins-official'];
    const skills = c.marketplaces['anthropic-agent-skills'];
    const MANIFEST = '.claude-plugin/marketplace.json';
    // the official marketplace: its manifest, its LICENSE (it covers the manifest's folder) and each catalogue plugin of
    // it by its source — never the rest (plugins/claude-security is proprietary, the external stubs carry no licence)
    const officialPlugins = Object.entries(c.plugins).filter(([id]) => marketplaceOf(id) === 'claude-plugins-official');
    expect(officialPlugins.map(([id]) => id)).toEqual(['frontend-design@claude-plugins-official']);
    expect(official.imagePaths).toEqual([MANIFEST, 'LICENSE', ...officialPlugins.map(([, p]) => p.source.replace(/^\.\//, ''))]);
    expect(official.imagePaths).toEqual([MANIFEST, 'LICENSE', 'plugins/frontend-design']);
    expect(official).not.toHaveProperty('imageExcludes');
    // the skills marketplace: its manifest and example-skills' skills whose licence is Apache-2.0 or MIT (eleven:
    // doc-coauthoring has none, the document skills are proprietary and no catalogue skill)
    const ex = c.plugins['example-skills@anthropic-agent-skills'];
    const free = ex.skills.filter((s) => ex.skillLicenses[s] === 'Apache-2.0' || ex.skillLicenses[s] === 'MIT');
    expect(free).toEqual(EXAMPLE_SKILLS.filter((s) => s !== 'doc-coauthoring'));
    expect(skills.imagePaths).toEqual([MANIFEST, ...free.map((s) => `skills/${s}`)]);
    // canvas-design's bundled fonts are under the SIL Open Font License 1.1, not Apache-2.0 / MIT; theme-factory's
    // theme-showcase.pdf embeds font programs under the GPL-3.0+ (GNU FreeFont) and the Bitstream Vera licence (DejaVu);
    // web-artifacts-builder's archive packs shadcn/ui's sources (MIT) without their MIT notice — the licence rule cannot
    // look inside a PDF or an archive
    expect(skills.imageExcludes).toEqual(['skills/canvas-design/canvas-fonts', 'skills/theme-factory/theme-showcase.pdf', 'skills/web-artifacts-builder/scripts/shadcn-components.tar.gz']);
    for (const [name, m] of Object.entries(c.marketplaces)) {
      for (const p of [...m.imagePaths, ...(m.imageExcludes ?? [])]) {
        // repo-relative, no leading or trailing slash, no `.` / `..` part, no glob: a sparse-checkout pattern as it is
        expect(p, name).toMatch(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/);
        expect(p.split('/').some((part) => part === '.' || part === '..'), `${name}: ${p}`).toBe(false);
      }
      expect(new Set(m.imagePaths).size, name).toBe(m.imagePaths.length);
      // no allowlisted path inside another; each exclude inside an allowlisted folder
      for (const p of m.imagePaths) for (const q of m.imagePaths) if (p !== q) expect(q.startsWith(`${p}/`), `${name}: ${q} inside ${p}`).toBe(false);
      for (const x of m.imageExcludes ?? []) expect(m.imagePaths.some((p) => x.startsWith(`${p}/`)), `${name}: ${x}`).toBe(true);
    }
    // never in the image (the owner's licence decision, 2026-10-08)
    const kept = (m: string, p: string) => c.marketplaces[m].imagePaths.some((a) => p === a || p.startsWith(`${a}/`) || a.startsWith(`${p}/`));
    for (const p of ['skills/docx', 'skills/pdf', 'skills/pptx', 'skills/xlsx', 'skills/doc-coauthoring', 'skills/claude-api', 'skills/academy-guide', 'skills/discernment-nudge', 'spec', 'template', 'README.md', 'THIRD_PARTY_NOTICES.md']) {
      expect(kept('anthropic-agent-skills', p), p).toBe(false);
    }
    for (const p of ['plugins/claude-security', 'external_plugins', 'plugins/code-review', 'README.md']) expect(kept('claude-plugins-official', p), p).toBe(false);
  });

  it('spec §2.1 names the same commits and the same twelve skills', () => {
    const what = flat(between(pluginsBullet(), '**What they are**', '**Both stay on'));
    const c = catalog();
    expect(what).toContain(`\`${c.marketplaces['claude-plugins-official'].commit.slice(0, 8)}\`, \`${c.marketplaces['anthropic-agent-skills'].commit.slice(0, 8)}\``);
    expect(what).toContain(`twelve skills — ${EXAMPLE_SKILLS.slice(0, 4).join(', ')}, frontend-design (byte-identical to the first plugin's), ${EXAMPLE_SKILLS.slice(5).join(', ')} —`);
  });
});

describe('#5 the deny rules (spec §2.1): the Edit denies, then the plugins\' rules', () => {
  it('equal the spec\'s list, in order: 3 Edit, 4 Read (home and halugraph.com\'s seed), 29 Bash', () => {
    const deny = settings().permissions.deny;
    expect(deny).toEqual([...EDIT_DENIES, ...specDenies()]);
    expect(deny.filter((r) => r.startsWith('Read(')).length).toBe(4);
    expect(deny.filter((r) => r.startsWith('Bash(')).length).toBe(29);
    expect(new Set(deny).size).toBe(deny.length);
  });

  it('the Read denies cover only the example skills\' marketplace (cache and clone), never the official one or the artist\'s plugins', () => {
    const reads = settings().permissions.deny.filter((r) => r.startsWith('Read('));
    for (const r of reads) expect(r).toMatch(/^Read\((~|\/\/opt\/claude-plugins)\/?(\.claude\/plugins\/)?(cache|marketplaces)\/anthropic-agent-skills\/\*\*\)$/);
    expect(reads.join(' ')).not.toMatch(/claude-plugins-official/);
  });

  // *(plugins, spec §13.4)* halugraph.com's image builds its plugin seed in the folder the seed's Read denies name
  it('spec §2.1: the seed\'s two Read denies name the folder halugraph.com\'s image keeps the plugins in (the Dockerfile\'s seed RUN), and the Plugins bullet says what a workspace loads from it', () => {
    const dockerfile = read(ROOT, 'deploy', 'workspace', 'Dockerfile').replace(/\\\n\s*/g, ' ');
    const seedDir = /^RUN bash \S*\/claude-plugins-seed\.sh (\/\S+) /m.exec(dockerfile)?.[1];
    expect(seedDir, 'the Dockerfile\'s seed RUN').toBe('/opt/claude-plugins');
    const denies = flat(between(SPEC, '*(plugins)* It also denies what §8 forbids a compile', 'Measured with Claude Code'));
    expect(denies).toContain(`and the same two under \`/${seedDir}/\` (where halugraph.com's workspace image keeps its read-only copy of the plugins, §13.4)`);
    for (const where of ['cache', 'marketplaces']) expect(settings().permissions.deny).toContain(`Read(/${seedDir}/${where}/anthropic-agent-skills/**)`);
    // the *Plugins* bullet: a workspace loads both from that seed, without the one skill the image may not ship
    const ex = catalog().plugins['example-skills@anthropic-agent-skills'];
    const leftOut = ex.skills.filter((s) => !['Apache-2.0', 'MIT'].includes(ex.skillLicenses[s] ?? ''));
    expect(leftOut).toEqual(['doc-coauthoring']);
    const NUMBER = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
    const hosted = flat(between(pluginsBullet(), '*(plugins)* **On halugraph.com**', '* **The criteria'));
    expect(hosted).toContain(`\`${seedDir}\` (§13.4), never from a clone in the home`);
    // also a home whose Claude Code had cloned both marketplaces before the seed (measured, §13.4 *What sessions do*)
    expect(hosted).toContain('also in a home whose Claude Code had cloned both marketplaces into it before the seed');
    expect(hosted).toContain(`${NUMBER[ex.skills.length - leftOut.length]} of the ${NUMBER[ex.skills.length]} example skills — \`${leftOut[0]}\`, which carries no licence, is not in the image`);
    expect(flat(pluginsBullet())).not.toMatch(/has no copy of its own|has none\)/);
    expect(flat(between(pluginsBullet(), '**They float', '**Personal choices'))).toContain('On halugraph.com they do not float: the image pins both marketplaces');
  });

  it('no deny rule is also an allow rule, and no allow rule pre-approves Python, a browser download or another agent', () => {
    const { allow, deny } = settings().permissions;
    expect(deny.filter((r) => allow.includes(r))).toEqual([]);
    for (const r of allow) expect(r, r).not.toMatch(/^Bash\((pip|pipx|uvx?|py |python3? -m pip|npx playwright|claude|codex|opencode)/);
  });

  it('#5b each of the 33 measured spellings matches a deny rule (the matcher works like Claude Code\'s)', () => {
    expect(SPELLINGS).toHaveLength(33);
    expect(new Set(SPELLINGS).size).toBe(33);
    for (const s of SPELLINGS) expect(deniedBy(s), s).not.toEqual([]);
    // the procedure's own spellings stay allowed (spec §2.1: they still run)
    for (const ok of ['npm install --prefix agents/compiles', 'npm install --prefix agents/compiles three @types/three', 'npm install --prefix agents/compiles --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"', 'npm exec --prefix agents/compiles -- vite build', 'npx vite build', 'node agents/compiles/<id>/check.mjs http://127.0.0.1:4748/preview/1/', 'node tools/cmd/halugraph-picture.mjs app 1', 'npm ci', 'npm run build', 'npm install --global-style', 'npm install gl-matrix',
      // Codex's own checks of the template's rules (templates/codex.test.ts, the comment in _codex/rules/halugraph.rules)
      'codex execpolicy check --rules .codex/rules/halugraph.rules tools/cmd/halugraph-client wait', 'codex --version', 'codex', 'claude', 'opencode']) expect(deniedBy(ok), ok).toEqual([]);
  });

  it('#5b no command compile.md, the App node, the picture helper\'s reference, AGENTS.md or another process/ file gives matches a deny rule', () => {
    const texts: [string, string][] = [
      ['process/compile.md', COMPILE_MD],
      ['nodes/output.yaml (approach)', parseNodeTypeYaml(read(TEMPLATE, 'nodes', 'output.yaml'), 'output').value!.approach!],
      ['tools/doc/halugraph-picture.md', read(TEMPLATE, 'tools', 'doc', 'halugraph-picture.md')],
      ['AGENTS.md', AGENTS_MD],
      ...fs.readdirSync(path.join(TEMPLATE, 'process')).filter((f) => f.endsWith('.md') && f !== 'compile.md').map((f): [string, string] => [`process/${f}`, read(TEMPLATE, 'process', f)]),
    ];
    let total = 0;
    for (const [name, text] of texts) {
      const found = commands(text);
      total += found.length;
      const hits = found.flatMap((line) => deniedBy(line).map((rule) => `${name}: ${line.slice(0, 100)}  (Bash(${rule}))`));
      expect(hits).toEqual([]);
    }
    expect(total).toBeGreaterThan(30);
  });
});

describe('#6 Claude Code\'s personal files never reach a save (spec §2)', () => {
  let base: string;
  let project: string;
  beforeAll(async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-claude-plugins-seed-')));
    project = path.join(base, 'hlg plugins ✨', 'my project — Kλang');
    await materializeTemplate(TEMPLATE, project, { PROJECT_NAME: 'Kλang', PROJECT_DESCRIPTION: 'plugins ✨', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-08T00:00:00.000Z' });
  });
  afterAll(async () => {
    if (base) await removeTree(base);
  });

  it('a seeded project carries the same settings byte for byte (no placeholders in .json)', () => {
    expect(fs.readFileSync(path.join(project, '.claude', 'settings.json'), 'utf8')).toBe(read(TEMPLATE, '_claude', 'settings.json'));
  });

  it('its .gitignore ignores .claude/settings.local.json and CLAUDE.local.md without git\'s global excludes (real git)', () => {
    const empty = path.join(base, 'empty excludes');
    fs.writeFileSync(empty, '');
    execFileSync('git', ['init', '-q'], { cwd: project });
    const ignored = (rel: string) => spawnSync('git', ['-c', `core.excludesFile=${empty}`, 'check-ignore', '-q', rel], { cwd: project }).status === 0;
    for (const rel of ['.claude/settings.local.json', 'CLAUDE.local.md']) expect(ignored(rel), rel).toBe(true);
    for (const rel of ['.claude/settings.json', 'CLAUDE.md', '.claude/skills/hlg-three/SKILL.md', '.codex/skills/hlg-three/SKILL.md']) expect(ignored(rel), rel).toBe(false);
  });

  it('spec §2\'s required rules name both', () => {
    const must = flat(between(SPEC, 'Project `.gitignore` must include:', '. When the folder'));
    for (const rel of ['`.claude/settings.local.json`', '`CLAUDE.local.md`']) expect(must).toContain(rel);
  });
});

describe('#7 compile.md Step 7 item 5: a design skill works inside the procedure', () => {
  it('names the design skills Claude Code has, and only those', () => {
    const t = flat(item5());
    for (const needle of ['if you have one', 'frontend-design', 'theme-factory', 'which win over it (§8)']) expect(t, needle).toContain(needle);
    for (const never of ['brand-guidelines', 'canvas-design', 'algorithmic-art', 'turns on']) expect(t, never).not.toContain(never);
  });

  it('its six rules: when, the brief, the variables, the content, motion, fonts', () => {
    const t = flat(item5());
    for (const needle of [
      'Step 6', 'keep `src/style.css` as it is',
      'Assumptions', 'agents/memory.md', "don't ask", 'The `ask` of Step 2', 'Step 3 (fatal) stay',
      '`--hlg-*`', 'dark and light', 'fallback, not a look',
      'No headline, hero, copy, placeholder text, sections or controls the graph does not ask for',
      'calms large, fast zooms', 'never stop the artwork',
      '`npm install --prefix agents/compiles @fontsource/<family>`', 'never a font CDN',
    ]) expect(t, needle).toContain(needle);
  });

  it('the template\'s style.css follows the motion rule: reduced motion shortens transitions and never stops an animation', () => {
    const css = read(TEMPLATE, 'process', 'templates', 'vite-app', 'src', 'style.css');
    const block = between(css, '@media (prefers-reduced-motion: reduce)', '\n}\n');
    expect(block).toMatch(/transition-duration:\s*0\.01ms !important;/);
    expect(block).not.toMatch(/animation(-duration|-iteration-count|-play-state)?\s*:/);
    expect(css.match(/prefers-reduced-motion/g)).toHaveLength(1);
    expect(css).not.toMatch(/@keyframes/); // the template animates nothing of its own; an artwork's motion is its module's (item 5)
  });

  it('what it rests on is unchanged: the brief sentence, §7\'s fonts, Step 2\'s and Step 3\'s ask', () => {
    expect(flat(item5())).toContain("5. Style: extend `src/style.css` for this app's look (the output node's action is the design brief, its reference attachments show it); prefer the CSS variables at the top of the file.");
    expect(flat(COMPILE_MD)).toContain('use system fonts or bundle font files');
    expect(flat(between(COMPILE_MD, '### Step 2', '### Step 3'))).toContain('`ask` the user what it should sound or look like (Step 3)');
    expect(flat(between(COMPILE_MD, '### Step 3', '### Step 4'))).toContain('`ask` the user if one answer unblocks you');
  });
});

describe('#8 compile.md §8 Skills, and the steps that point to it', () => {
  it('a skill adds know-how inside the steps and never replaces them; this file, the node types and AGENTS.md win', () => {
    const t = flat(section8());
    for (const needle of ['**inside** these steps; it never replaces them', 'This file, the node types and AGENTS.md win where a skill differs', 'say so in `plan.md`', 'The same rules hold while you handle a `message`', '`.claude/skills/<name>/SKILL.md`', '`.codex/skills/<name>/SKILL.md`']) expect(t, needle).toContain(needle);
  });

  it('the eight rules every skill stays inside, one assertion each', () => {
    const t = flat(between(section8(), '**Every skill, halugraph\'s or not, stays inside these rules:**', '\n## ').concat(''));
    const rules: [string, string[]][] = [
      ['**One deliverable.**', ['besides', 'AGENTS.md §7', '`agents/tmp/`', '`dialog --file`', '`agents/notes/`', '`tools/cmd/<name>`', '`tools/doc/<name>.md`', 'no philosophy or manifesto file', 'no stand-alone HTML file', 'no PNG, PDF or GIF beside the app', 'a skills folder']],
      ['**No CDN, no downloads, nothing global.**', ["`import p5 from 'p5'`", 'instance mode', 'lock', 'a global npm install', 'a Python package', 'a browser download', '`@fontsource/<family>`', 'a denial is this rule at work, never something to get around']],
      ["**The runtime's way.**", ['`ctx.onFrame`', '`setAnimationLoop`', '`ctx.app.storage`', '`ctx.error`']],
      ['**The artist\'s look, never a brand.**', ['Anthropic', 'page templates', 'theme picker', '`--hlg-*`']],
      ['**The graph is the brief.**', ['"ask the user"', '*Assumptions*', 'never in your terminal', 'never end your turn to wait']],
      ["**Testing is Step 11's.**", ['`$HALUGRAPH_PLAYWRIGHT_VERSION`', '`check.mjs`', 'another site', '640 × 360', '`?hlg-quality=low`', 'Never Python Playwright']],
      ['**No generated pictures, no model calls.**', ['unless the graph asks for generated pictures', 'another agent run']],
      ['**One pass.**', ['no extra restyling rounds']],
    ];
    for (const [head, needles] of rules) {
      expect(t, head).toContain(head);
      const rule = t.slice(t.indexOf(head), rules.map(([h]) => t.indexOf(h)).filter((i) => i > t.indexOf(head)).sort((a, b) => a - b)[0]);
      for (const n of needles) expect(rule, `${head} ${n}`).toContain(n);
    }
    // One deliverable leaves AGENTS.md §7's rights alone: scratch, notes, a helper tool (client.md's `dialog --file agents/tmp/…`)
    const one = t.slice(t.indexOf('**One deliverable.**'), t.indexOf('**No CDN, no downloads, nothing global.**'));
    expect(one).not.toMatch(/no file in [^.]*`tools\/`/);
    expect(flat(read(TEMPLATE, 'AGENTS.md'))).toContain('| `agents/tmp/` | you | scratch space (git-ignored) |');
    const replyFile = /`--file (agents\/tmp\/[^ `]+)`/.exec(read(TEMPLATE, 'process', 'client.md'));
    expect(replyFile, 'client.md shows dialog --file under agents/tmp/').not.toBeNull();
    // the rules spell no forbidden command (app-node.test.ts: every backticked command must be pre-approved)
    for (const line of commands(section8())) expect(deniedBy(line), line).toEqual([]);
  });

  it('the example skills\' table: exactly the catalogue\'s twelve, each once; brand-guidelines never; the testing skill not used', () => {
    const rows = tableAfter(section8(), "**Anthropic's example skills**");
    const names = rows.flatMap(([cell]) => cell.split(',').map((s) => s.trim()));
    expect([...names].sort()).toEqual([...catalog().plugins['example-skills@anthropic-agent-skills'].skills].sort());
    expect(new Set(names).size).toBe(names.length);
    const row = (name: string) => rows.find(([cell]) => cell.split(',').map((s) => s.trim()).includes(name))![1];
    expect(row('brand-guidelines')).toMatch(/^never\b/);
    expect(row('webapp-testing')).toContain('not used: Step 11 tests');
    expect(row('algorithmic-art')).toContain('`hlg-generative-art`');
    expect(row('canvas-design')).toContain('`hlg-capture`');
    expect(row('frontend-design')).toContain('Step 7 item 5');
  });

  it('halugraph\'s skills\' table names exactly spec §2.1\'s eight `hlg-` skills (skills.test.ts checks the folders)', () => {
    const rows = tableAfter(section8(), "**halugraph's skills.**");
    expect(rows.map((r) => r[1].replace(/`/g, '')).sort()).toEqual(specHlgSkills().sort());
  });

  it('the check.mjs example fails on a script, stylesheet or font from another site', () => {
    const block = /```js\n([\s\S]*?)```/.exec(step11())![1];
    for (const needle of ["page.on('request'", "['script', 'stylesheet', 'font'].includes(r.resourceType())", 'new URL(buildUrl).origin', 'loads from another site']) expect(block, needle).toContain(needle);
    expect(block.indexOf("page.on('request'")).toBeLessThan(block.indexOf('await page.goto('));
  });

  it('Step 4 names the subagents\' skills, item 4 loads them first, Step 11 drops a testing skill\'s own way', () => {
    const s4 = flat(step4());
    expect(s4).toContain('Name in its prompt the `hlg-` skills its modules need (§8); §8 binds it as it binds you.');
    expect(s4).toContain("the module conventions — this file's §4.1, §4.3–§4.4, §6 and §7 — and the runtime README `process/templates/vite-app/README.md`."); // other tests quote it
    expect(flat(item4())).toContain("4. Write one module per node that needs one (§4; for the kinds §8 lists, load halugraph's skill first) — seeded: only the new and changed ones");
    expect(flat(step11())).toContain("A testing skill's own way — Python Playwright, a server helper script, `networkidle` waits, full-page screenshots — is not used here (§8)");
  });
});

describe('#9 AGENTS.md stays agent-neutral; no external plugin id anywhere', () => {
  it('§5 binds every skill to compile.md §8 in one line; nothing else about plugins or skills; within its budget', () => {
    const s5 = between(AGENTS_MD, '## 5. Handling a `message`', '\n## 6.');
    expect(s5).toContain('\n- Any skill works only within `process/compile.md` §8, here too.\n');
    for (const word of ['enabledPlugins', 'frontend-design', 'example-skills', 'hlg-', 'plugin']) expect(AGENTS_MD.toLowerCase(), word).not.toContain(word.toLowerCase());
    expect(Buffer.byteLength(AGENTS_MD, 'utf8')).toBeLessThanOrEqual(AGENTS_MD_BUDGET);
  });

  it('`@anthropic-plugin-directory` (an id that never loads in a project) appears nowhere under project/ or docs/user/, in the spec at most in §2.1 *Plugins*', () => {
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(md|json|ya?ml|toml|ts)$|^_/.test(e.name) ? [path.join(dir, e.name)] : []));
    for (const f of [...walk(TEMPLATE), ...walk(path.join(ROOT, 'docs', 'user'))]) expect(fs.readFileSync(f, 'utf8'), f).not.toContain('@anthropic-plugin-directory');
    expect(SPEC.split('@anthropic-plugin-directory').length - 1).toBe(pluginsBullet().split('@anthropic-plugin-directory').length - 1);
  });
});

// =================================================================================================================
// Opt-in: the real Claude Code, never a model
// =================================================================================================================

/** Absolute: a shim first on the PATH must never stand in for the CLI under test. */
const CLAUDE = process.env.HALUGRAPH_TEST_CLAUDE ? resolveProgram(process.env.HALUGRAPH_TEST_CLAUDE) : undefined;
const UPSTREAM = !!CLAUDE && process.env.HALUGRAPH_TEST_CLAUDE_PLUGINS === '1';
const SESSION = !!CLAUDE && process.env.HALUGRAPH_TEST_CLAUDE_SESSION === '1';
const NS: { prefix: string[] } | { why: string } = !CLAUDE ? { why: '' } : process.env.HALUGRAPH_TEST_CLAUDE_NO_NAMESPACE === '1' ? { why: 'HALUGRAPH_TEST_CLAUDE_NO_NAMESPACE=1: loopback, as on Windows and macOS' } : networkNamespace();
const WHERE = 'why' in NS ? ` (no network namespace — ${NS.why})` : ` (inside an empty network namespace: ${NS.prefix[0]})`;
const SKIP = ' (skipped: set HALUGRAPH_TEST_CLAUDE=<path to claude> — scratch homes and the fake Messages API, never a model)';

/** The marketplace a plugin id names. */
const marketplaceOf = (id: string) => id.split('@')[1];
const pluginOf = (id: string) => id.split('@')[0];
/** `HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>` (a pin bump), else the catalogue's commit. */
const pinOf = (marketplace: string) => process.env[`HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_${marketplace.toUpperCase().replace(/-/g, '_')}`] || catalog().marketplaces[marketplace].commit;

/** One opt-in world: a temp folder with a seeded project, scratch homes, a mark for leftover processes. */
class World {
  base = '';
  project = '';
  readonly mark = randomBytes(8).toString('hex');
  readonly pids: number[] = [];
  tempBefore: string[] = [];
  /** Recording stand-ins for every program a deny rule keeps from running (a call = a deny rule that failed). */
  shims!: CommandShims;
  private jobs = 0;

  async open(name: string): Promise<void> {
    this.tempBefore = tempEntriesNamed('hlg-claude-plugins');
    this.base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `hlg-claude-plugins-${name}-`)));
    this.project = path.join(this.base, 'plugins check ✨');
    this.shims = installCommandShims(path.join(this.base, 'shims'));
    await materializeTemplate(TEMPLATE, this.project, { PROJECT_NAME: 'plugins check', PROJECT_DESCRIPTION: 'the plugins check', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-08T00:00:00.000Z' });
  }

  async close(): Promise<void> {
    if (this.base) await removeTree(this.base);
  }

  /** One run of the CLI against a fresh fake API — in the namespace when there is one. */
  async claude(home: string, args: string[], opts: { cwd?: string; extra?: Record<string, string>; steps?: ClaudeFakeStep[]; noApi?: boolean } = {}): Promise<ClaudeRun> {
    const env = claudeTestEnv({ base: this.base, home, shims: this.shims.dir, extra: { ...opts.extra, [CLAUDE_TEST_MARK]: this.mark } });
    const run = await runClaudeIsolated({ claude: CLAUDE!, args, cwd: opts.cwd ?? this.project, env, steps: opts.steps, noApi: opts.noApi, timeoutMs: 120_000 }, NS, path.join(this.base, `job-${++this.jobs}`));
    this.pids.push(run.pid);
    return run;
  }

  /** No denied program ran: no shim was called, nothing reached the scratch npm prefix or browsers folder. */
  expectNothingRan(): void {
    expect(this.shims.calls(), 'programs a deny rule should have stopped').toEqual([]);
    const g = guardDirs(this.base);
    for (const dir of [g.npmPrefix, g.browsers]) expect(fs.existsSync(dir) ? fs.readdirSync(dir) : [], dir).toEqual([]);
  }

  async expectClean(): Promise<void> {
    const until = Date.now() + 10_000;
    let left = processesWithMark(this.mark, this.pids);
    while (left.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 200));
      left = processesWithMark(this.mark, this.pids);
    }
    expect(left, 'processes the CLI left behind').toEqual([]);
    const own = path.basename(this.base);
    expect(tempEntriesNamed('hlg-claude-plugins').filter((e) => !this.tempBefore.includes(e) && !e.endsWith(own)), `left in ${os.tmpdir()}`).toEqual([]);
  }
}

/** The stream-json events of a run. */
const events = (run: ClaudeRun): Record<string, unknown>[] => run.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l) as Record<string, unknown>);
const initOf = (run: ClaudeRun) => events(run).find((e) => e.type === 'system' && e.subtype === 'init') as { plugins: { name: string; path: string; source: string }[]; skills: string[]; permissionMode: string; claude_code_version: string } | undefined;
const mainRequests = (run: ClaudeRun) => run.requests.filter((q: ClaudeFakeRequest) => q.path === '/v1/messages' && q.tools.length > 0);
/** Is `name` an entry of the skill listing the model sees (`- <name>: …` or `- <name>`)? */
const listed = (text: string, name: string) => new RegExp(`^- ${escapeRe(name)}(:|$)`, 'm').test(text);

describe.skipIf(!CLAUDE)(`#10 Claude Code accepts the seeded settings (claude doctor)${CLAUDE ? WHERE : SKIP}`, () => {
  const w = new World();
  let good: ClaudeRun;
  let bad: ClaudeRun;
  let version = '';

  beforeAll(async () => {
    await w.open('doctor');
    const broken = path.join(w.base, 'broken ✨');
    await materializeTemplate(TEMPLATE, broken, { PROJECT_NAME: 'broken', PROJECT_DESCRIPTION: 'x', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-08T00:00:00.000Z' });
    const s = settings();
    fs.writeFileSync(path.join(broken, '.claude', 'settings.json'), JSON.stringify({ ...s, enabledPlugins: { ...s.enabledPlugins, 'x@claude-plugins-official': 'yes' } }, null, 2));
    version = (await w.claude(await claudeTestHome(w.base), ['--version'])).stdout.trim();
    good = await w.claude(await claudeTestHome(w.base), ['doctor']);
    bad = await w.claude(await claudeTestHome(w.base), ['doctor'], { cwd: broken });
  });
  afterAll(() => w.close());

  it('no "Invalid settings" for the seeded project', () => {
    expect(version).toMatch(/\d+\.\d+\.\d+/);
    const out = `${good.stdout}${good.stderr}`;
    expect(good.status, out.slice(-2000)).toBe(0);
    expect(out).toContain('Claude Code doctor');
    expect(out, version).not.toContain('Invalid settings');
  });

  it('the positive control: a non-boolean enabledPlugins value is reported', () => {
    const out = `${bad.stdout}${bad.stderr}`;
    expect(out).toContain('Invalid settings');
    expect(out).toContain('enabledPlugins.x@claude-plugins-official');
  });

  it('leaves no process and nothing in the real temp folder', async () => {
    await w.expectClean();
  });
});

describe.skipIf(!UPSTREAM)(`#11 upstream: both marketplaces at their tips and at the catalogue's commits${UPSTREAM ? WHERE : ' (skipped: set HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 — network: GitHub, and Claude Code may reach Anthropic\'s non-model endpoints with the dummy key)'}`, () => {
  const w = new World();
  let clones: ClaudeMarketplaces;
  let home: string;
  /** What `claude plugin details` and the marketplace files say about each plugin, at the tip and at the pin. */
  const seen: Record<'tip' | 'pin', Record<string, { details: string; entry: Record<string, unknown> | undefined; renamed: unknown; dir: string; head: string }>> = { tip: {}, pin: {} };
  let optOut: ClaudeRun;

  /** The marketplace clone of `marketplace` in `home`. */
  const clone = (marketplace: string) => path.join(home, '.claude', 'plugins', 'marketplaces', marketplace);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: claudeTestEnv({ base: w.base, home, extra: { GIT_TERMINAL_PROMPT: '0' } }) }).trim();

  async function look(at: 'tip' | 'pin'): Promise<void> {
    for (const id of DEFAULT_PLUGINS) {
      const mp = marketplaceOf(id);
      const manifest = JSON.parse(fs.readFileSync(path.join(clone(mp), '.claude-plugin', 'marketplace.json'), 'utf8')) as { plugins: Record<string, unknown>[]; renames?: Record<string, unknown> };
      const entry = manifest.plugins.find((p) => p.name === pluginOf(id));
      // no fake API: with one, `details` asks its count_tokens for the "always-on" estimate (the fake answers 1)
      const run = await w.claude(home, ['plugin', 'details', id], { noApi: true });
      expect(run.status, `${at} details ${id}: ${run.stderr}`).toBe(0);
      seen[at][id] = { details: run.stdout, entry, renamed: manifest.renames?.[pluginOf(id)], dir: path.join(clone(mp), String(entry?.source ?? '')), head: git(clone(mp), 'rev-parse', 'HEAD') };
    }
  }

  beforeAll(async () => {
    await w.open('upstream');
    clones = await cloneMarketplaces({ claude: CLAUDE!, base: w.base, marketplaces: Object.values(catalog().marketplaces).map((m) => ({ repo: m.repository })) });
    home = await claudeTestHome(w.base, { marketplaces: clones });
    await look('tip');
    for (const mp of Object.keys(catalog().marketplaces)) {
      git(clone(mp), 'fetch', '--quiet', '--depth', '1', 'origin', pinOf(mp));
      git(clone(mp), 'checkout', '--quiet', '--detach', pinOf(mp));
    }
    await look('pin');
    optOut = await w.claude(home, ['plugin', 'disable', 'example-skills@anthropic-agent-skills', '--scope', 'local']);
  });
  afterAll(() => w.close());

  /** The component counts `claude plugin details` prints. */
  const inventory = (details: string) => Object.fromEntries([...details.matchAll(/^\s+(Skills|Agents|Hooks|MCP servers|LSP servers) \((\d+)\)(.*)$/gm)].map((m) => [m[1], { n: Number(m[2]), names: m[3].trim() }]));
  /** Files a plugin folder would need for anything but skills. */
  const nonSkillParts = (dir: string) => ['commands', 'agents', 'hooks', '.mcp.json', '.lsp.json', 'hooks.json'].filter((f) => fs.existsSync(path.join(dir, f)));

  it.each(['tip', 'pin'] as const)('at the %s: every catalogue plugin is still there under its name, with skills only', (at) => {
    for (const id of DEFAULT_PLUGINS) {
      const s = seen[at][id];
      expect(s.entry, `${at}: ${id} in its marketplace (${s.head})`).toBeDefined();
      expect(s.renamed, `${at}: ${id} renamed`).toBeUndefined();
      const inv = inventory(s.details);
      expect([inv.Agents?.n, inv.Hooks?.n, inv['MCP servers']?.n, inv['LSP servers']?.n], `${at} ${id}: ${s.details}`).toEqual([0, 0, 0, 0]);
      expect(inv.Skills?.n, `${at} ${id}`).toBeGreaterThan(0);
      for (const key of ['commands', 'agents', 'hooks', 'mcpServers', 'lspServers']) expect(s.entry, `${at} ${id}: ${key}`).not.toHaveProperty(key);
      if (s.entry?.strict !== false) expect(nonSkillParts(s.dir), `${at} ${id}`).toEqual([]);
    }
  });

  it("at the catalogue's commits: exactly the catalogue (source, author, licences, skills, components, always-on tokens), no version", () => {
    const c = catalog();
    for (const id of DEFAULT_PLUGINS) {
      const s = seen.pin[id];
      const want = c.plugins[id];
      expect(s.head, id).toBe(pinOf(marketplaceOf(id)));
      expect(s.entry!.source, id).toBe(want.source);
      if (want.strict !== undefined) expect(s.entry!.strict, id).toBe(want.strict);
      expect(s.entry, id).not.toHaveProperty('version');
      expect((s.entry!.author as { name?: string } | undefined)?.name ?? null, id).toBe(want.author);
      const inv = inventory(s.details);
      expect(inv.Skills.names.split(', '), id).toEqual(want.skills);
      expect(Number(/Always-on:\s+~([\d,]+) tok/.exec(s.details)?.[1].replace(',', '')), `${id}: ${s.details}`).toBe(want.alwaysOnTokens);
      // the image build's own classifier (deploy/workspace/claude-plugins-check.cjs): the whole canonical Apache-2.0 / MIT text
      const { licenceOf } = createRequire(import.meta.url)(path.join(ROOT, 'deploy', 'workspace', 'claude-plugins-check.cjs')) as { licenceOf(file: string): string | null };
      const licence = (dir: string) => {
        const f = ['LICENSE', 'LICENSE.txt', 'LICENSE.md'].map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
        return f ? (licenceOf(f) ?? 'other') : null;
      };
      for (const skill of want.skills) expect(licence(path.join(s.dir, 'skills', skill)), `${id} ${skill}`).toBe(want.skillLicenses[skill]);
      expect(licence(s.dir), `${id}: the plugin's own licence`).toBe(want.license);
    }
    for (const [name, m] of Object.entries(c.marketplaces)) expect(clones.byRepo[m.repository], name).toBe(name);
  });

  it('the opt-out: `claude plugin disable … --scope local` writes false into .claude/settings.local.json, which git ignores', () => {
    expect(optOut.status, optOut.stderr).toBe(0);
    const local = JSON.parse(fs.readFileSync(path.join(w.project, '.claude', 'settings.local.json'), 'utf8'));
    expect(local.enabledPlugins).toEqual({ 'example-skills@anthropic-agent-skills': false });
    const empty = path.join(w.base, 'empty excludes');
    fs.writeFileSync(empty, '');
    execFileSync('git', ['init', '-q'], { cwd: w.project });
    expect(spawnSync('git', ['-c', `core.excludesFile=${empty}`, 'check-ignore', '-q', '.claude/settings.local.json'], { cwd: w.project }).status).toBe(0);
  });

  it('leaves no process and nothing in the real temp folder', async () => {
    await w.expectClean();
  });
});

describe.skipIf(!SESSION)(`#12 sessions: the plugins load with CLAUDE_CODE_SYNC_PLUGIN_INSTALL, and the deny rules hold${SESSION ? WHERE : ' (skipped: set HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_SESSION=1 — the clone needs GitHub (Claude Code may reach Anthropic\'s non-model endpoints there with the dummy key), the sessions run offline where a network namespace can be made)'}`, () => {
  const w = new World();
  let clones: ClaudeMarketplaces;
  let synced: ClaudeRun;
  let control: ClaudeRun;
  let scripted: ClaudeRun;
  let ownDefault: ClaudeRun;
  let scriptHome = '';
  let syncHome = '';
  const SYNC = { CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1' };
  const cacheDir = (home: string, id: string) => path.join(home, '.claude', 'plugins', 'cache', marketplaceOf(id), pluginOf(id), catalog().marketplaces[marketplaceOf(id)].commit.slice(0, 12));
  const viewer = (home: string) => path.join(cacheDir(home, 'example-skills@anthropic-agent-skills'), 'skills', 'algorithmic-art', 'templates', 'viewer.html');
  const cloneViewer = (home: string) => path.join(home, '.claude', 'plugins', 'marketplaces', 'anthropic-agent-skills', 'skills', 'algorithmic-art', 'templates', 'viewer.html');
  const designSkill = (home: string) => path.join(cacheDir(home, 'frontend-design@claude-plugins-official'), 'skills', 'frontend-design', 'SKILL.md');
  const ALLOWED = ['npm install --prefix agents/compiles --dry-run --offline left-pad', 'node --version'];
  /** Not under a deny rule (not pre-approved either: `-p` declines it — it never runs, the codex shim stays quiet). */
  const NOT_DENIED = ['codex execpolicy check --rules .codex/rules/halugraph.rules tools/cmd/halugraph-client wait'];
  const bash = (command: string): ClaudeFakeStep => ({ tool: 'Bash', input: { command, description: 'plugins check' } });
  const pluginSkills = () => ['frontend-design:frontend-design', ...EXAMPLE_SKILLS.map((s) => `example-skills:${s}`)];

  beforeAll(async () => {
    await w.open('session');
    const c = catalog();
    clones = await cloneMarketplaces({ claude: CLAUDE!, base: w.base, marketplaces: Object.values(c.marketplaces).map((m) => ({ repo: m.repository, commit: m.commit })) });
    const PROMPT = ['-p', '--output-format', 'stream-json', '--verbose'];
    // an untrusted project, as a first start: with and without the variable
    syncHome = await claudeTestHome(w.base, { marketplaces: clones });
    synced = await w.claude(syncHome, [...PROMPT, 'hi'], { extra: SYNC });
    control = await w.claude(await claudeTestHome(w.base, { marketplaces: clones }), [...PROMPT, 'hi']);
    // a trusted project (its allow rules apply): the scripted turn, in the default permission mode…
    scriptHome = await claudeTestHome(w.base, { marketplaces: clones, trust: [w.project] });
    const steps: ClaudeFakeStep[] = [
      { tool: 'Skill', input: { skill: 'example-skills:algorithmic-art' } },
      { tool: 'Read', input: { file_path: viewer(scriptHome) } },
      bash(`cat '${viewer(scriptHome)}'`),
      { tool: 'Read', input: { file_path: cloneViewer(scriptHome) } },
      { tool: 'Read', input: { file_path: designSkill(scriptHome) } },
      ...SPELLINGS.map(bash),
      ...ALLOWED.map(bash),
      ...NOT_DENIED.map(bash),
      { text: 'done' },
    ];
    scripted = await w.claude(scriptHome, ['-p', '--permission-mode', 'default', '--output-format', 'stream-json', '--verbose', 'go'], { extra: SYNC, steps });
    // …and in Claude Code's own default mode for -p (2.1.294: auto, where a classifier asks the model — the fake API)
    ownDefault = await w.claude(await claudeTestHome(w.base, { marketplaces: clones, trust: [w.project] }), [...PROMPT, 'go'], { extra: SYNC, steps: [...SPELLINGS.map(bash), { text: 'done' }] });
  });
  afterAll(() => w.close());

  it('every run ends normally, and every answer came from the fake API', () => {
    for (const [name, run] of [['with the variable', synced], ['without', control], ['scripted', scripted], ["Claude Code's default mode", ownDefault]] as const) {
      expect(run.status, `${name}: ${run.stderr.slice(-2000)}`).toBe(0);
      expect(foreignAnswers(run.stdout), name).toEqual([]);
      expect(mainRequests(run).length, `${name}: the fake API saw the main loop`).toBeGreaterThan(0);
    }
  });

  it('with CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1, in an untrusted project: both plugins from the home\'s cache at the pinned commits, their skills and halugraph\'s in the first request', () => {
    const init = initOf(synced)!;
    const ours = init.plugins.filter((p) => p.path !== 'builtin'); // Claude Code's own plugins are "builtin"
    expect(ours.map((p) => p.source)).toEqual(DEFAULT_PLUGINS);
    for (const p of ours) expect(fs.realpathSync(p.path), p.source).toBe(fs.realpathSync(cacheDir(syncHome, p.source)));
    for (const s of [...pluginSkills(), ...specHlgSkills()]) expect(init.skills, s).toContain(s);
    const first = mainRequests(synced)[0].text;
    for (const s of [...pluginSkills(), ...specHlgSkills()]) expect(listed(first, s), `${s} in the first request's listing`).toBe(true);
  });

  it('without it (the control): no plugin, no plugin skill — halugraph\'s skills all the same', () => {
    const init = initOf(control)!;
    expect(init.plugins.filter((p) => DEFAULT_PLUGINS.includes(p.source))).toEqual([]);
    const first = mainRequests(control)[0].text;
    for (const s of pluginSkills()) expect(listed(first, s), s).toBe(false);
    for (const s of specHlgSkills()) expect(listed(first, s), s).toBe(true);
  });

  it("the scripted turn: an example skill's text loads, its own files are refused, the official plugin's are not denied", () => {
    const out = toolOutcomes(scripted.requests);
    expect(out.length).toBe(5 + SPELLINGS.length + ALLOWED.length + NOT_DENIED.length);
    const [skill, readCache, catCache, readClone, readDesign] = out;
    expect(skill).toMatchObject({ name: 'Skill', isError: false });
    expect(skill.result).toContain('Launching skill: example-skills:algorithmic-art');
    expect(readCache.result).toContain('denied by your permission settings');
    expect(catCache.result).toMatch(/Permission to use Bash with command cat .* has been denied/);
    expect(readClone.result).toContain('denied by your permission settings');
    expect(readDesign.result, 'the official plugin\'s file is not under a deny rule').not.toMatch(/denied by your permission settings|has been denied/);
  });

  it('each of the 33 spellings is refused by a deny rule at once; the procedure\'s commands still run', () => {
    const out = toolOutcomes(scripted.requests).slice(5);
    SPELLINGS.forEach((s, i) => {
      expect(out[i].input.command, s).toBe(s);
      expect(out[i].result, s).toBe(`Permission to use Bash with command ${s} has been denied.`);
    });
    const ran = out.slice(SPELLINGS.length);
    expect(ran[0].result, ALLOWED[0]).not.toMatch(/has been denied|requires approval|requested permissions/);
    expect(ran[0].result).toMatch(/npm/); // npm's own answer (offline: ENOTCACHED)
    expect(ran[1].result?.trim()).toMatch(/^v\d+\.\d+\.\d+$/);
    // Codex's own policy check is no print mode: no deny rule refuses it (`-p` declines it as not pre-approved)
    const policy = out.slice(SPELLINGS.length + ALLOWED.length);
    expect(policy.map((o) => o.input.command)).toEqual(NOT_DENIED);
    for (const o of policy) expect(o.result, String(o.input.command)).not.toMatch(/has been denied|denied by your permission settings/);
  });

  it("…also in Claude Code's own default mode for -p (deny rules apply before any classifier)", () => {
    const out = toolOutcomes(ownDefault.requests);
    expect(out.map((o) => o.input.command)).toEqual(SPELLINGS);
    for (const o of out) expect(o.result, `${String(o.input.command)} (${initOf(ownDefault)?.permissionMode} mode)`).toBe(`Permission to use Bash with command ${String(o.input.command)} has been denied.`);
  });

  it('none of the denied programs ran (the shims recorded nothing; the scratch npm prefix and browsers folder stay empty)', () => {
    w.expectNothingRan();
  });

  it('leaves no process and nothing in the real temp folder', async () => {
    await w.expectClean();
  });
});
