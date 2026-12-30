/**
 * The MCP side of the project template (spec §6.5 "Project template"): `.mcp.json`, the `.claude/settings.json`
 * and `.codex/config.toml` entries, *(OpenCode)* `opencode.json`'s `mcp.halugraph` (the rest of that file:
 * opencode.test.ts), the seeded relay `tools/cmd/halugraph-mcp.mjs`, AGENTS.md §13, `tools/doc/halugraph-mcp.md`
 * and the compile procedure's MCP notes.
 *
 * Checked as files (exact keys, JSON / TOML that parse), against docs/spec.md §6.5 (the `.mcp.json` literal, the
 * tools table, the resources), through the REAL `halugraph init` copier (src/server/templates.ts: `_mcp.json` →
 * `.mcp.json`, the relay executable), and by starting the seeded relay exactly as each agent CLI would — the
 * command, arguments and working folder of `.mcp.json` / `.codex/config.toml` / `opencode.json`, the environment
 * of `.claude/settings.json` / Codex's `env` table / OpenCode's `environment` — against a fake halugraph
 * (mcpRelayHarness.ts), which then sees the variables that size `wait_for_event`.
 *
 * Opt-in with the real CLIs (no model, no login, scratch config folders — never the user's own ~/.claude* or
 * ~/.codex): HALUGRAPH_TEST_CLAUDE=<path to claude> runs `claude mcp list` in a seeded project (untrusted →
 * "Pending approval", pre-trusted scratch .claude.json → "Connected": the relay answers the health check while
 * halugraph is not running); HALUGRAPH_TEST_CODEX=<path to codex> runs `codex mcp get halugraph --json` with a
 * scratch CODEX_HOME that trusts the project (Codex fails the whole config on one bad value).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { materializeTemplate } from '../src/server/templates';
import { MCP_ENV_HEADER } from '../src/shared/api';
import { errorResult, halugraphTools, type McpServices } from '../src/server/mcp/tools';
import { checkArguments } from '../src/server/mcp/schema';
import { MAX_CAP_S, parseRelayEnv, waitCapSeconds } from '../src/server/mcp/waitCaps';
import { forceKill, removeTree } from '../src/server/testSpawn';
import { AGENTS_MD_BUDGET } from './agentsMdBudget';
import { FakeHalugraph, IS_WINDOWS, RelayProcess } from './mcpRelayHarness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');
const SPEC = fs.readFileSync(path.join(HERE, '..', 'docs', 'spec.md'), 'utf8');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** docs/spec.md §6.5 with line breaks and indentation folded into single spaces. */
const SPEC_65 = (() => {
  const start = SPEC.indexOf('### 6.5 MCP transport');
  return SPEC.slice(start, SPEC.indexOf('\n## ', start));
})();
const flat = (s: string) => s.replace(/\s+/g, ' ');

// ---------------------------------------------------------------------------
// A strict reader for the TOML that .codex/config.toml uses (comments, [tables], strings, integers,
// booleans, arrays of strings, inline tables of strings). Anything else throws: the file must stay
// within what this (and Codex) reads unambiguously.
// ---------------------------------------------------------------------------

type TomlValue = string | number | boolean | string[] | Record<string, string>;

function tomlString(src: string, at: number): [string, number] {
  if (src[at] !== '"') throw new Error(`expected a string at ${src.slice(at)}`);
  let out = '';
  for (let i = at + 1; i < src.length; i++) {
    const c = src[i];
    if (c === '"') return [out, i + 1];
    if (c === '\\') {
      const e = src[++i];
      const map: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r' };
      if (!(e in map)) throw new Error(`unsupported escape \\${e}`);
      out += map[e];
    } else out += c;
  }
  throw new Error(`unterminated string: ${src.slice(at)}`);
}

const STR = '"(?:[^"\\\\]|\\\\.)*"';
const ENTRY = `([A-Za-z0-9_-]+)\\s*=\\s*(${STR})`;

function tomlValue(src: string): TomlValue {
  const s = src.trim();
  if (new RegExp(`^${STR}$`).test(s)) return tomlString(s, 0)[0];
  if (/^-?\d+$/.test(s)) return Number(s);
  if (s === 'true' || s === 'false') return s === 'true';
  // arrays of strings (a trailing comma allowed), inline tables of strings (none: TOML 1.0)
  if (new RegExp(`^\\[\\s*(?:${STR}\\s*(?:,\\s*${STR}\\s*)*,?\\s*)?\\]$`).test(s)) return [...s.matchAll(new RegExp(STR, 'g'))].map((m) => tomlString(m[0], 0)[0]);
  if (new RegExp(`^\\{\\s*(?:${ENTRY}\\s*(?:,\\s*${ENTRY}\\s*)*)?\\}$`).test(s)) {
    const out: Record<string, string> = {};
    for (const m of s.matchAll(new RegExp(ENTRY, 'g'))) {
      if (m[1] in out) throw new Error(`key ${m[1]} twice in ${s}`);
      out[m[1]] = tomlString(m[2], 0)[0];
    }
    return out;
  }
  throw new Error(`unsupported TOML value: ${s}`);
}

