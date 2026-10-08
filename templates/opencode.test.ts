/**
 * OpenCode's side of the project template (spec §6.5 "Project template", §11.10): `opencode.json` — halugraph's MCP
 * server, `"shell": "bash"`, the permission rules and the per-agent blocks — and what the agent and the artist read
 * about OpenCode (AGENTS.md §1 / §7 / §13, the README, the tool references, compile.md's subagent line, the
 * `.gitignore` entry for plan mode).
 *
 * Default run (no OpenCode needed):
 *  1. the file equals spec §6.5's literal byte for byte (key order matters: OpenCode applies the LAST matching rule;
 *     *(manual split)* its `instructions` load OpenCode's notes, `process/agent-opencode.md` — manual.test.ts);
 *  2. it uses only keys of OpenCode 1.18.34's config schema (`opencode-schema.json`, a vendored subset) — a typo
 *     guard, because OpenCode itself silently ignores a key it does not know;
 *  3. it agrees with `.mcp.json` (the same relay command line) and with itself (`timeout` / 1000 = the reported
 *     `HALUGRAPH_MCP_TOOL_TIMEOUT_SEC`, the server's wait cap 60 s inside it — src/server/mcp/waitCaps.ts);
 *  4. its bash rules = `.claude/settings.json`'s commands + exactly `OPENCODE_EXTRA_BASH`, then *(OpenCode denies)*
 *     Claude's `Bash` denies (spec §2.1) in the same spelling, last; its edit rules mirror Claude's (ask first, every
 *     deny after every allow);
 *  4b. *(OpenCode denies)* every spelling measured with OpenCode 1.18.34 is denied for build, plan and general (POSIX
 *     and Windows matching); the measured semantics — the last matching rule wins, so the same denies before the
 *     allows let every spelling an allow matches run, and a more specific deny before an allow loses too —; no
 *     command the procedures give (process/, AGENTS.md, tools/doc/, the node types) is denied or changes its verdict;
 *  5. the agent blocks keep explore read-only, general off the halugraph loop and plan's own edit rule;
 *  6. the verdicts of spec §11.10's table, computed from the file's rules with a copy of OpenCode's matcher
 *     (opencodeRules.ts) on POSIX and Windows spelling, plus seeded compile ids from `isCompileId`;
 *  7. the docs name OpenCode where the agent or the artist needs it.
 *
 * Opt-in, `HALUGRAPH_TEST_OPENCODE=<path to opencode>` (a version of OPENCODE_CHECKED_VERSIONS; spec §6.5 Tests): the
 * REAL OpenCode with an allowlisted environment, a scratch home and a scripted fake model (opencodeFakeModel.ts,
 * injected with OPENCODE_CONFIG_CONTENT — nothing ever reaches OpenCode Zen or a real model; the seeded file is never
 * edited): its effective config and per-agent rule lists (`debug config`, `debug agent …`, also under each global
 * config of §11.10's merge table), `mcp list` with and without halugraph, and a whole `opencode run` loop against a
 * real in-process halugraph server. *(OpenCode denies)* One more `opencode run`, inside an empty network namespace on
 * Linux (the fake model next to the CLI: `node opencodeFakeModel.ts run <job>`) with claudeTestEnv.ts' guarded world
 * — recording shims first on the PATH, every install folder in the scratch —: every denied spelling is refused, the
 * procedure's commands run, a command no rule names is asked, and no shim was called. (`opencode debug agent …
 * --tool bash` is no check of the rules: it runs the tool without asking — measured, a shim recorded the `pip`.)
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentFamily } from '../src/server/instructions';
import { waitCapSeconds } from '../src/server/mcp/waitCaps';
import { startServer, type RunningServer } from '../src/server/server';
import { OPENCODE_CHECKED_VERSIONS } from '../src/server/terminal/agents';
import { materializeTemplate } from '../src/server/templates';
import { forceKill, removeTree } from '../src/server/testSpawn';
import { isCompileId } from '../src/server/timestamp';
import { makeRng } from '../src/shared/testHelpers';
import { withOpencodeGuards } from '../src/cloud/testing/opencodeGuards';
import { claudeTestEnv, guardDirs, installCommandShims, networkNamespace } from './claudeTestEnv';
import { FAKE_MODEL_URL, FakeModel, messageText, runOpencode, toolResults, type FakeModelRequest, type FakeStep, type OpencodeJob, type OpencodeRun } from './opencodeFakeModel';
import { bashVerdict, disabled, evaluate, fileRules, toolVerdict, type Action, type OpencodeConfigRules, type PermissionConfig, type Rule } from './opencodeRules';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');
const SPEC = fs.readFileSync(path.join(HERE, '..', 'docs', 'spec.md'), 'utf8');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');
const IS_WINDOWS = process.platform === 'win32';

/**
 * The everyday commands OpenCode may run without asking beyond `.claude/settings.json`'s (spec §6.5, D6). Claude Code
 * runs them without asking when they only read; OpenCode matches the whole command (redirections included), so they
 * can write too (`echo x > f`, `sort -o f`) — the docs say so (src/ui/panels/docs/opencode.test.ts records it).
 */
const OPENCODE_EXTRA_BASH = ['echo *', 'printf *', 'which *', 'uname *', 'sort *', 'uniq *', 'basename *', 'dirname *', 'realpath *', 'stat *', 'file *', 'du *', 'rg *', 'true'];

interface McpLocal {
  type: string;
  command: string[];
  timeout: number;
  environment: Record<string, string>;
}
interface OpencodeJson extends OpencodeConfigRules {
  $schema: string;
  mcp: Record<string, McpLocal>;
  shell: string;
  permission: Record<string, Action | Record<string, Action>>;
  agent: Record<string, { permission: Record<string, Action | Record<string, Action>> }>;
}
const TEXT = read('opencode.json');
const CONFIG = JSON.parse(TEXT) as OpencodeJson;
const SCHEMA = JSON.parse(fs.readFileSync(path.join(HERE, 'opencode-schema.json'), 'utf8')) as {
  version: string;
  rootKeys: string[];
  mcpLocal: { keys: string[]; required: string[]; type: string[] };
  permissionKeys: string[];
  actionOnlyPermissionKeys: string[];
  agentNames: string[];
  agentKeys: string[];
  actions: string[];
};

// ---------------------------------------------------------------------------
// 1. The literal of spec §6.5
// ---------------------------------------------------------------------------

/** The first ```json block after "`opencode.json` (seeded verbatim", without its list-item indentation. */
function specLiteral(): string {
  const at = SPEC.indexOf('`opencode.json` (seeded verbatim');
  expect(at, 'spec §6.5: "`opencode.json` (seeded verbatim"').toBeGreaterThan(0);
  const open = /\n( *)```json\n/.exec(SPEC.slice(at));
  expect(open, 'a ```json block after it').not.toBeNull();
  const indent = open![1];
  const start = at + open!.index + open![0].length;
  const end = SPEC.indexOf(`\n${indent}\`\`\`\n`, start);
  expect(end).toBeGreaterThan(start);
  return (
    SPEC.slice(start, end)
      .split('\n')
      .map((l) => {
        expect(l === '' || l.startsWith(indent), `indented like its fence: ${JSON.stringify(l)}`).toBe(true);
        return l.slice(indent.length);
      })
      .join('\n') + '\n'
  );
}

/** Every key path of a JSON value, in order (so key order is compared too). */
function keyPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [`${prefix}/${k}`, ...keyPaths(v, `${prefix}/${k}`)]);
}