function parseToml(text: string): Record<string, Record<string, TomlValue>> {
  const tables: Record<string, Record<string, TomlValue>> = { '': {} };
  let current = '';
  for (const raw of text.split('\n')) {
    // a comment starts at a # outside a string
    let line = '';
    let inString = false;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c === '"' && raw[i - 1] !== '\\') inString = !inString;
      if (c === '#' && !inString) break;
      line += c;
    }
    line = line.trim();
    if (!line) continue;
    const table = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (table) {
      if (tables[table[1]]) throw new Error(`table [${table[1]}] defined twice`);
      current = table[1];
      tables[current] = {};
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) throw new Error(`not a TOML line: ${raw}`);
    if (kv[1] in tables[current]) throw new Error(`key ${kv[1]} twice in [${current}]`);
    tables[current][kv[1]] = tomlValue(kv[2]);
  }
  return tables;
}

describe('the strict TOML reader used here', () => {
  it('reads what it supports and refuses the rest', () => {
    expect(parseToml('a = "x # not a comment" # comment\n[t.u]\nb = 600\nc = ["p", "q"]\nd = { K = "1", L = "a,b" }\ne = true\n')).toEqual({
      '': { a: 'x # not a comment' },
      't.u': { b: 600, c: ['p', 'q'], d: { K: '1', L: 'a,b' }, e: true },
    });
    for (const bad of ['a = x', 'a = "x', '[t]\n[t]', 'a = 1\na = 2', 'a = 1.5', "a = 'x'", 'a = { K = 1 }', 'x']) expect(() => parseToml(bad), bad).toThrow();
  });
});

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

interface McpJson {
  mcpServers: Record<string, { type: string; command: string; args: string[]; env?: Record<string, string>; timeout?: number }>;
}
const mcpJson = () => JSON.parse(read('_mcp.json')) as McpJson;
const settings = () => JSON.parse(read('_claude/settings.json')) as { enabledMcpjsonServers?: string[]; enableAllProjectMcpServers?: boolean; env?: Record<string, string>; permissions: { allow: string[] } };
const codexServer = () => parseToml(read('_codex/config.toml'))['mcp_servers.halugraph'];
/** *(OpenCode)* `opencode.json`'s server entry (the whole file: opencode.test.ts). */
const opencodeServer = () => (JSON.parse(read('opencode.json')) as { mcp: { halugraph: { type: string; command: string[]; timeout: number; environment: Record<string, string> } } }).mcp.halugraph;

describe('.mcp.json (spec §6.5)', () => {
  it('is exactly the spec\'s server entry: node + the relative relay path, no ${…}, no timeout', () => {
    const literal = /`\.mcp\.json`:\s*`(\{[^`]+\})`/.exec(flat(SPEC_65))?.[1];
    expect(literal, 'the .mcp.json literal of spec §6.5').toBeTruthy();
    expect(mcpJson()).toEqual(JSON.parse(literal!));
    expect(mcpJson()).toEqual({ mcpServers: { halugraph: { type: 'stdio', command: 'node', args: ['tools/cmd/halugraph-mcp.mjs'] } } });
    const text = read('_mcp.json');
    expect(text).not.toContain('${'); // Claude Code never sets a project-folder variable for it
    expect(text).not.toMatch(/"timeout"/); // in Claude Code a hard per-call cap
    expect(text).not.toMatch(/\{\{|\r/);
    expect(text.endsWith('}\n')).toBe(true);
  });

  it('names a relay that is shipped next to it', () => {
    for (const arg of mcpJson().mcpServers.halugraph.args) expect(fs.existsSync(path.join(ROOT, ...arg.split('/'))), arg).toBe(true);
  });
});

describe('.claude/settings.json: the MCP server needs no question once the folder is trusted (spec §6.5)', () => {
  it('approves exactly the .mcp.json server by name (not every project server)', () => {
    expect(settings().enabledMcpjsonServers).toEqual(Object.keys(mcpJson().mcpServers));
    expect(settings().enableAllProjectMcpServers).toBeUndefined();
  });

  it('turns Claude Code\'s auto-background of long MCP calls off (a wait would end in a "not user input" turn)', () => {
    expect(settings().env).toEqual({ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' });
  });

  it('allows every halugraph tool with one rule, and no other server', () => {
    const mcp = settings().permissions.allow.filter((r) => r.startsWith('mcp__'));
    expect(mcp).toEqual(['mcp__halugraph']);
  });
});

describe('.codex/config.toml: [mcp_servers.halugraph] (spec §6.5)', () => {
  it('has exactly the documented keys and values', () => {
    expect(codexServer()).toEqual({
      command: 'node',
      args: ['tools/cmd/halugraph-mcp.mjs'],
      startup_timeout_sec: 20,
      tool_timeout_sec: 600,
      default_tools_approval_mode: 'approve',
      env: { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '600' },
    });
  });

  it('agrees with itself and with .mcp.json: the relay learns the real tool timeout; the same command line', () => {
    const s = codexServer() as { command: string; args: string[]; tool_timeout_sec: number; env: Record<string, string>; default_tools_approval_mode: string };
    expect(Number(s.env.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC)).toBe(s.tool_timeout_sec);
    // the server caps a wait at min(540, timeout − 60): the 540 s wait fits, with a margin
    expect(Math.min(540, s.tool_timeout_sec - 60)).toBe(540);
    const claude = mcpJson().mcpServers.halugraph;
    expect([s.command, ...s.args]).toEqual([claude.command, ...claude.args]);
    expect(['auto', 'prompt', 'writes', 'approve']).toContain(s.default_tools_approval_mode); // Codex 0.159's variants
  });

  it('keeps the MCP table after the top-level keys (TOML puts keys after a header into that table)', () => {
    const text = read('_codex/config.toml');
    expect(text.indexOf('[mcp_servers.halugraph]')).toBeGreaterThan(text.indexOf('approval_policy = '));
    expect(parseToml(text)[''].sandbox_mode).toBe('workspace-write');
  });
});

// ---------------------------------------------------------------------------
// Seeded by the real init copier, started the way the CLIs start it
// ---------------------------------------------------------------------------

describe('a seeded project (src/server/templates.ts materializeTemplate)', () => {
  let base: string;
  let project: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg mcp seed ✨ '));
    project = path.join(base, 'my project — Kλang');
    await materializeTemplate(ROOT, project, { PROJECT_NAME: 'Kλang "x"', PROJECT_DESCRIPTION: 'd', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-01T00:00:00.000Z' });
  });
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  });
  afterAll(async () => {
    if (base) await removeTree(base);
  });

  it('has .mcp.json, the relay (byte for byte) and the three CLI configs', () => {
    expect(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8')).toBe(read('_mcp.json'));
    expect(fs.existsSync(path.join(project, '_mcp.json'))).toBe(false);
    expect(fs.readFileSync(path.join(project, 'tools', 'cmd', 'halugraph-mcp.mjs')).equals(fs.readFileSync(path.join(ROOT, 'tools', 'cmd', 'halugraph-mcp.mjs')))).toBe(true);
    expect(fs.existsSync(path.join(project, 'tools', 'doc', 'halugraph-mcp.md'))).toBe(true);
    const s = JSON.parse(fs.readFileSync(path.join(project, '.claude', 'settings.json'), 'utf8')) as ReturnType<typeof settings>;
    expect(s.enabledMcpjsonServers).toEqual(['halugraph']);
    expect(s.env).toEqual({ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' });
    expect(s.permissions.allow).toContain('mcp__halugraph');
    expect(parseToml(fs.readFileSync(path.join(project, '.codex', 'config.toml'), 'utf8'))['mcp_servers.halugraph']).toEqual(codexServer());
    expect(fs.readFileSync(path.join(project, 'opencode.json'), 'utf8')).toBe(read('opencode.json'));
  });

  it.skipIf(IS_WINDOWS)('the relay is executable (POSIX; Windows has no permission bits — init commits tools/cmd/* as 100755 there, src/server/git.ts)', () => {
    expect(fs.statSync(path.join(project, 'tools', 'cmd', 'halugraph-mcp.mjs')).mode & 0o111).toBe(0o111);
  });

  /** Start the seeded relay as `command` + `args` in the project folder (`node` = this Node). */
  function startAs(command: string, args: string[], env: Record<string, string | undefined>): RelayProcess {
    expect(command).toBe('node');
    const relay = path.join(project, ...args[0].split('/'));
    const r = new RelayProcess(relay, { root: project, cwd: project, env });
    cleanups.push(() => r.dispose());
    return r;
  }

  it('Claude Code: .mcp.json\'s command in the project folder, with settings.json\'s env → halugraph hears auto-background is off', async () => {
    const f = new FakeHalugraph(project);
    cleanups.push(() => f.stop({ removeInstance: true }));
    await f.start();
    const server = JSON.parse(fs.readFileSync(path.join(project, '.mcp.json'), 'utf8')) as McpJson;
    const s = JSON.parse(fs.readFileSync(path.join(project, '.claude', 'settings.json'), 'utf8')) as ReturnType<typeof settings>;
    const r = startAs(server.mcpServers.halugraph.command, server.mcpServers.halugraph.args, { ...s.env });
    const init = await r.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.286' } });
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('fake-halugraph');
    const header = String(f.upgrades[0].headers[MCP_ENV_HEADER]);
    expect(JSON.parse(header)).toEqual({ autoBackgroundMs: '0' });
    // …which is what earns Claude Code the longest wait (src/server/mcp/waitCaps.ts)
    expect(waitCapSeconds('claude-code', parseRelayEnv(header))).toBe(MAX_CAP_S);
  });

  it('Codex: config.toml\'s command with Codex\'s whitelisted environment + its env table → halugraph hears the 600 s tool timeout', async () => {
    const f = new FakeHalugraph(project);
    cleanups.push(() => f.stop({ removeInstance: true }));
    await f.start();
    const c = parseToml(fs.readFileSync(path.join(project, '.codex', 'config.toml'), 'utf8'))['mcp_servers.halugraph'] as { command: string; args: string[]; env: Record<string, string> };
    // Codex passes only a whitelist of variables (FINDINGS: HOME LANG PATH SHELL TERM TMPDIR USER; Windows: the
    // system ones) plus its env table: nothing of ours may be needed from anywhere else
    const keep = IS_WINDOWS ? ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COMSPEC', 'ComSpec', 'WINDIR', 'windir'] : ['HOME', 'LANG', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'];
    const env: Record<string, string | undefined> = {};
    for (const k of Object.keys(process.env)) env[k] = keep.some((x) => x.toUpperCase() === k.toUpperCase()) ? process.env[k] : undefined;
    const r = startAs(c.command, c.args, { ...env, ...c.env });
    const init = await r.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', title: 'Codex', version: '0.159.3' } });
    expect((init.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
    const header = String(f.upgrades[0].headers[MCP_ENV_HEADER]);
    expect(JSON.parse(header)).toEqual({ toolTimeoutSec: '600' });
    // …which is what earns Codex the longest wait, still 60 s inside its own tool_timeout_sec
    expect(waitCapSeconds('codex-mcp-client', parseRelayEnv(header))).toBe(MAX_CAP_S);
    expect(waitCapSeconds('codex-mcp-client', parseRelayEnv(header)) + 60).toBeLessThanOrEqual(Number(c.env.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC));
  });

  it('OpenCode: opencode.json\'s command (command[0] + the rest) in the project folder, its whole environment + `environment` → halugraph hears the 600 s timeout', async () => {
    const f = new FakeHalugraph(project);
    cleanups.push(() => f.stop({ removeInstance: true }));
    await f.start();
    const oc = (JSON.parse(fs.readFileSync(path.join(project, 'opencode.json'), 'utf8')) as { mcp: { halugraph: ReturnType<typeof opencodeServer> } }).mcp.halugraph;
    expect(oc.type).toBe('local');
    // OpenCode spawns command[0] with command.slice(1), cwd = where it was started, env = its own + `environment`
    const r = startAs(oc.command[0], oc.command.slice(1), { ...oc.environment });
    const init = await r.request('initialize', { protocolVersion: '2025-11-25', capabilities: { roots: {} }, clientInfo: { name: 'opencode', version: '1.18.34' } });
    expect((init.result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
    const header = String(f.upgrades[0].headers[MCP_ENV_HEADER]);
    expect(JSON.parse(header)).toEqual({ toolTimeoutSec: '600' });
    // …which earns OpenCode the longest wait, 60 s inside its own `timeout` (milliseconds)
    expect(waitCapSeconds('opencode', parseRelayEnv(header))).toBe(MAX_CAP_S);
    expect(oc.timeout / 1000 - 60).toBeGreaterThanOrEqual(waitCapSeconds('opencode', parseRelayEnv(header)));
  });

  it('halugraph not running: the seeded relay answers the handshake itself (what makes `claude mcp list` say Connected)', async () => {
    fs.rmSync(path.join(project, 'util', 'instance.json'), { force: true });
    const r = startAs('node', mcpJson().mcpServers.halugraph.args, {});
    const init = await r.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.286' } });
    expect((init.result as { instructions: string }).instructions).toMatch(/not running/);
    expect(((await r.request('tools/list', {})).result as { tools: unknown[] }).tools).toEqual([]);
    r.endStdin();
    expect(await r.exitWithin(5000)).not.toBeNull();
  });

  // ---- the real CLIs (opt-in) ------------------------------------------------------------------------

  const claude = process.env.HALUGRAPH_TEST_CLAUDE;
  const codex = process.env.HALUGRAPH_TEST_CODEX;

  /** A scratch HOME for a CLI: the minimal environment of a fresh user, so nothing of the real user leaks in. */
  function scratchEnv(home: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TERM: 'dumb', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CODEX_HOME: home };
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'PATHEXT', 'TEMP', 'TMP', 'COMSPEC', 'ComSpec', 'APPDATA', 'LOCALAPPDATA']) if (process.env[k]) env[k] = process.env[k];
    return env;
  }

  it.skipIf(!claude)(`claude mcp list: "Pending approval" untrusted, "Connected" trusted${claude ? '' : ' (skipped: set HALUGRAPH_TEST_CLAUDE=<path to claude> — runs with a scratch HOME, no model)'}`, () => {
    fs.rmSync(path.join(project, 'util', 'instance.json'), { force: true });
    const untrusted = fs.mkdtempSync(path.join(base, 'home-u-'));
    const trusted = fs.mkdtempSync(path.join(base, 'home-t-'));
    fs.writeFileSync(path.join(untrusted, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    fs.writeFileSync(path.join(trusted, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [project]: { hasTrustDialogAccepted: true } } }));
    const list = (home: string) => {
      const r = spawnSync(claude!, ['mcp', 'list'], { cwd: project, env: scratchEnv(home), encoding: 'utf8', timeout: 60_000, shell: IS_WINDOWS && !/\.exe$/i.test(claude!) });
      return `${r.stdout}${r.stderr}`;
    };
    const [maj, min, patch] = (/(\d+)\.(\d+)\.(\d+)/.exec(spawnSync(claude!, ['--version'], { encoding: 'utf8', shell: IS_WINDOWS && !/\.exe$/i.test(claude!) }).stdout) ?? []).slice(1).map(Number);
    // 2.1.286 (Linux) shows an untrusted folder's server as pending; 2.1.76 (Windows) connects it in `mcp list` anyway
    if (maj > 2 || (maj === 2 && (min > 1 || patch >= 286))) expect(list(untrusted)).toMatch(/halugraph: node tools\/cmd\/halugraph-mcp\.mjs - .*Pending approval/);
    expect(list(trusted)).toMatch(/halugraph: node tools\/cmd\/halugraph-mcp\.mjs - .*Connected/);
  });

  /** A CLI run that does not block this process (the fake halugraph lives here and must keep answering). */
  function runCli(cmd: string, args: string[], home: string): Promise<{ status: number | null; out: string }> {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: project, env: scratchEnv(home), stdio: ['ignore', 'pipe', 'pipe'], shell: IS_WINDOWS && !/\.exe$/i.test(cmd), windowsHide: true });
      let out = '';
      child.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
      child.stderr!.on('data', (d: Buffer) => (out += d.toString('utf8')));
      const timer = setTimeout(() => forceKill(child), 60_000);
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, out });
      });
    });
  }

  /** A fake halugraph for the seeded project; what the relay the CLI started told it. */
  async function halugraphFor(): Promise<FakeHalugraph> {
    const f = new FakeHalugraph(project);
    cleanups.push(() => f.stop({ removeInstance: true }));
    return f.start();
  }
  async function heardFrom(f: FakeHalugraph): Promise<{ client: string; version: string; header: string }> {
    // (Claude Code 2.1.76's health check stops after initialize + initialized; 2.1.286 and Codex list the tools too)
    const init = (await f.waitFor(() => f.received().find((x) => x.msg.method === 'initialize'), 10_000, 'the CLI\'s initialize at halugraph')).msg;
    // the CLI closes the relay when it is done, and the relay its connection: nothing stays connected
    await f.waitFor(() => f.open === 0, 10_000, 'the relay to close its connection');
    const info = (init.params as { clientInfo: { name: string; version: string } }).clientInfo;
    return { client: info.name, version: info.version, header: String(f.upgrades[0].headers[MCP_ENV_HEADER]) };
  }

  it.skipIf(!claude)(`claude mcp list with halugraph running: the real Claude Code starts the seeded relay, which reaches halugraph with .claude/settings.json's environment — the 540 s wait${claude ? '' : ' (skipped: set HALUGRAPH_TEST_CLAUDE)'}`, async () => {
    const f = await halugraphFor();
    const home = fs.mkdtempSync(path.join(base, 'home-r-'));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [project]: { hasTrustDialogAccepted: true } } }));
    const r = await runCli(claude!, ['mcp', 'list'], home);
    expect(r.out).toMatch(/halugraph: node tools\/cmd\/halugraph-mcp\.mjs - .*Connected/);
    const { client, version, header } = await heardFrom(f);
    expect(client).toBe('claude-code');
    const [maj, min, patch] = version.split('.').map(Number);
    if (maj > 2 || (maj === 2 && (min > 1 || patch >= 286))) {
      // the versions that move long calls to the background (2.1.286 on Linux) hand the relay the setting
      expect(JSON.parse(header)).toEqual({ autoBackgroundMs: '0' });
      expect(waitCapSeconds(client, parseRelayEnv(header))).toBe(MAX_CAP_S);
    } else {
      // older ones (2.1.76 on Windows) pass no settings env in `mcp list` — and have no auto-background to turn
      // off: the relay still reports a well-formed header (the server then caps at 100 s, which is safe there)
      expect(JSON.parse(header)).toEqual({});
    }
  });

  it.skipIf(!codex)(`codex debug prompt-input with halugraph running: the real Codex starts the seeded relay with its env table and lists halugraph's tools through it — the 540 s wait${codex ? '' : ' (skipped: set HALUGRAPH_TEST_CODEX)'}`, async () => {
    const f = await halugraphFor();
    const home = fs.mkdtempSync(path.join(base, 'codex-r-'));
    fs.writeFileSync(path.join(home, 'config.toml'), `[projects.${IS_WINDOWS ? `'${project}'` : JSON.stringify(project)}]\ntrust_level = "trusted"\n`);
    const r = await runCli(codex!, ['debug', 'prompt-input', 'hi'], home);
    expect(r.status, r.out.slice(-2000)).toBe(0);
    const { client, header } = await heardFrom(f);
    expect(client).toBe('codex-mcp-client');
    expect(JSON.parse(header)).toEqual({ toolTimeoutSec: '600' });
    expect(waitCapSeconds(client, parseRelayEnv(header))).toBe(MAX_CAP_S);
    expect(r.out).toContain('## 13. MCP tools'); // and the agent reads AGENTS.md's MCP section in its prompt
  });

  it.skipIf(!codex)(`codex mcp get halugraph: the trusted project's config loads with these exact values${codex ? '' : ' (skipped: set HALUGRAPH_TEST_CODEX=<path to codex>)'}`, () => {
    const home = fs.mkdtempSync(path.join(base, 'codex-'));
    const key = IS_WINDOWS ? `'${project}'` : JSON.stringify(project);
    fs.writeFileSync(path.join(home, 'config.toml'), `[projects.${key}]\ntrust_level = "trusted"\n`);
    const r = spawnSync(codex!, ['mcp', 'get', 'halugraph', '--json'], { cwd: project, env: scratchEnv(home), encoding: 'utf8', timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    const got = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))) as { enabled: boolean; transport: { command: string; args: string[]; env: Record<string, string> }; startup_timeout_sec: number; tool_timeout_sec: number };
    expect(got.enabled).toBe(true);
    expect(got.transport).toMatchObject({ command: 'node', args: ['tools/cmd/halugraph-mcp.mjs'], env: { HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '600' } });
    expect([got.startup_timeout_sec, got.tool_timeout_sec]).toEqual([20, 600]);
  });
});