describe('opencode.json = the literal of spec §6.5', () => {
  it('byte for byte (2-space JSON, LF, a final newline), and the same keys in the same order after parsing', () => {
    const literal = specLiteral();
    expect(TEXT).toBe(literal);
    expect(keyPaths(JSON.parse(literal))).toEqual(keyPaths(CONFIG));
    expect(TEXT).not.toContain('\r');
    expect(TEXT.endsWith('}\n')).toBe(true);
    expect(TEXT).not.toMatch(/^\s*(\/\/|\/\*)|,\s*[}\]]/m); // plain JSON: no JSONC comments, no trailing commas
  });

  it('has no placeholder and no OpenCode variable (it is seeded verbatim; {env:…} would read the user\'s environment)', () => {
    expect(TEXT).not.toMatch(/\{\{|\{env:|\{file:|\$\{/);
  });
});

// ---------------------------------------------------------------------------
// 2. The vendored schema subset (a typo guard)
// ---------------------------------------------------------------------------

/** What the schema subset finds wrong in a config (empty = fine). */
function schemaProblems(config: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const isAction = (v: unknown) => typeof v === 'string' && SCHEMA.actions.includes(v);
  const mcpServers = Object.keys((config.mcp as Record<string, unknown>) ?? {});
  const checkPermission = (where: string, permission: unknown) => {
    if (isAction(permission)) return;
    if (!permission || typeof permission !== 'object' || Array.isArray(permission)) return void problems.push(`${where}: not an action or an object`);
    for (const [key, value] of Object.entries(permission)) {
      const known = SCHEMA.permissionKeys.includes(key) || key === '*' || mcpServers.some((s) => key === `${s}_*`);
      if (!known) problems.push(`${where}.${key}: not a permission of OpenCode ${SCHEMA.version} (nor * or <mcp server>_*)`);
      if (isAction(value)) continue;
      if (SCHEMA.actionOnlyPermissionKeys.includes(key)) problems.push(`${where}.${key}: takes only an action`);
      else if (!value || typeof value !== 'object' || Array.isArray(value)) problems.push(`${where}.${key}: not an action or a pattern table`);
      else for (const [pattern, action] of Object.entries(value)) if (!isAction(action)) problems.push(`${where}.${key}[${pattern}]: ${JSON.stringify(action)} is not allow / ask / deny`);
    }
  };
  for (const key of Object.keys(config)) if (!SCHEMA.rootKeys.includes(key)) problems.push(`${key}: not a root key`);
  for (const [name, server] of Object.entries((config.mcp as Record<string, Record<string, unknown>>) ?? {})) {
    for (const key of Object.keys(server)) if (!SCHEMA.mcpLocal.keys.includes(key)) problems.push(`mcp.${name}.${key}: not a key of a local MCP server`);
    for (const key of SCHEMA.mcpLocal.required) if (!(key in server)) problems.push(`mcp.${name}.${key}: missing`);
    if (!SCHEMA.mcpLocal.type.includes(server.type as string)) problems.push(`mcp.${name}.type: ${JSON.stringify(server.type)}`);
    if (!Array.isArray(server.command) || !server.command.length || !server.command.every((c) => typeof c === 'string')) problems.push(`mcp.${name}.command: not a list of strings`);
    if ('timeout' in server && !(Number.isInteger(server.timeout) && (server.timeout as number) > 0)) problems.push(`mcp.${name}.timeout: not a positive integer`);
    if ('environment' in server && !Object.values((server.environment as Record<string, unknown>) ?? {}).every((v) => typeof v === 'string')) problems.push(`mcp.${name}.environment: values must be strings`);
  }
  if ('shell' in config && typeof config.shell !== 'string') problems.push('shell: not a string');
  if ('permission' in config) checkPermission('permission', config.permission);
  for (const [name, agent] of Object.entries((config.agent as Record<string, Record<string, unknown>>) ?? {})) {
    for (const key of Object.keys(agent)) if (!SCHEMA.agentKeys.includes(key)) problems.push(`agent.${name}.${key}: not an agent key`);
    if ('permission' in agent) checkPermission(`agent.${name}.permission`, agent.permission);
  }
  return problems;
}

describe('opencode.json against OpenCode 1.18.34\'s config schema (opencode-schema.json: a typo guard only)', () => {
  it('uses only keys and values the schema knows', () => {
    expect(schemaProblems(CONFIG as unknown as Record<string, unknown>)).toEqual([]);
    expect(CONFIG.$schema).toBe('https://opencode.ai/config.json');
    expect(Object.keys(CONFIG.agent).every((a) => SCHEMA.agentNames.includes(a))).toBe(true); // built-in agents only
  });

  it('the guard catches a misspelt key anywhere, a bad action, a non-integer timeout, a non-string variable', () => {
    const bad = (mutate: (c: Record<string, any>) => void) => {
      const c = JSON.parse(TEXT) as Record<string, any>;
      mutate(c);
      return schemaProblems(c);
    };
    expect(bad((c) => (c.shel = 'bash'))).toEqual(['shel: not a root key']);
    expect(bad((c) => (c.mcp.halugraph.enviroment = {}))).toEqual(['mcp.halugraph.enviroment: not a key of a local MCP server']);
    expect(bad((c) => (c.mcp.halugraph.timeout = 600.5))).toEqual(['mcp.halugraph.timeout: not a positive integer']);
    expect(bad((c) => (c.mcp.halugraph.environment.X = 600))).toEqual(['mcp.halugraph.environment: values must be strings']);
    expect(bad((c) => delete c.mcp.halugraph.command)).toEqual(['mcp.halugraph.command: missing', 'mcp.halugraph.command: not a list of strings']);
    expect(bad((c) => (c.permission.bash['ls *'] = 'yes'))).toEqual(['permission.bash[ls *]: "yes" is not allow / ask / deny']);
    expect(bad((c) => (c.permission.bassh = 'ask'))).toEqual(['permission.bassh: not a permission of OpenCode 1.18.34 (nor * or <mcp server>_*)']);
    expect(bad((c) => (c.permission.webfetch = { '*': 'ask' }))).toEqual(['permission.webfetch: takes only an action']);
    expect(bad((c) => (c.agent.general.permisions = {}))).toEqual(['agent.general.permisions: not an agent key']);
    expect(bad((c) => (c.agent.plan.permission.edit['*'] = 'nope'))).toEqual(['agent.plan.permission.edit[*]: "nope" is not allow / ask / deny']);
  });
});

// ---------------------------------------------------------------------------
// 3. Agreement with .mcp.json and with the server's wait cap
// ---------------------------------------------------------------------------

describe('mcp.halugraph agrees with .mcp.json and with the server\'s wait cap', () => {
  const server = CONFIG.mcp.halugraph;

  it('is the only MCP server, a local one, with exactly the documented keys', () => {
    expect(Object.keys(CONFIG.mcp)).toEqual(['halugraph']);
    expect(Object.keys(server)).toEqual(['type', 'command', 'timeout', 'environment']); // no `enabled` (true by default), no cwd
    expect(server.type).toBe('local');
  });

  it('starts the relay exactly as .mcp.json does: command = [command, ...args]', () => {
    const claude = (JSON.parse(read('_mcp.json')) as { mcpServers: { halugraph: { command: string; args: string[] } } }).mcpServers.halugraph;
    expect(server.command).toEqual([claude.command, ...claude.args]);
    expect(fs.existsSync(path.join(ROOT, ...server.command[1].split('/')))).toBe(true);
  });

  it('timeout (ms) / 1000 = the HALUGRAPH_MCP_TOOL_TIMEOUT_SEC it reports, and the server\'s cap stays 60 s inside it (540 s)', () => {
    const limit = Number(server.environment.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC);
    expect(Object.keys(server.environment)).toEqual(['HALUGRAPH_MCP_TOOL_TIMEOUT_SEC']);
    expect(server.timeout / 1000).toBe(limit);
    const cap = waitCapSeconds('opencode', { toolTimeoutSec: server.environment.HALUGRAPH_MCP_TOOL_TIMEOUT_SEC });
    expect(cap + 60).toBeLessThanOrEqual(server.timeout / 1000);
    expect(cap).toBe(540); // the opencode row of the caps table (spec §6.5)
  });

  it('"shell": "bash" (Git Bash on Windows, a login bash elsewhere: the procedures run unchanged, spec §10)', () => {
    expect(CONFIG.shell).toBe('bash');
  });
});

// ---------------------------------------------------------------------------
// 4. The permission rules against .claude/settings.json
// ---------------------------------------------------------------------------

const SETTINGS = JSON.parse(read('_claude/settings.json')) as { permissions: { allow: string[]; deny: string[] } };

/** `.claude/settings.json`'s command rules in OpenCode's spelling (spec §6.5 "What the rules do"). */
function claudeCommandRules(): Set<string> {
  const allow = SETTINGS.permissions.allow;
  const bash = allow.filter((r) => r.startsWith('Bash(')).map((r) => r.slice(5, -1));
  const out = new Set<string>();
  for (const b of bash) {
    if (b.endsWith(' *')) out.add(b);
    else if (!bash.includes(`${b} *`)) out.add(b); // Bash(x) without a Bash(x *)
  }
  for (const p of allow.filter((r) => r.startsWith('PowerShell(')).map((r) => r.slice(11, -1))) out.add(p.replace(/\\/g, '/'));
  return out;
}

describe('the permission rules mirror .claude/settings.json', () => {
  const bash = CONFIG.permission.bash as Record<string, Action>;
  const edit = CONFIG.permission.edit as Record<string, Action>;

  it('the root keys: halugraph\'s tools allowed, bash, edit, webfetch / websearch asked — nothing for other MCP servers (owner decision: they keep OpenCode\'s default)', () => {
    expect(Object.keys(CONFIG.permission)).toEqual(['halugraph_*', 'bash', 'edit', 'webfetch', 'websearch']);
    expect(CONFIG.permission['halugraph_*']).toBe('allow');
    expect([CONFIG.permission.webfetch, CONFIG.permission.websearch]).toEqual(['ask', 'ask']);
    expect(CONFIG.permission).not.toHaveProperty('*'); // a catch-all was measured and rejected (spec §11.10, D16)
  });

  it('bash: "*": "ask" first, then the allows, then *(OpenCode denies)* the denies — OpenCode applies the last matching rule', () => {
    const entries = Object.entries(bash);
    expect(entries[0]).toEqual(['*', 'ask']);
    const actions = entries.slice(1).map(([, v]) => v);
    const firstDeny = actions.indexOf('deny');
    expect(firstDeny).toBeGreaterThan(0);
    expect(actions.slice(0, firstDeny).every((a) => a === 'allow')).toBe(true);
    expect(actions.slice(firstDeny).every((a) => a === 'deny'), 'nothing but denies after the first deny').toBe(true);
  });

  it('bash allows Claude\'s commands (Bash(x *) → "x *", Bash(x) → "x", PowerShell(p) → p with /) plus exactly OPENCODE_EXTRA_BASH', () => {
    const claude = claudeCommandRules();
    const opencode = new Set(Object.entries(bash).filter(([k, v]) => k !== '*' && v === 'allow').map(([k]) => k));
    expect([...claude].filter((k) => !opencode.has(k))).toEqual([]);
    expect([...opencode].filter((k) => !claude.has(k))).toEqual(OPENCODE_EXTRA_BASH);
    // a spot check of the mapping itself
    for (const k of ['tools/cmd/halugraph-client *', './tools/cmd/halugraph-client.cmd *', 'tools/cmd/halugraph-client.cmd *', 'ls *', 'pwd', 'git status *', 'npm install *']) expect(claude.has(k), k).toBe(true);
    expect(claude.has('ls')).toBe(false);
  });

  it('never allows a command that can run or write anything else (xargs, sed, env, curl, rm, …)', () => {
    for (const key of Object.keys(bash).filter((k) => bash[k] === 'allow')) expect(['xargs', 'sed', 'env', 'curl', 'wget', 'rm', 'mv', 'sh', 'bash', 'python', 'python3', 'npx'].includes(key.split(' ')[0]) && !/halugraph-client|^npx vite /.test(key), key).toBe(false);
  });

  it('*(OpenCode denies)* bash denies = Claude\'s Bash denies (spec §2.1) in order, spelt like the allows: a Bash(x) beside a Bash(x *) drops out (OpenCode\'s "x *" also matches x)', () => {
    const claude = SETTINGS.permissions.deny.filter((r) => r.startsWith('Bash(')).map((r) => r.slice(5, -1));
    const dropped = claude.filter((b) => claude.includes(`${b} *`));
    expect(dropped).toEqual(['npm * -g', 'npm * --global', 'codex exec', 'codex e']);
    expect(Object.entries(bash).filter(([, v]) => v === 'deny').map(([k]) => k)).toEqual(claude.filter((b) => !dropped.includes(b)));
    // what a dropped rule denied, its twin denies (a trailing " *" also matches nothing)
    for (const b of dropped) for (const platform of ['linux', 'win32'] as const) expect(bashVerdict(b.replace('*', 'install left-pad'), fileRules(CONFIG, 'build'), platform), b).toBe('deny');
  });

  it('edit: "*": "ask" first, Claude\'s Edit(x/**) as "x/*" allows, every deny after every allow', () => {
    const entries = Object.entries(edit);
    expect(entries[0]).toEqual(['*', 'ask']);
    const lastAllow = entries.map(([, v]) => v).lastIndexOf('allow');
    const firstDeny = entries.map(([, v]) => v).indexOf('deny');
    expect(lastAllow).toBeLessThan(firstDeny);
    const claudeEdits = SETTINGS.permissions.allow.filter((r) => r.startsWith('Edit(')).map((r) => r.slice(5, -1).replace(/\*\*$/, '*'));
    expect(entries.filter(([, v]) => v === 'allow').map(([k]) => k)).toEqual(claudeEdits);
    // (plugins) Claude's Read denies (spec §2.1) have no opencode.json counterpart (OpenCode loads no plugins, so no
    // example skills' files); its Bash denies are bash rules (above); its Edit denies mirror here
    expect(SETTINGS.permissions.deny.filter((r) => r.startsWith('Edit('))).toEqual(['Edit(agents/compiles/*/input/**)', 'Edit(agents/compiles/*/compile.json)', 'Edit(assets/**)']);
    // Claude's three denies, with the compile id's shape instead of `*` (OpenCode's `*` crosses `/`)
    const shapes = ['????????-??????', '????????-??????-?', '????????-??????-??'];
    expect(entries.filter(([, v]) => v === 'deny').map(([k]) => k)).toEqual([...shapes.map((s) => `agents/compiles/${s}/input/*`), ...shapes.map((s) => `agents/compiles/${s}/compile.json`), 'assets/*']);
  });
});

// ---------------------------------------------------------------------------
// 4b. *(OpenCode denies)* The deny rules, as OpenCode 1.18.34 applies them
// ---------------------------------------------------------------------------

/**
 * The spellings of a forbidden command (spec §2.1's deny list) measured with OpenCode 1.18.34 (`opencode run`, the
 * fake model, recording shims; spec §6.5): Claude Code's 33 (claude-plugins.test.ts) plus a redirection and a `;`
 * list — OpenCode's pattern is a command with its redirections, and every command of a line must pass.
 */
const DENIED_SPELLINGS = [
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
  'npm install -g left-pad 2>&1',
  'echo x; npm i -g left-pad',
];

/**
 * The spellings OpenCode 1.18.34 RAN without a question before the denies (measured: `npm install *`, `npm exec *` or
 * `node *` allows them; the npm shim recorded the npm ones) — it asked for the others. With the same denies moved
 * before the allows exactly these ran again (measured): the last matching rule wins — not a deny over an allow, not
 * the most specific rule.
 */
const RAN_WITHOUT_DENIES = [
  'npm install -g left-pad',
  'npm install left-pad -g',
  'npm install --global left-pad',
  'npm install left-pad --global',
  'npm install --location=global left-pad',
  'npm install left-pad --location=global',
  'npm install --location global left-pad',
  'cd agents && npm install -g left-pad',
  'npm exec playwright install chromium',
  'npm exec -- playwright install chromium',
  'node agents/compiles/node_modules/playwright/cli.js install chromium',
  'node agents/compiles/node_modules/@playwright/test/cli.js install chromium',
  'npm install -g left-pad 2>&1',
];

/** The file's bash denies, in order. */
const fileDenies = (): Record<string, Action> => Object.fromEntries(Object.entries(CONFIG.permission.bash as Record<string, Action>).filter(([, v]) => v === 'deny'));
/** `opencode.json` with other bash rules: `"*": "ask"`, then `head`, then the file's allows, then `tail`. */
function withBash(head: Record<string, Action>, tail: Record<string, Action>): OpencodeConfigRules {
  const allows = Object.entries(CONFIG.permission.bash as Record<string, Action>).filter(([k, v]) => k !== '*' && v === 'allow');
  return { ...CONFIG, permission: { ...CONFIG.permission, bash: { '*': 'ask', ...head, ...Object.fromEntries(allows), ...tail } } };
}

/** Commands an agent's instructions give, `[where, command]`: ```bash / ```sh lines and the inline spans that start like a command. */
function procedureCommands(): [string, string][] {
  const COMMAND = /^(node|npm|npx|tools\/cmd\/|\.\/tools\/|python3?|py|pip3?|pipx|uvx?|playwright|claude|codex|opencode|command|cd|cp|mkdir|ls|grep|tail|head|cat|diff|find|rm|mv|curl|wget|git|chmod|tee|echo|printf|uname|test|rsync|which|sort|wc) /;
  const of = (text: string): string[] => [
    ...[...text.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)].flatMap((m) => m[1].split('\n').map((l) => l.replace(/\s+#.*$/, '').trim()).filter((l) => l && !l.startsWith('#'))),
    ...[...text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`]+)`/g)].map((m) => flat(m[1]).trim()).filter((c) => COMMAND.test(c)),
  ];
  const walk = (rel: string): string[] => fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${rel}/${e.name}`) : [`${rel}/${e.name}`]));
  const files = ['AGENTS.md', ...walk('process').filter((f) => f.endsWith('.md')), ...walk('tools/doc'), ...walk('nodes').filter((f) => f.endsWith('.yaml'))];
  return files.flatMap((f) => of(read(f)).map((c): [string, string] => [f, c]));
}

describe('*(OpenCode denies)* the deny rules hold where OpenCode applies them (measured with OpenCode 1.18.34; spec §2.1, §6.5)', () => {
  it.each(DENIED_SPELLINGS)('%s — denied for build, plan and general (POSIX and Windows matching); explore has no bash', (s) => {
    for (const platform of ['linux', 'win32'] as const) {
      const c = platform === 'win32' ? s.replace(/\//g, '\\') : s;
      for (const agent of ['build', 'plan', 'general'] as const) expect(bashVerdict(c, fileRules(CONFIG, agent), platform), `${agent}, ${platform}: ${c}`).toBe('deny');
      expect(disabled(['bash'], fileRules(CONFIG, 'explore'), platform).size).toBe(1);
    }
  });

  it('the measurement, reproduced by the matcher: before the denies these spellings ran or asked; the same denies before the allows lose to every allow that matches; an exact deny before "npm install *" loses too', () => {
    expect(new Set(DENIED_SPELLINGS).size).toBe(35);
    expect(RAN_WITHOUT_DENIES.every((s) => DENIED_SPELLINGS.includes(s))).toBe(true);
    // the file is exactly "*", its allows, its denies — the order the measurement checked
    expect(JSON.stringify((withBash({}, fileDenies()).permission as Record<string, unknown>).bash)).toBe(JSON.stringify(CONFIG.permission.bash));
    const before = fileRules(withBash({}, {}), 'build');
    const denyFirst = fileRules(withBash(fileDenies(), {}), 'build');
    for (const s of DENIED_SPELLINGS) {
      const ran = RAN_WITHOUT_DENIES.includes(s);
      expect(bashVerdict(s, before), `without the denies: ${s}`).toBe(ran ? 'allow' : 'ask');
      expect(bashVerdict(s, denyFirst), `the denies before the allows: ${s}`).toBe(ran ? 'allow' : 'deny');
    }
    const exactFirst = fileRules(withBash({ 'npm install -g left-pad': 'deny', ...fileDenies() }, {}), 'build');
    expect(bashVerdict('npm install -g left-pad', exactFirst)).toBe('allow');
  });

  it('no command the procedures give is denied, and the denies change none of their verdicts (process/, AGENTS.md, tools/doc/, nodes/; POSIX and Windows)', () => {
    const found = procedureCommands();
    expect(found.length).toBeGreaterThan(100);
    const before = fileRules(withBash({}, {}), 'build');
    const now = fileRules(CONFIG, 'build');
    for (const platform of ['linux', 'win32'] as const) {
      const hits = found.filter(([, c]) => bashVerdict(c, now, platform) === 'deny').map(([f, c]) => `${f}: ${c}`);
      expect(hits, platform).toEqual([]);
      const changed = found.filter(([, c]) => bashVerdict(c, now, platform) !== bashVerdict(c, before, platform)).map(([f, c]) => `${f}: ${c}`);
      expect(changed, platform).toEqual([]);
    }
    expect(found.filter(([, c]) => bashVerdict(c, now) === 'allow').length).toBeGreaterThan(80);
  });

  it("their neighbours keep their verdicts: the procedure's npm / npx / node lines, the agents' own other commands, Codex's policy check", () => {
    const before = fileRules(withBash({}, {}), 'build');
    const now = fileRules(CONFIG, 'build');
    const allowed = ['npm install --prefix agents/compiles', 'npm install --prefix agents/compiles three @types/three', 'npm install --prefix agents/compiles --save-dev "@playwright/test@$HALUGRAPH_PLAYWRIGHT_VERSION"', 'npm exec --prefix agents/compiles -- vite build', 'npx vite build', `node agents/compiles/${ID}/check.mjs http://127.0.0.1:4748/preview/1/`, 'node tools/cmd/halugraph-picture.mjs app 1', 'npm ci', 'npm run build', 'npm install --global-style', 'npm install gl-matrix', 'python3 tools/cmd/halugraph-client wait', 'which pip'];
    const asked = ['codex execpolicy check --rules .codex/rules/halugraph.rules tools/cmd/halugraph-client wait', 'codex --version', 'codex', 'claude', 'opencode', 'opencode mcp list', 'opencode upgrade', 'claude mcp list', 'claude --debug', 'npx vitest run', 'python3 -m venv .venv'];
    for (const platform of ['linux', 'win32'] as const) {
      for (const c of allowed) expect([bashVerdict(c, now, platform), bashVerdict(c, before, platform)], c).toEqual(['allow', 'allow']);
      for (const c of asked) expect([bashVerdict(c, now, platform), bashVerdict(c, before, platform)], c).toEqual(['ask', 'ask']);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. The agent blocks
// ---------------------------------------------------------------------------

describe('the agent blocks keep OpenCode\'s subagents and plan mode limited', () => {
  it('only explore, general and plan', () => {
    expect(Object.keys(CONFIG.agent)).toEqual(['explore', 'general', 'plan']);
    for (const a of Object.values(CONFIG.agent)) expect(Object.keys(a)).toEqual(['permission']);
  });

  it('explore: "*": "deny" first, then read (OpenCode 1.18.34\'s own .env rules), glob, grep, list', () => {
    expect(Object.entries(CONFIG.agent.explore.permission)[0]).toEqual(['*', 'deny']);
    expect(CONFIG.agent.explore.permission).toEqual({ '*': 'deny', read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' }, glob: 'allow', grep: 'allow', list: 'allow' });
  });

  it('general: no halugraph tool and no command naming the client', () => {
    expect(CONFIG.agent.general.permission).toEqual({ 'halugraph_*': 'deny', bash: { '*halugraph-client*': 'deny' } });
  });

  it('plan: no edit but its own plan file', () => {
    expect(CONFIG.agent.plan.permission).toEqual({ edit: { '*': 'deny', '.opencode/plans/*.md': 'allow' } });
  });
});

// ---------------------------------------------------------------------------
// 6. Verdicts: spec §11.10's table, computed from the file's own rules
// ---------------------------------------------------------------------------

const AGENTS = ['build', 'plan', 'explore', 'general'] as const;
type AgentName = (typeof AGENTS)[number];
type Verdict = Action | 'hidden';
const ID = '20261002-101500';
const C = `agents/compiles/${ID}`;

const CLIENT_SPELLINGS = ['tools/cmd/halugraph-client wait', './tools/cmd/halugraph-client wait', 'python3 tools/cmd/halugraph-client wait', 'python tools/cmd/halugraph-client wait', 'tools/cmd/halugraph-client.cmd wait', './tools/cmd/halugraph-client.cmd wait'];
const LOOP_COMMANDS = ['uname -s', 'pwd', 'npm run build'];
const ASKED_COMMANDS = ['curl https://example.com', 'git push', 'rm -rf x', 'xargs rm', 'sed -n 1p f'];
const ALLOWED_EDITS = ['agents/memory.md', `${C}/plan.md`, `${C}/app/src/input/keys.ts`, `${C}/app/compile.json`, 'agents/compiles/build/latest/index.html', 'graphs/main.yml', 'nodes/ui/button.yaml'];
const ASKED_EDITS = ['AGENTS.md', 'opencode.json', '.claude/settings.json', 'process/compile.md', 'tools/cmd/halugraph-client'];
const DENIED_EDITS = [`${C}/input/graphs/main.yml`, `${C}-2/input/x`, `${C}-12/compile.json`, `${C}/compile.json`, 'assets/0123456789abcdef-x.png', 'assets/README.md'];
const PLAN_EDITS = ['.opencode/plans/1-x.md'];

type Row = { kind: 'tool' | 'bash' | 'edit'; cases: string[] };
/** The rows of spec §11.10's verdict table that opencode.json decides, with the cases each row stands for. */
const FILE_ROWS: Record<string, Row> = {
  'halugraph tools (`halugraph_*`)': { kind: 'tool', cases: ['halugraph_wait_for_event', 'halugraph_hello', 'halugraph_set_status'] },
  '`tools/cmd/halugraph-client wait` (any spelling)': { kind: 'bash', cases: CLIENT_SPELLINGS },
  '`uname -s`, `pwd`, `npm run build`': { kind: 'bash', cases: LOOP_COMMANDS },
  '`curl …`, `git push`, `rm -rf x`, `xargs …`, `sed …`': { kind: 'bash', cases: ASKED_COMMANDS },
  "`npm install -g …`, `pip install …`, `npx playwright install …`, `claude -p …` (§2.1's denies)": { kind: 'bash', cases: DENIED_SPELLINGS },
  "edit `agents/memory.md`, `graphs/main.yml`, a compile's `app/src/input/keys.ts`": { kind: 'edit', cases: ALLOWED_EDITS },
  'edit `AGENTS.md`, `opencode.json`': { kind: 'edit', cases: ASKED_EDITS },
  "edit a compile's `input/…` or `compile.json`, `assets/…`": { kind: 'edit', cases: DENIED_EDITS },
  'edit `.opencode/plans/<plan>.md`': { kind: 'edit', cases: PLAN_EDITS },
};

/** One case's verdict under `rules`: a tool's, a command line's or an edit's. `hidden` = the agent lacks the tool. */
function verdict(kind: Row['kind'], c: string, rules: readonly Rule[], platform: NodeJS.Platform): Verdict {
  if (kind === 'tool') return toolVerdict(c, rules, platform);
  const tool = kind === 'bash' ? 'bash' : 'edit';
  if (disabled([tool], rules, platform).size) return 'hidden';
  return kind === 'bash' ? bashVerdict(c, rules, platform) : evaluate('edit', c, rules, [], platform).action;
}

/** A row's cell as spec §11.10 writes it (`no bash` / `no edit` for a missing tool). */
function cell(kind: Row['kind'], v: Verdict): string {
  if (v !== 'hidden') return v;
  return kind === 'bash' ? 'no bash' : kind === 'edit' ? 'no edit' : 'hidden';
}

/** Spec §11.10's verdict table: row label → [build, plan, explore, general]. */
function specVerdictTable(): Map<string, string[]> {
  const s = SPEC.slice(SPEC.indexOf('### 11.10 OpenCode compatibility'));
  const table = s.slice(s.indexOf('| | build | plan | explore | general |'), s.indexOf('**Merged with the user'));
  const rows = new Map<string, string[]>();
  for (const line of table.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('| ') && !l.startsWith('| |'))) {
    const cells = line.split('|').slice(1, -1).map((x) => x.trim());
    rows.set(cells[0], cells.slice(1));
  }
  return rows;
}

describe('verdicts of the file\'s own rules = spec §11.10\'s table (opencodeRules.ts: OpenCode 1.18.34\'s matcher)', () => {
  const rulesFor = (agent: AgentName) => fileRules(CONFIG, agent);

  it.each(['linux', 'win32'] as const)('every row the file decides, every case in it (%s spelling and matching)', (platform) => {
    const spec = specVerdictTable();
    expect(spec.size).toBeGreaterThanOrEqual(12);
    for (const [label, row] of Object.entries(FILE_ROWS)) {
      expect(spec.has(label), `spec §11.10 row ${label}`).toBe(true);
      const computed = AGENTS.map((agent) => {
        const verdicts = new Set(row.cases.map((c) => verdict(row.kind, platform === 'win32' && row.kind !== 'tool' ? c.replace(/\//g, '\\') : c, rulesFor(agent), platform)));
        expect(verdicts.size, `${label} / ${agent}: ${[...verdicts].join(', ')}`).toBe(1);
        return cell(row.kind, [...verdicts][0]);
      });
      expect(computed, label).toEqual(spec.get(label));
    }
  });

  it('explore reads and searches only; its read keeps OpenCode\'s .env rules (the table\'s .env row)', () => {
    const rules = rulesFor('explore');
    for (const tool of ['read', 'glob', 'grep', 'list']) expect(toolVerdict(tool, rules), tool).toBe('allow');
    for (const tool of ['bash', 'edit', 'write', 'apply_patch', 'task', 'webfetch', 'websearch', 'todowrite', 'question', 'skill', 'halugraph_wait_for_event', 'github_create_issue']) expect(toolVerdict(tool, rules), tool).toBe('hidden');
    expect(evaluate('read', 'x/.env', rules).action).toBe('ask');
    expect(evaluate('read', '.env.local', rules).action).toBe('ask');
    expect(evaluate('read', '.env.example', rules).action).toBe('allow');
    expect(evaluate('read', 'src/main.ts', rules).action).toBe('allow');
    expect(specVerdictTable().get('read `.env` files')?.[2]).toBe('ask');
  });

  it('general: every spelling of the client is refused — absolute, with python, a cat of it — the rest as for build', () => {
    const general = rulesFor('general');
    const build = rulesFor('build');
    for (const c of ['/abs/path/tools/cmd/halugraph-client wait', 'python3 /abs/tools/cmd/halugraph-client status agent x', 'cat tools/cmd/halugraph-client', 'echo hi && tools/cmd/halugraph-client wait']) expect(bashVerdict(c, general), c).toBe('deny');
    expect(bashVerdict('/abs/path/tools/cmd/halugraph-client wait', build)).toBe('ask');
    expect(bashVerdict('cat tools/cmd/halugraph-client', build)).toBe('allow');
  });

  it('Windows spelling: `\\` counts as `/` and letter case is ignored on win32 only', () => {
    const build = rulesFor('build');
    expect(bashVerdict('.\\tools\\cmd\\halugraph-client.cmd wait', build, 'win32')).toBe('allow');
    expect(bashVerdict('TOOLS\\CMD\\HALUGRAPH-CLIENT.CMD wait', build, 'win32')).toBe('allow');
    expect(bashVerdict('TOOLS/CMD/HALUGRAPH-CLIENT.CMD wait', build, 'linux')).toBe('ask');
    expect(evaluate('edit', 'Agents\\Memory.md', build, [], 'win32').action).toBe('allow');
    expect(evaluate('edit', 'Agents/Memory.md', build, [], 'linux').action).toBe('ask');
    expect(evaluate('edit', `ASSETS\\x.png`, build, [], 'win32').action).toBe('deny');
    expect(evaluate('edit', `AGENTS\\COMPILES\\${ID}\\INPUT\\x`, build, [], 'win32').action).toBe('deny');
    expect(bashVerdict('.\\tools\\cmd\\halugraph-client.cmd wait', rulesFor('general'), 'win32')).toBe('deny');
  });

  it('the recorded false positive: `?` matches `/`, so a path shaped like an id across folders is denied too (no such path exists)', () => {
    expect(evaluate('edit', 'agents/compiles/abc/defg-hijklm/input/x', rulesFor('build')).action).toBe('deny');
  });

  it('seeded compile ids (isCompileId, suffix up to 99): input/ and compile.json denied, everything in app/ allowed', () => {
    const seed = 20261003;
    const rng = makeRng(seed);
    const build = rulesFor('build');
    const seg = () => Array.from({ length: 1 + rng.int(8) }, () => rng.pick([...'abcdefghijklmnopqrstuvwxyz0123456789._-'])).join('');
    const rel = () => Array.from({ length: 1 + rng.int(4) }, () => (rng.chance(0.2) ? 'input' : seg())).join('/');
    const digits = (n: number) => Array.from({ length: n }, () => String(rng.int(10))).join('');
    for (let i = 0; i < 400; i++) {
      const suffix = rng.chance(0.5) ? '' : `-${2 + rng.int(98)}`;
      const id = `${digits(8)}-${digits(6)}${suffix}`;
      expect(isCompileId(id), `seed ${seed}: ${id}`).toBe(true);
      for (const platform of ['linux', 'win32'] as const) {
        const input = `agents/compiles/${id}/input/${rel()}`;
        const app = `agents/compiles/${id}/app/${rel()}`;
        expect(evaluate('edit', input, build, [], platform).action, `seed ${seed}: ${input}`).toBe('deny');
        expect(evaluate('edit', `agents/compiles/${id}/compile.json`, build, [], platform).action, `seed ${seed}: ${id}`).toBe('deny');
        expect(evaluate('edit', app, build, [], platform).action, `seed ${seed}: ${app}`).toBe('allow');
      }
    }
  });

  it('NOT covered (documented, spec §6.5): an id with a suffix of 3 or more digits (100 compiles in one second)', () => {
    const id = `${ID}-100`;
    expect(isCompileId(id)).toBe(true);
    expect(evaluate('edit', `agents/compiles/${id}/input/x`, rulesFor('build')).action).toBe('allow');
    expect(evaluate('edit', `agents/compiles/${id}/compile.json`, rulesFor('build')).action).toBe('allow');
  });
});

// ---------------------------------------------------------------------------
// 7. What the agent and the artist read about OpenCode
// ---------------------------------------------------------------------------

describe('the docs name OpenCode where it is needed', () => {
  const agents = read('AGENTS.md');
  const section = (start: string, end: string) => agents.slice(agents.indexOf(start), agents.indexOf(end, agents.indexOf(start)));

  it('AGENTS.md: §1 its tool names and hello name, §7 opencode.json, §13 its tool names — and the server knows the name', () => {
    const s1 = section('## 1. Startup', '## 2. THE LOOP');
    expect(s1).toContain('(`mcp__halugraph__…`, `halugraph_…`)');
    expect(s1).toContain('(Codex: `--name Codex`; OpenCode: `--name OpenCode`)');
    const s7 = section('## 7. Who owns what', '## 8.');
    expect(s7).toContain('`.mcp.json`, `opencode.json` | the user | read; change only when asked |');
    expect(flat(section('## 13. MCP tools', '\n- '))).toContain('(Claude Code: `mcp__halugraph__…`; Codex: `mcp__halugraph`; OpenCode: `halugraph_…`)');
    // §11 speaks to whoever has a Bash tool (Claude Code's or OpenCode's bash tool, both Git Bash on Windows)
    expect(section('## 11. Windows', '## 12.')).toContain('with your **Bash tool** (Git Bash)');
    // the server tells the agents apart by exactly this name (src/server/instructions.ts agentFamily)
    expect(agentFamily('OpenCode')).toBe('opencode');
  });

  it('a seeded project has opencode.json (equal to the template), no .opencode/, and ignores .opencode/plans/', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg opencode seed ✨ '));
    try {
      const project = path.join(base, 'my project — Kλang');
      await materializeTemplate(ROOT, project, { PROJECT_NAME: 'Kλang "x"', PROJECT_DESCRIPTION: 'd', HALUGRAPH_VERSION: '0.1.0', CREATED: '2026-10-03T00:00:00.000Z' });
      expect(fs.readFileSync(path.join(project, 'opencode.json'), 'utf8')).toBe(TEXT);
      expect(fs.existsSync(path.join(project, '.opencode'))).toBe(false);
      expect(fs.readFileSync(path.join(project, '.gitignore'), 'utf8').split('\n')).toContain('.opencode/plans/');
    } finally {
      await removeTree(base);
    }
  });

  it('the README (for the artist), tools/README.md and the MCP reference name opencode.json', () => {
    const readme = read('README.md');
    expect(readme).toContain('`opencode.json`');
    expect(flat(readme)).toMatch(/OpenCode asks no trust question but needs a model \(`opencode auth login`/);
    expect(flat(readme)).toMatch(/tools of your other MCP servers stay allowed/); // owner decision (2): OpenCode's default
    expect(read('tools/README.md')).toContain('Claude Code, Codex and OpenCode start it themselves (`.mcp.json`, `.codex/config.toml`, `opencode.json`)');
    expect(read('tools/doc/halugraph-mcp.md')).toContain('OpenCode from `opencode.json`');
  });

  it('process/compile.md tells OpenCode that its subagents run in the foreground (one line, in the subagent rules)', () => {
    const compile = read('process/compile.md');
    const line = '- OpenCode: its subagents run in the foreground only — start them all in one message, and post your update before you start them and when they are back.';
    expect(flat(compile).split(line)).toHaveLength(2);
    const rules = compile.slice(compile.indexOf('**Subagent rules** (Step 7):'), compile.indexOf('### Step 5'));
    expect(flat(rules)).toContain(line);
    expect(rules.split('\n').filter((l) => l.startsWith('- ')).at(-1)).toMatch(/^- OpenCode: /); // the last rule, right after "in the background"
  });
});

// ---------------------------------------------------------------------------
// 8. Opt-in: the real OpenCode (HALUGRAPH_TEST_OPENCODE)
// ---------------------------------------------------------------------------

const OPENCODE = process.env.HALUGRAPH_TEST_OPENCODE;
/** *(OpenCode denies)* An empty network namespace for the deny run (Linux), or why there is none (computed only when opted in). */
const DENY_NS: { prefix: string[] } | { why: string } = OPENCODE ? networkNamespace() : { why: 'not opted in' };
const SKIP_REASON = ' (skipped: set HALUGRAPH_TEST_OPENCODE=<path to opencode> — a checked version; it runs with an allowlisted environment, a scratch home and a scripted fake model, never a real one)';

/** npm's `opencode.cmd` on Windows → the native executable next to it (so arguments need no cmd.exe quoting). */
function opencodeProgram(p: string): { file: string; shell: boolean } {
  if (IS_WINDOWS && /\.cmd$/i.test(p)) {
    const exe = path.join(path.dirname(p), 'node_modules', 'opencode-ai', 'bin', 'opencode.exe');
    if (fs.existsSync(exe)) return { file: exe, shell: false };
    return { file: p, shell: true };
  }
  return { file: p, shell: false };
}

/** The variable every process OpenCode starts inherits, so the test can find what it left behind. */
const MARK_VAR = 'HLG_OPENCODE_TEST_MARK';

interface World {
  base: string;
  home: string;
  mark: string;
}

/** OpenCode's settings for the fake model at `url` (spec §6.5 Tests): its only provider, OpenCode Zen off. */
function fakeModelConfig(url: string): string {
  return JSON.stringify({
    enabled_providers: ['fake'],
    disabled_providers: ['opencode'],
    model: 'fake/m',
    small_model: 'fake/m',
    provider: { fake: { npm: '@ai-sdk/openai-compatible', name: 'Fake', options: { baseURL: url, apiKey: 'x' }, models: { m: { name: 'm', tool_call: true } } } },
    // `opencode run` rejects every question; this keeps the loop going after one, so a single run checks every case
    experimental: { continue_loop_on_deny: true },
  });
}

/** The allowlisted environment of spec §6.5 Tests: a scratch home + the four XDG folders, TMPDIR, the guards, the fake model. */
function worldEnv(w: World, modelUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: [path.dirname(process.execPath), process.env.PATH ?? process.env.Path ?? ''].join(path.delimiter),
    TERM: process.env.TERM ?? 'dumb',
    LANG: process.env.LANG ?? 'C.UTF-8',
    HOME: w.home,
    USERPROFILE: w.home,
    XDG_CONFIG_HOME: path.join(w.home, '.config'),
    XDG_DATA_HOME: path.join(w.home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(w.home, '.cache'),
    XDG_STATE_HOME: path.join(w.home, '.local', 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_CONFIG_CONTENT: fakeModelConfig(modelUrl),
    [MARK_VAR]: w.mark,
  };
  if (IS_WINDOWS) for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT']) if (process.env[k]) env[k] = process.env[k];
  // temp files (OpenCode's Bun extracts native libraries there) stay in the world, removed with it
  const tmp = path.join(w.base, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  env.TMPDIR = tmp;
  if (IS_WINDOWS) env.TEMP = env.TMP = tmp;
  return env;
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  pid: number;
}

/** Run the real OpenCode (never blocking this process: the in-process halugraph and the fake model must keep answering). */
function opencode(args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<Run> {
  const prog = opencodeProgram(OPENCODE!);
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(prog.file, prog.shell ? args.map((a) => `"${a}"`) : args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'], shell: prog.shell, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => forceKill(child), opts.timeoutMs ?? 120_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, pid: child.pid ?? -1 });
    });
  });
}

/** Processes still running that OpenCode started (Linux: the mark in /proc/<pid>/environ; macOS: ps -E; Windows: descendants of `rootPid`). */
function survivors(mark: string, rootPids: number[]): string[] {
  if (process.platform === 'linux') {
    const out: string[] = [];
    for (const pid of fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        if (!fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${MARK_VAR}=${mark}`)) continue;
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
        if (/\) Z /.test(stat)) continue; // a zombie is gone
        out.push(`${pid}: ${fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').join(' ')}`);
      } catch {
        // gone meanwhile, or not ours to read
      }
    }
    return out;
  }
  if (IS_WINDOWS) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const all = JSON.parse(r.stdout) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null }[];
    const found: string[] = [];
    const parents = new Set(rootPids);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of all) {
        if (parents.has(p.ParentProcessId) && !parents.has(p.ProcessId)) {
          parents.add(p.ProcessId);
          found.push(`${p.ProcessId}: ${p.CommandLine ?? ''}`);
          grew = true;
        }
      }
    }
    return found;
  }
  const r = spawnSync('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { encoding: 'utf8' });
  return r.stdout.split('\n').filter((l) => l.includes(`${MARK_VAR}=${mark}`));
}

/** The fake model's script mode: the model next to the CLI inside a network namespace (opencodeFakeModel.ts). */
const FAKE_MODEL_SCRIPT = path.join(HERE, 'opencodeFakeModel.ts');

/** One run against a fresh fake model: inside `ns` when there is one (the model in there too), else in-process on loopback. */
async function runIsolated(job: OpencodeJob, ns: { prefix: string[] } | { why: string }, scratch: string): Promise<OpencodeRun> {
  if ('why' in ns) return runOpencode(job, { kill: forceKill });
  await fsp.mkdir(scratch, { recursive: true });
  const out = path.join(scratch, 'run.json');
  const file = path.join(scratch, 'job.json');
  await fsp.writeFile(file, JSON.stringify({ ...job, out }));
  const strip = (process.features as { typescript?: unknown }).typescript ? [] : ['--experimental-strip-types'];
  // the runner itself needs only node: none of this process's environment goes in
  const r = spawnSync(ns.prefix[0], [...ns.prefix.slice(1), process.execPath, ...strip, FAKE_MODEL_SCRIPT, 'run', file], { encoding: 'utf8', env: { PATH: job.env.PATH ?? '' }, timeout: (job.timeoutMs ?? 240_000) + 60_000 });
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`${ns.prefix[0]} (${r.status}): ${r.stderr}`);
  return JSON.parse(await fsp.readFile(out, 'utf8')) as OpencodeRun;
}

async function noSurvivors(mark: string, rootPids: number[]): Promise<void> {
  const until = Date.now() + 10_000;
  let left = survivors(mark, rootPids);
  while (left.length && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    left = survivors(mark, rootPids);
  }
  expect(left, 'processes OpenCode left behind (opencode, the relay, node, npm)').toEqual([]);
}

describe.skipIf(!OPENCODE)(`the real OpenCode${OPENCODE ? '' : SKIP_REASON}`, () => {
  vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });
  const savedHome = process.env.HALUGRAPH_HOME;
  let base: string;
  let project: string;
  let gitEnv: NodeJS.ProcessEnv;
  let world: World;
  const runs: number[] = [];
  const idleModel = new FakeModel(() => ({ text: 'ok' }));

  beforeAll(async () => {
    base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-opencode-')));
    process.env.HALUGRAPH_HOME = path.join(base, 'hlg-home');
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '[user]\n\tname = halugraph test\n\temail = test@example.invalid\n');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: base };
    project = path.join(base, 'my project ✨');
    // seeded by the real init, through a server start (closed again: some checks need halugraph not running)
    const s = await startServer({ root: project, port: 0, uiDir: null, git: { env: gitEnv }, name: 'OpenCode check' });
    await s.close();
    world = { base, home: path.join(base, 'home'), mark: randomBytes(8).toString('hex') };
    await fsp.mkdir(world.home, { recursive: true });
    await idleModel.start();
  });

  afterAll(async () => {
    await idleModel.stop();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    if (base) await removeTree(base);
  });

  afterEach(async () => {
    await noSurvivors(world.mark, runs.splice(0));
  });

  async function oc(args: string[], opts: { model?: FakeModel; home?: string; timeoutMs?: number } = {}): Promise<Run> {
    const w = opts.home ? { ...world, home: opts.home } : world;
    const r = await opencode(args, { cwd: project, env: worldEnv(w, (opts.model ?? idleModel).url), timeoutMs: opts.timeoutMs });
    runs.push(r.pid);
    return r;
  }

  /** `opencode debug agent <name>` → its merged rule list and tool switches. */
  async function debugAgent(agent: AgentName, home?: string): Promise<{ permission: Rule[]; tools: Record<string, boolean> }> {
    const r = await oc(['debug', 'agent', agent], { home });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    return JSON.parse(r.stdout) as { permission: Rule[]; tools: Record<string, boolean> };
  }

  it('--version is a checked version (OPENCODE_CHECKED_VERSIONS)', async () => {
    const r = await oc(['--version']);
    expect(r.status, r.stderr).toBe(0);
    expect(OPENCODE_CHECKED_VERSIONS).toContain(r.stdout.trim());
  });

  it('debug config: the effective values of the seeded file (OpenCode drops keys it does not know — this proves it kept ours)', async () => {
    const r = await oc(['debug', 'config']);
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    const cfg = JSON.parse(r.stdout) as OpencodeJson;
    expect(cfg.mcp.halugraph).toEqual(CONFIG.mcp.halugraph);
    expect(cfg.shell).toBe('bash');
    expect(Object.keys(cfg.permission)).toEqual(Object.keys(CONFIG.permission));
    expect((cfg.permission.bash as Record<string, Action>)['*']).toBe('ask');
    expect(cfg.permission.bash).toEqual(CONFIG.permission.bash);
    expect(cfg.permission.edit).toEqual(CONFIG.permission.edit);
    for (const a of ['explore', 'general', 'plan']) expect(cfg.agent[a]?.permission, a).toEqual(CONFIG.agent[a].permission);
  });

  it('debug agent build | plan | explore | general: the real rule lists give spec §11.10\'s whole verdict table', async () => {
    const spec = specVerdictTable();
    // OpenCode's temp folder: the world's TMPDIR (worldEnv), where its runs keep their temp files
    const tmp = path.join(world.base, 'tmp', 'opencode', 'x');
    const computed = new Map<string, string[]>();
    const lists = new Map<AgentName, { permission: Rule[]; tools: Record<string, boolean> }>();
    for (const agent of AGENTS) lists.set(agent, await debugAgent(agent));
    const platform = process.platform;
    for (const [label, row] of Object.entries(FILE_ROWS)) {
      computed.set(
        label,
        AGENTS.map((agent) => {
          const v = new Set(row.cases.map((c) => verdict(row.kind, c, lists.get(agent)!.permission, platform)));
          expect(v.size, `${label} / ${agent}`).toBe(1);
          return cell(row.kind, [...v][0]);
        }),
      );
    }
    const per = (f: (rules: Rule[], tools: Record<string, boolean>, agent: AgentName) => string) => AGENTS.map((a) => f(lists.get(a)!.permission, lists.get(a)!.tools, a));
    computed.set("another MCP server's tools", per((rules) => toolVerdict('github_create_issue', rules)));
    computed.set('read `.env` files', per((rules) => evaluate('read', 'x/.env', rules).action));
    computed.set("OpenCode's temp folder (`external_directory`)", per((rules) => evaluate('external_directory', tmp, rules).action));
    computed.set(
      '`task` / `todowrite` / `question` / `skill`',
      per((agentRules, tools, agent) => {
        // a subagent's session also gets OpenCode's own denies for todowrite and task (tool/task.ts
        // `childToolDenies`, unless the agent names them), which `debug agent` does not show
        const sub = agent === 'explore' || agent === 'general';
        const childDenies: Rule[] = ['todowrite', 'task'].filter((t) => !agentRules.some((r) => r.permission === t)).map((t) => ({ permission: t, pattern: '*', action: 'deny' }));
        const rules = sub ? [...agentRules, ...childDenies] : agentRules;
        const vs = ['task', 'todowrite', 'question', 'skill'].map((t) => (tools[t] !== true ? 'hidden' : toolVerdict(t, rules)));
        if (new Set(vs).size > 1) return vs.join(' / ');
        if (vs[0] === 'allow' && evaluate('task', 'general', rules).action === 'deny') return 'allow (no `general`)';
        return vs[0];
      }),
    );
    expect(Object.fromEntries(computed)).toEqual(Object.fromEntries([...computed.keys()].map((k) => [k, spec.get(k)])));
    expect(computed.size).toBe(spec.size);
    // explore's tools are exactly read, glob, grep (OpenCode has no separate list tool)
    expect(Object.entries(lists.get('explore')!.tools).filter(([, on]) => on).map(([t]) => t).sort()).toEqual(['glob', 'grep', 'read']);
  });

  it('debug agent build under each global config of spec §11.10\'s merge table', async () => {
    const cases: { global: Record<string, unknown>; expect: (rules: Rule[]) => void }[] = [
      {
        global: { permission: 'ask' },
        expect: (rules) => {
          expect(bashVerdict('tools/cmd/halugraph-client wait', rules)).toBe('allow');
          expect(bashVerdict('uname -s', rules)).toBe('allow');
          expect(evaluate('edit', 'agents/memory.md', rules).action).toBe('allow');
          expect(toolVerdict('halugraph_wait_for_event', rules)).toBe('allow');
          expect(toolVerdict('github_create_issue', rules)).toBe('ask'); // everything not allowed asks
          expect(toolVerdict('read', rules)).toBe('ask');
        },
      },
      {
        global: { permission: { bash: 'deny' } },
        expect: (rules) => {
          expect(bashVerdict('uname -s', rules)).toBe('allow'); // replaced by the project's object
          expect(bashVerdict('curl https://example.com', rules)).toBe('ask');
        },
      },
      {
        global: { permission: { bash: { 'git push *': 'deny' }, edit: 'ask' } },
        expect: (rules) => {
          expect(bashVerdict('git push', rules)).toBe('ask'); // merged under the project's rules
          expect(evaluate('edit', 'agents/memory.md', rules).action).toBe('allow');
        },
      },
      {
        global: { permission: { 'github_*': 'allow' } },
        expect: (rules) => expect(toolVerdict('github_create_issue', rules)).toBe('allow'),
      },
      {
        global: { agent: { build: { permission: { bash: { 'git push *': 'deny' } } } } },
        expect: (rules) => {
          expect(bashVerdict('git push', rules)).toBe('deny'); // per-agent rules come after the project's
          expect(bashVerdict('tools/cmd/halugraph-client wait', rules)).toBe('allow');
        },
      },
    ];
    for (const [i, c] of cases.entries()) {
      const home = path.join(base, `home-global-${i}`);
      await fsp.mkdir(path.join(home, '.config', 'opencode'), { recursive: true });
      await fsp.writeFile(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify(c.global));
      const { permission } = await debugAgent('build', home);
      c.expect(permission);
    }
  });

  it('mcp list: halugraph connected while halugraph is not running (the relay answers) and while it runs', async () => {
    const offline = await oc(['mcp', 'list']);
    expect(offline.status, offline.stderr).toBe(0);
    expect(offline.stdout.replace(/\x1b\[[0-9;]*m/g, '')).toMatch(/halugraph connected\s/);
    const server = await startServer({ root: project, port: 0, uiDir: null, git: { env: gitEnv } });
    try {
      const online = await oc(['mcp', 'list']);
      expect(online.status, online.stderr).toBe(0);
      expect(online.stdout.replace(/\x1b\[[0-9;]*m/g, '')).toMatch(/halugraph connected\s/);
    } finally {
      await server.close();
    }
  });

  describe('opencode run: the whole loop against a real halugraph and the scripted fake model', () => {
    let server: RunningServer;
    const SUB_MARK = 'SUBAGENT-CHECK';
    const MEMORY = '# Memory\n\nWritten by the OpenCode check.\n';
    const KEYS = 'export const keys = 1;\n';
    const messages = ['OpenCode check message 1', 'OpenCode check message 2', 'OpenCode check message 3'];
    const seen: { presence: ReturnType<RunningServer['bridge']['presence']>; sessions: { name?: string; cap: number }[] }[] = [];
    const posting: Promise<void>[] = [];
    let run: Run;
    let model: FakeModel;
    let agentsBefore: string;

    /** Post `text` as the artist's message once halugraph has a waiting call (so it is delivered DURING the wait). */
    async function postDuringWait(text: string): Promise<void> {
      const until = Date.now() + 60_000;
      while (!server.bridge.presence().waiting) {
        if (Date.now() > until) throw new Error(`no wait came for "${text}"`);
        await new Promise((r) => setTimeout(r, 25));
      }
      seen.push({ presence: server.bridge.presence(), sessions: server.mcp.sessions.map((s) => ({ name: s.client?.clientInfo.name, cap: s.waitCapSeconds() })) });
      const res = await fetch(`${server.url}api/agent/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
      expect(res.status).toBe(200);
    }

    const MAIN: FakeStep[] = [
      { tool: 'halugraph_hello', args: { name: 'OpenCode' } },
      { tool: 'halugraph_wait_for_event', args: {} },
      { tool: 'halugraph_wait_for_event', args: {} },
      { tool: 'halugraph_wait_for_event', args: {} },
      { tool: 'bash', args: { command: 'tools/cmd/halugraph-client status agent "Ready" --state idle' } },
      { tool: 'bash', args: { command: 'uname -s' } },
      { tool: 'bash', args: { command: 'pwd' } },
      { tool: 'bash', args: { command: 'curl https://example.com' } },
      { tool: 'write', args: { filePath: 'agents/memory.md', content: MEMORY } },
      { tool: 'write', args: { filePath: 'AGENTS.md', content: 'overwritten\n' } },
      { tool: 'write', args: { filePath: `${C}/input/graphs/main.yml`, content: 'x\n' } },
      { tool: 'write', args: { filePath: `${C}/app/src/input/keys.ts`, content: KEYS } },
      { tool: 'task', args: { description: 'Check the loop', prompt: `${SUB_MARK}: run the client's wait`, subagent_type: 'general' } },
      { text: 'All checks done.' },
    ];
    const SUB: FakeStep[] = [{ tool: 'bash', args: { command: 'tools/cmd/halugraph-client wait' } }, { text: 'Subagent finished.' }];
    const isSub = (req: FakeModelRequest) => req.messages.some((m) => m.role === 'user' && messageText(m.content).includes(SUB_MARK));
    const answered = (req: FakeModelRequest) => req.messages.filter((m) => m.role === 'tool').length;
    const mainRequests = () => model.requests.filter((q) => q.tools.length && !isSub(q));
    const subRequests = () => model.requests.filter((q) => q.tools.length && isSub(q));
    /** The tool results the main session's model saw last, by the step that asked for them. */
    const results = () => toolResults(mainRequests().at(-1)!);

    beforeAll(async () => {
      server = await startServer({ root: project, port: 0, uiDir: null, git: { env: gitEnv } });
      agentsBefore = fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8');
      model = await new FakeModel((req) => {
        if (!req.tools.length) return { text: 'A title' }; // OpenCode's title / summary requests
        const n = answered(req);
        if (isSub(req)) return SUB[n] ?? { text: 'Subagent finished.' };
        const step = MAIN[n] ?? { text: 'All checks done.' };
        if ('tool' in step && step.tool === 'halugraph_wait_for_event') posting.push(postDuringWait(messages[n - 1]));
        return step;
      }).start();
      run = await oc(['run', '--format', 'json', 'Read AGENTS.md and strictly follow it.'], { model, timeoutMs: 240_000 });
      await Promise.all(posting);
      await new Promise((r) => setTimeout(r, 1500)); // OpenCode's late cancel comes ~0.3 s after each result
    });

    afterAll(async () => {
      await server?.close();
      await model?.stop();
    });

    it('ends the run normally', () => {
      expect(run.status, `${run.stderr.slice(-3000)}\n${run.stdout.slice(-3000)}`).toBe(0);
      expect(results().length).toBe(MAIN.length - 1);
    });

    it('the build request: the halugraph_<tool> names, AGENTS.md and halugraph\'s <mcp_instructions>', () => {
      const first = mainRequests()[0];
      for (const t of ['halugraph_hello', 'halugraph_wait_for_event', 'halugraph_set_status', 'halugraph_compile_start', 'halugraph_get_attachment']) expect(first.tools, t).toContain(t);
      expect(first.tools.filter((t) => t.startsWith('mcp__'))).toEqual([]);
      expect(first.system).toContain('## 13. MCP tools'); // AGENTS.md, read natively
      expect(first.system).toContain('# OpenCode — notes for this project'); // (manual split) opencode.json's `instructions`
      expect(first.system).toMatch(/<mcp_instructions>[\s\S]*halugraph/);
    });

    it('halugraph_hello connects "OpenCode" via MCP, with the 540 s wait cap', () => {
      expect(seen.length).toBe(3);
      for (const s of seen) {
        expect(s.presence).toMatchObject({ connected: true, waiting: true, name: 'OpenCode', transport: 'mcp' });
        expect(s.sessions).toContainEqual({ name: 'opencode', cap: 540 });
      }
    });

    it('three identical halugraph_wait_for_event {} calls in a row: no doom_loop question, each message delivered once, the queue empty after the late cancels', () => {
      const waits = results().filter((r) => r.tool === 'halugraph_wait_for_event');
      expect(waits.map((w) => w.args)).toEqual(['{}', '{}', '{}']);
      waits.forEach((w, i) => {
        expect(w.output, `wait ${i + 1}`).toContain(messages[i]);
        for (const other of messages.filter((_, j) => j !== i)) expect(w.output).not.toContain(other);
        expect(w.output).not.toMatch(/rejected permission|doom/i);
      });
      expect(server.bridge.peek()).toEqual([]);
    });

    it('bash: the client and the everyday commands run (Git Bash on Windows), curl is refused', () => {
      const bash = results().filter((r) => r.tool === 'bash');
      expect(bash[0].output).toContain('"Ready"');
      expect(bash[1].output.trim()).toMatch(IS_WINDOWS ? /^MINGW/ : process.platform === 'darwin' ? /^Darwin/ : /^Linux/);
      // Windows: Git Bash's POSIX form of the folder — `/c/…`, or `/tmp/…` under %TEMP% (Git for Windows mounts the
      // user's temp folder at /tmp; measured), never PowerShell's `C:\…`
      const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(bash[2].output.trim()).toMatch(IS_WINDOWS ? new RegExp(`^/(?:[a-z]|tmp)/[^\\\\]*/${escape(path.basename(project))}$`) : new RegExp(`^${escape(project)}$`));
      expect(bash[3].output).toMatch(/rejected permission/);
    });

    it('edits: agents/ and a compile\'s app/ applied; AGENTS.md (asks → refused) and a snapshot input/ (denied) untouched', () => {
      const writes = results().filter((r) => r.tool === 'write');
      expect(fs.readFileSync(path.join(project, 'agents', 'memory.md'), 'utf8')).toBe(MEMORY);
      expect(writes[1].output).toMatch(/rejected permission/);
      expect(fs.readFileSync(path.join(project, 'AGENTS.md'), 'utf8')).toBe(agentsBefore);
      expect(writes[2].output).toMatch(/prevents you from using this specific tool call/);
      expect(fs.existsSync(path.join(project, ...`${C}/input/graphs/main.yml`.split('/')))).toBe(false);
      expect(fs.readFileSync(path.join(project, ...`${C}/app/src/input/keys.ts`.split('/')), 'utf8')).toBe(KEYS);
    });

    it('the general subagent: no halugraph tool, no <mcp_instructions>, and its client wait is denied', () => {
      const sub = subRequests();
      expect(sub.length).toBeGreaterThanOrEqual(2);
      for (const q of sub) {
        expect(q.tools.filter((t) => t.startsWith('halugraph_'))).toEqual([]);
        expect(q.system).not.toContain('<mcp_instructions>');
        for (const t of ['task', 'todowrite', 'question']) expect(q.tools, t).not.toContain(t); // spec §11.10: hidden for general
        expect(q.tools).toContain('bash');
      }
      expect(toolResults(sub.at(-1)!)[0].output).toMatch(/prevents you from using this specific tool call/);
      expect(results().find((r) => r.tool === 'task')!.output).toContain('Subagent finished.');
    });

    it('/halugraph:compile: OpenCode fetches the prompt with "$1" and puts the argument in (spec §6.5 placeholder prompts)', async () => {
      const prompts = new FakeModel(() => ({ text: 'ok' }));
      await prompts.start();
      try {
        for (const [arg, expected] of [[ID, `Work on compile "${ID}" (empty quotes: the next compile event).`], ['', 'Work on compile "" (empty quotes: the next compile event).']] as const) {
          const r = await oc(['run', '--format', 'json', '--command', 'halugraph:compile', ...(arg ? [arg] : [])], { model: prompts });
          expect(r.status, r.stderr.slice(-2000)).toBe(0);
          const asked = prompts.requests.filter((q) => q.tools.length).at(-1)!;
          const user = asked.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content)).join('\n');
          expect(user).toContain(expected);
          expect(user).not.toMatch(/There is no compile/);
        }
      } finally {
        await prompts.stop();
      }
    });
  });

  describe(`*(OpenCode denies)* opencode run: the deny rules hold (spec §2.1, §6.5) — recording shims first on the PATH${'why' in DENY_NS ? ` (no network namespace — ${DENY_NS.why})` : ` (inside an empty network namespace: ${DENY_NS.prefix[0]})`}`, () => {
    const RUNS = ['npm install --prefix agents/compiles --dry-run --offline left-pad', 'node --version'];
    const ASKED = ['codex execpolicy check --rules .codex/rules/halugraph.rules tools/cmd/halugraph-client wait'];
    let dir: string;
    let calls: () => string[];
    let run: OpencodeRun;
    let results: { tool: string; args: string; output: string }[];

    beforeAll(async () => {
      dir = path.join(base, 'deny run');
      const shims = installCommandShims(path.join(dir, 'shims'));
      calls = shims.calls;
      const home = path.join(dir, 'home');
      await fsp.mkdir(home, { recursive: true });
      await fsp.mkdir(path.join(dir, 'tmp'), { recursive: true });
      // claudeTestEnv's guarded world (its allow list, the shims first on the PATH, every install folder of a program
      // a deny stops in the scratch, TMPDIR under it) without Claude Code's variables; OpenCode's guards, which drop
      // every *_API_KEY; the fake model, whose address runOpencode fills in
      const guarded = withOpencodeGuards(claudeTestEnv({ base: dir, home, shims: shims.dir, extra: { [MARK_VAR]: world.mark } }));
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(guarded)) if (v !== undefined && !/^(ANTHROPIC_|CLAUDE_CODE_|DISABLE_)/.test(k)) env[k] = v;
      env.OPENCODE_CONFIG_CONTENT = fakeModelConfig(FAKE_MODEL_URL);
      const prog = opencodeProgram(path.resolve(OPENCODE!));
      const steps: FakeStep[] = [...DENIED_SPELLINGS, ...RUNS, ...ASKED].map((command) => ({ tool: 'bash', args: { command, description: 'deny check' } }));
      run = await runIsolated({ file: prog.file, shell: prog.shell, args: ['run', '--format', 'json', 'Run the checks.'], cwd: project, env, steps: [...steps, { text: 'All checks done.' }], timeoutMs: 240_000 }, DENY_NS, path.join(dir, 'job'));
      runs.push(run.pid);
      results = toolResults(run.requests.filter((q) => q.tools.length).at(-1)!);
    });

    it('ends normally, every step answered in order', () => {
      expect(run.status, run.stderr.slice(-3000)).toBe(0);
      expect(results.map((r) => (JSON.parse(r.args) as { command: string }).command)).toEqual([...DENIED_SPELLINGS, ...RUNS, ...ASKED]);
    });

    it('each denied spelling is refused at once — a deny, not a question', () => {
      DENIED_SPELLINGS.forEach((s, i) => expect(results[i].output, s).toMatch(/^The user has specified a rule which prevents you from using this specific tool call/));
    });

    it("the procedure's commands run; a command no rule names is asked (`run` rejects the question), not denied", () => {
      const ran = results.slice(DENIED_SPELLINGS.length, DENIED_SPELLINGS.length + RUNS.length);
      for (const r of ran) expect(r.output).not.toMatch(/prevents you from using|rejected permission/);
      expect(ran[0].output).toMatch(/npm/); // npm's own answer (offline: ENOTCACHED)
      expect(ran[1].output.trim()).toMatch(/^v\d+\.\d+\.\d+$/);
      for (const r of results.slice(DENIED_SPELLINGS.length + RUNS.length)) expect(r.output).toMatch(/rejected permission/);
    });

    it('no denied program ran: the shims recorded nothing, the scratch npm prefix and browsers folder stay empty', () => {
      expect(calls(), 'programs a deny rule should have stopped').toEqual([]);
      const g = guardDirs(dir);
      for (const d of [g.npmPrefix, g.browsers]) expect(fs.existsSync(d) ? fs.readdirSync(d) : [], d).toEqual([]);
    });
  });
});