// ---------------------------------------------------------------------------
// What the agent reads
// ---------------------------------------------------------------------------

/** The tools of spec §6.5's table: name → argument names (`?` dropped). */
function specTools(): Map<string, string[]> {
  const table = SPEC_65.slice(SPEC_65.indexOf('| tool | does'), SPEC_65.indexOf('**`wait_for_event`**'));
  const tools = new Map<string, string[]>();
  for (const row of table.split('\n').filter((l) => l.startsWith('| `'))) {
    const cell = row.split('|')[1];
    for (const m of cell.matchAll(/`([a-z_]+)(?: \{([^}]*)\})?`/g)) tools.set(m[1], m[2] ? m[2].split(',').map((a) => a.trim().replace(/\?$/, '')) : []);
  }
  return tools;
}

describe('AGENTS.md §13: the MCP loop in a few lines, the details in tools/doc/halugraph-mcp.md', () => {
  const agents = read('AGENTS.md');
  const s13 = agents.slice(agents.indexOf('## 13. MCP tools'));

  it('§1 sends an agent with the tools to §13 before it runs any client command', () => {
    const startup = agents.slice(agents.indexOf('## 1. Startup'), agents.indexOf('## 2. THE LOOP'));
    expect(startup.indexOf('§13')).toBeGreaterThan(-1);
    expect(startup.indexOf('§13')).toBeLessThan(startup.indexOf('tools/cmd/halugraph-client hello'));
    expect(startup).toContain('mcp__halugraph__');
    expect(startup).toContain('`halugraph_…`'); // OpenCode's names (spec §11.10)
  });

  it('§13: hello, the wait_for_event loop, never two waits, the mapping, the fallbacks', () => {
    expect(agents).toContain('## 13. MCP tools');
    for (const needle of ['`hello`', '`wait_for_event`', '{"type": "timeout"}', 'Never two `wait_for_event` calls at the same time', 'tools/doc/halugraph-mcp.md', 'set_status', 'shell pipelines keep the client', '§9']) {
      expect(s13, needle).toContain(needle);
    }
    expect(flat(s13)).toMatch(/Claude Code: `mcp__halugraph__…`; Codex: `mcp__halugraph`; OpenCode: `halugraph_…`\)/);
  });

  it('(manual split) §2: a wait that comes back unfinished ("moved to the background") is still the one wait — end the turn, the task notification is the event', () => {
    // auto-background is off in the template; if a call still moves to the background, end the turn and treat the
    // notification as the event — the artist's message or answer. One general rule in §2 for every agent (spec §2.3)
    const s2 = agents.slice(agents.indexOf('## 2. THE LOOP'), agents.indexOf('## 3. Events'));
    expect(s2).toContain('"moved to the background"');
    expect(s2).toMatch(/end your turn and take its task\s+notification as the\s+event/);
    expect(s2).toMatch(/`message` or\s+`answer`/);
    expect(s2).toMatch(/Never start a second\./);
    expect(s2).toContain('`wait_for_event`');
  });

  it('every tool AGENTS.md names exists (spec §6.5), and the attachment tool is where references are read (manual split: compile.md Step 2)', () => {
    const tools = specTools();
    for (const m of agents.matchAll(/`([a-z]+_[a-z_]+)(?: \{[^`]*\})?`/g)) if (!m[1].startsWith('mcp__')) expect(tools.has(m[1]), m[1]).toBe(true);
    const compile = read('process/compile.md');
    const step2 = compile.slice(compile.indexOf('### Step 2'), compile.indexOf('### Step 3'));
    expect(step2).toMatch(/\*\*Attachments\*\*[\s\S]*\*\*`reference`\*\*[\s\S]*`get_attachment \{/);
  });

  it('stays inside the budget (it is loaded into every session)', () => {
    // the one budget of agentsMdBudget.ts (M7: + the browser rule of §8; + OpenCode's names)
    expect(Buffer.byteLength(agents, 'utf8')).toBeLessThan(AGENTS_MD_BUDGET);
  });
});

describe('tools/doc/halugraph-mcp.md (the full reference)', () => {
  const doc = read('tools/doc/halugraph-mcp.md');
  const section = (start: string) => doc.slice(doc.indexOf(start), doc.indexOf('\n## ', doc.indexOf(start) + 1));

  it('has one row per tool of spec §6.5, with the spec\'s arguments, and no other tool', () => {
    const tools = specTools();
    expect(tools.size).toBe(30); // *(agent compiles)* + compile_request; *(discussion first)* + task_start, task_update, task_show; *(graphs by default)* + edit_graphs
    const rows = section('## Tools')
      .split('\n')
      .filter((l) => /^\| `[a-z_]+` \|/.test(l))
      .map((l) => l.split('|').map((c) => c.trim()));
    const documented = new Map(rows.map((c) => [c[1].replace(/`/g, ''), c[2] === '—' ? [] : c[2].replace(/[`{}]/g, '').split(',').map((a) => a.trim().replace(/\?$/, ''))]));
    expect([...documented.keys()].sort()).toEqual([...tools.keys()].sort());
    for (const [name, args] of tools) expect(documented.get(name), name).toEqual(args);
  });

  it('documents the resources and prompts of spec §6.5', () => {
    const resources = [...new Set([...flat(SPEC_65).matchAll(/`(halugraph:\/\/[^`]+)`/g)].map((m) => m[1]))];
    expect(resources.length).toBeGreaterThanOrEqual(6);
    const res = section('## Resources and prompts');
    for (const r of resources) expect(res, r).toContain(`\`${r}\``);
    expect(res).toContain('`compile {compile_id?}`');
    expect(res).toContain('`review {graph?}`');
  });

  it('gives the wait limits per agent (spec §6.5 table) and what to do with "moved to the background"', () => {
    const limits = section('## How long `wait_for_event` blocks');
    for (const needle of ['540 s', '100 s', '240 s', '50 s', '`tool_timeout_sec − 60`', 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', 'every 15 s']) expect(limits, needle).toContain(needle);
    expect(limits).toMatch(/moved to the background as task/);
    expect(limits).toMatch(/end your turn/);
  });

  it('*(OpenCode)* its wait row has the server\'s numbers (waitCaps.ts), and it says how OpenCode cuts and cancels a call', () => {
    const row = section('## How long `wait_for_event` blocks').split('\n').find((l) => l.startsWith('| OpenCode |'));
    expect(row).toBeDefined();
    const oc = opencodeServer();
    const withLimit = waitCapSeconds('opencode', { toolTimeoutSec: oc.environment.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC });
    const without = waitCapSeconds('opencode', {});
    expect(row).toContain(`\`timeout − 60\` s (at most ${withLimit} s; \`opencode.json\` sets \`timeout: ${oc.timeout}\` ms and reports ${oc.environment.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC}), else ${without} s`);
    expect(withLimit).toBe(Math.min(MAX_CAP_S, oc.timeout / 1000 - 60));
    expect(row).toMatch(/restarted by each progress, and then cancels it/);
    expect(flat(section('## How long `wait_for_event` blocks'))).toContain('(Claude Code and OpenCode do)');
  });

  it('*(OpenCode)* names it where the agent looks: the intro, its tool names, its prompts, its late cancel, its setup check and its troubles', () => {
    expect(flat(doc)).toContain('OpenCode from `opencode.json`, each as `node tools/cmd/halugraph-mcp.mjs`');
    expect(flat(doc)).toContain('OpenCode as `halugraph_<tool>`');
    expect(section('## The loop over MCP')).toMatch(/^hello \{\} +# once, when you start; no name: halugraph knows your client$/m);
    expect(doc).not.toMatch(/hello \{"name"/); // the first example gets copied
    expect(flat(section('## The loop over MCP'))).toMatch(/OpenCode cancels a call when its own timeout ends it[^.]*\), and ~0\.3 s after every call it also sends a late cancel for it, which halugraph ignores/);
    expect(flat(section('## Resources and prompts'))).toContain('`/halugraph:compile` and `/halugraph:review` in OpenCode');
    expect(flat(section('## Resources and prompts'))).toContain('`list_mcp_resources` / `read_mcp_resource`');
    expect(section('## Checking the setup')).toMatch(/^opencode mcp list +# "✓ halugraph connected"/m);
    const rows = section('## Troubleshooting').split('\n');
    expect(rows.find((l) => l.startsWith('| no halugraph tools (OpenCode) |'))).toMatch(/outside the project folder[^|]*no `opencode.json`[^|]*does not know a key/);
    expect(rows.find((l) => l.startsWith('| OpenCode: `MCP error -32001: Request timed out` |'))).toMatch(/nothing is lost/);
    const asks = rows.find((l) => l.startsWith('| every command asks for permission (OpenCode) |'));
    expect(asks).toMatch(/global `bash` \/ `edit` rule/);
    expect(asks).toContain('`agent.build.permission`');
    expect(flat(section('## How it finds halugraph'))).toContain('OpenCode passes its whole environment plus the `environment` table of `opencode.json`');
  });

  it('says that the waiting dialog tools share the wait limit, and what a call cut short returns', () => {
    const limits = flat(section('## How long `wait_for_event` blocks'));
    for (const tool of ['`ask_user`', '`show_dialog`', '`dialog_wait`']) expect(limits, tool).toContain(tool);
    expect(limits).toMatch(/same limit/);
    expect(limits).toContain('{"status": "pending", "dialogId": …}');
    expect(limits).toMatch(/still `open`/);
    expect(limits).toMatch(/`answer` event/);
  });

  it('every example row is a tool call the tool accepts, next to a client command (compile updates: the log row too)', () => {
    const tools = new Map(halugraphTools({} as McpServices, { waitCapSeconds: () => 50, greeted: () => undefined, clientInfo: () => undefined, isOpen: () => true }).map((t) => [t.name, t]));
    const start = doc.indexOf('Examples (the client command → the tool call)');
    expect(start).toBeGreaterThan(0);
    const rows = doc
      .slice(start, doc.indexOf('\n\n', doc.indexOf('|---|---|', start)))
      .split('\n')
      .filter((l) => l.startsWith('| `'));
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const row of rows) {
      const [, cli, mcp] = row.split(/\s*\|\s*/);
      expect(cli, row).toMatch(/^`[a-z][a-z-]*( |`)/);
      const m = /^`([a-z_]+) (\{.*\})`$/.exec(mcp);
      expect(m, row).not.toBeNull();
      const tool = tools.get(m![1]);
      expect(tool, row).toBeDefined();
      expect(checkArguments(tool!.inputSchema, JSON.parse(m![2]) as Record<string, unknown>), row).toBeNull();
    }
    expect(rows.some((r) => r.startsWith('| `log "'))).toBe(true);
  });

  it('says that get_attachment with compile_id reads the compile\'s snapshot', () => {
    const row = section('## Tools').split('\n').find((l) => l.startsWith('| `get_attachment` |'))!;
    expect(row).toMatch(/`compile_id`[^|]*snapshot[^|]*`agents\/compiles\/<id>\/input\/`/);
  });

  it('gives the shape of a refused request exactly as the server builds it (isError + structured {error, hint, status})', () => {
    const refused = errorResult('graph "x" not found', 'List the graphs with list_graphs.', 404);
    expect(refused.isError).toBe(true);
    const keys = Object.keys(refused.structuredContent as Record<string, unknown>);
    expect(keys).toEqual(['error', 'hint', 'status']);
    const errors = flat(section('## Results and errors'));
    expect(errors).toContain('`isError`');
    expect(errors).toContain(`{${keys.map((k) => `"${k}"`).join(', ')}}`);
  });

  it('quotes the relay\'s errors word for word', async () => {
    const relay = fs.readFileSync(path.join(ROOT, 'tools', 'cmd', 'halugraph-mcp.mjs'), 'utf8');
    const notRunning = /export const NOT_RUNNING = '([^']+)'/.exec(relay)![1];
    expect(doc).toContain(`"${notRunning}"`);
    expect(relay).toContain('halugraph refused the MCP connection (HTTP ');
    expect(doc).toContain('"halugraph refused the MCP connection (HTTP');
  });

  it('has a troubleshooting table and the setup checks, and never tells anyone to sleep', () => {
    const t = section('## Troubleshooting');
    expect(t.split('\n').filter((l) => l.startsWith('| ')).length).toBeGreaterThanOrEqual(8);
    expect(doc).toContain('claude mcp list');
    expect(doc).toContain('codex mcp list');
    expect(doc).toContain('opencode mcp list');
    expect(doc).not.toMatch(/\bsleep \d/);
  });

  it('tools/README.md lists it under the tools/doc ↔ tools/cmd convention', () => {
    const readme = read('tools/README.md');
    expect(readme).toContain('| `tools/cmd/halugraph-mcp.mjs` | `tools/doc/halugraph-mcp.md`');
    expect(readme).toContain('[`halugraph-mcp`](doc/halugraph-mcp.md)');
    expect(readme).toMatch(/Do not modify `tools\/cmd\/halugraph-client`, `tools\/cmd\/halugraph-mcp\.mjs`/);
  });
});

describe('process/compile.md on MCP', () => {
  const compile = read('process/compile.md');

  it('maps its single client steps to tools and keeps the pipelines on the client', () => {
    const note = compile.slice(compile.indexOf('**With halugraph\'s MCP tools**'), compile.indexOf('## 1. Folder conventions'));
    expect(note).toContain('AGENTS.md §13');
    expect(note).toContain('compile_start');
    expect(note).toContain('report_error');
    expect(note).toContain('tools/doc/halugraph-mcp.md');
    expect(note).toMatch(/pipe the client into `node` stay as written/);
  });

  it('Step 2 shows reference pictures through get_attachment (with the compile\'s snapshot)', () => {
    const step2 = compile.slice(compile.indexOf('### Step 2'), compile.indexOf('### Step 3'));
    expect(step2).toMatch(/`reference`[\s\S]*Read tool[\s\S]*`get_attachment \{"file": "<file>", "compile_id": "<id>"\}`/);
  });
});
