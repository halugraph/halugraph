/**
 * The Codex side of the project template (M5, spec §11): `.codex/config.toml`, `.codex/rules/halugraph.rules`
 * and the Codex notes in AGENTS.md (§12; *(manual split)* `process/agent-codex.md`) / the client reference.
 *
 * The rules are Starlark for Codex's execpolicy. Their structure is checked here on every OS; with a current
 * Codex CLI (`codex-cli X.Y.Z` — HALUGRAPH_TEST_CODEX=<path to codex>, or a current `codex` on PATH) they are
 * also run through `codex execpolicy check`, which parses the file, verifies its inline match / not_match
 * examples and decides real command lines. (Verified end to end with codex-cli 0.159.2 against a mock model:
 * a trusted project with these files runs `tools/cmd/halugraph-client hello` and `notify` outside the sandbox;
 * without the rules — or untrusted — the sandbox blocks the client; see templates/PROCESS.md.)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentFamily } from '../src/server/instructions';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CONFIG = '_codex/config.toml';
const RULES = '_codex/rules/halugraph.rules';

/** `key = value` lines of a flat TOML file (comments dropped), grouped by `[table]`. */
function tomlTables(text: string): Record<string, Record<string, string>> {
  const tables: Record<string, Record<string, string>> = { '': {} };
  let current = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (line === '' || line.startsWith('#')) continue;
    const table = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (table) {
      current = table[1];
      tables[current] ??= {};
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) throw new Error(`not a flat TOML line: ${raw}`);
    tables[current][kv[1]] = kv[2];
  }
  return tables;
}

/** Every prefix_rule of the rules file: its pattern (alternatives per position) and decision. */
function prefixRules(text: string): { pattern: string[][]; decision: string; body: string }[] {
  const code = text
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
  const rules: { pattern: string[][]; decision: string; body: string }[] = [];
  for (const m of code.matchAll(/prefix_rule\(([\s\S]*?)\n?\)\s*(?=\n|$)/g)) {
    const body = m[1];
    const p = /pattern\s*=\s*(\[[\s\S]*?\]\]?)\s*,\s*\n?\s*decision/.exec(body);
    if (!p) throw new Error(`prefix_rule without a pattern: ${body}`);
    const raw = JSON.parse(p[1].replace(/,\s*\]/g, ']')) as (string | string[])[];
    const decision = /decision\s*=\s*"([^"]+)"/.exec(body)?.[1] ?? '';
    rules.push({ pattern: raw.map((x) => (Array.isArray(x) ? x : [x])), decision, body });
  }
  return rules;
}

/** Does a command (argv) start with one of the allow rules' prefixes? (Codex's prefix matching.) */
function allowed(argv: string[], rules: ReturnType<typeof prefixRules>): boolean {
  return rules.some((r) => r.decision === 'allow' && r.pattern.length <= argv.length && r.pattern.every((alts, i) => alts.includes(argv[i])));
}

/** A current Codex CLI to validate with, or null (and why not). */
function currentCodex(): { codex: string | null; why: string } {
  const candidates = [process.env.HALUGRAPH_TEST_CODEX, 'codex'].filter((c): c is string => !!c);
  for (const c of candidates) {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 20_000, shell: process.platform === 'win32' && !/\.exe$/i.test(c) });
    if (/^codex-cli \d+\.\d+\.\d+/m.test(r.stdout ?? '')) return { codex: c, why: '' };
  }
  return { codex: null, why: 'no current Codex CLI (codex-cli X.Y.Z): set HALUGRAPH_TEST_CODEX=<path to codex> to run execpolicy checks' };
}

// ---------------------------------------------------------------------------

describe('.codex/config.toml', () => {
  const text = read(CONFIG);
  const tables = tomlTables(text);

  it('keeps the agent in the workspace-write sandbox without network, asking before anything more', () => {
    expect(tables[''].sandbox_mode).toBe('"workspace-write"');
    expect(tables[''].approval_policy).toBe('"on-request"');
    expect(tables.sandbox_workspace_write).toEqual({ network_access: 'false' });
    // (M6) plus halugraph's MCP server — its keys and values are checked in mcp-template.test.ts
    expect(Object.keys(tables).sort()).toEqual(['', 'features', 'mcp_servers.halugraph', 'sandbox_workspace_write']);
    // Codex ≥ 0.180 names skills without their descriptions unless this is off (skills.test.ts #13 runs the real one)
    expect(tables.features).toEqual({ omit_skill_descriptions: 'false' });
    expect(text).not.toMatch(/danger-full-access|approval_policy\s*=\s*"never"/);
  });

  it('explains the one-time trust question and the documented (non-default) fallback', () => {
    expect(text).toMatch(/Trust this folder/);
    expect(text).toContain('.codex/rules/halugraph.rules');
    expect(text).toContain('codex -s workspace-write -c sandbox_workspace_write.network_access=true "Read AGENTS.md and strictly follow it."');
    // the fallback exists only as a comment
    for (const line of text.split('\n').filter((l) => l.includes('network_access=true'))) expect(line.trimStart().startsWith('#'), line).toBe(true);
  });

  it('is plain ASCII-safe UTF-8 with LF line endings and no {{placeholders}} (not a substituted template)', () => {
    const bytes = fs.readFileSync(path.join(ROOT, CONFIG));
    expect(bytes.includes(0x0d)).toBe(false);
    expect(text).not.toMatch(/\{\{/);
    expect(read(RULES)).not.toMatch(/\{\{|\r/);
  });
});

describe('.codex/rules/halugraph.rules', () => {
  const text = read(RULES);
  const rules = prefixRules(text);
  const CLIENT = ['tools/cmd/halugraph-client', './tools/cmd/halugraph-client'];

  it('has only allow rules, and every one of them names the halugraph client (never a bare shell or python)', () => {
    expect(rules.length).toBeGreaterThanOrEqual(3);
    for (const r of rules) {
      expect(r.decision, r.body).toBe('allow');
      expect(r.body).toMatch(/justification\s*=/);
      const flat = r.pattern.flat();
      expect(flat.some((t) => /(^|[\\/])halugraph-client(\.cmd)?$/.test(t)), r.body).toBe(true);
      for (const t of flat) expect(t, r.body).toMatch(/^(python3?|(\.[\\/])?tools[\\/]cmd[\\/]halugraph-client(\.cmd)?)$/);
      if (r.pattern[0].some((t) => /^python/.test(t))) expect(r.pattern.length, 'python needs the client as its script').toBe(2);
    }
  });

  it('allows the client as AGENTS.md, (manual split) process/client.md and Codex\'s notes, the client reference and Windows shells spell it', () => {
    const agents = ['AGENTS.md', 'process/client.md', 'process/agent-codex.md'].map(read).join('\n');
    const doc = read('tools/doc/halugraph-client.md');
    const lines = [...`${agents}\n${doc}`.matchAll(/`((?:\.\/)?tools\/cmd\/halugraph-client [^`]+)`/g)].map((m) => m[1]);
    expect(lines.length).toBeGreaterThan(40);
    for (const line of lines) expect(allowed(line.split(/\s+/), rules), line).toBe(true);
    for (const argv of [
      ['python3', 'tools/cmd/halugraph-client', 'wait', '--timeout', '280'],
      ['python', 'tools/cmd/halugraph-client', 'hello', '--name', 'Codex'],
      ['tools\\cmd\\halugraph-client.cmd', 'wait'],
      ['tools/cmd/halugraph-client.cmd', 'ping'],
      ['.\\tools\\cmd\\halugraph-client.cmd', 'notify', 'x'],
      ['tools\\cmd\\halugraph-client', 'events'],
    ]) {
      expect(allowed(argv, rules), argv.join(' ')).toBe(true);
    }
  });

  it('allows nothing else', () => {
    for (const argv of [
      ['tools/cmd/halugraph-clientX'],
      ['tools/cmd/other', 'wait'],
      ['python3'],
      ['python3', '-c', 'import os'],
      ['python', 'other.py'],
      ['bash', '-lc', 'tools/cmd/halugraph-client wait'],
      ['sh', 'tools/cmd/halugraph-client'],
      ['cmd', '/c', 'tools\\cmd\\halugraph-client.cmd'],
      ['curl', 'http://127.0.0.1:4747/api/project'],
      ['npm', 'install'],
      ['rm', '-rf', 'agents'],
    ]) {
      expect(allowed(argv, rules), argv.join(' ')).toBe(false);
    }
    expect(CLIENT.every((c) => allowed([c], rules))).toBe(true);
  });

  const { codex, why } = currentCodex();
  const check = (argv: string[]) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-codex-home-'));
    try {
      const r = spawnSync(codex!, ['execpolicy', 'check', '--rules', path.join(ROOT, RULES), ...argv], {
        encoding: 'utf8',
        timeout: 30_000,
        env: { ...process.env, CODEX_HOME: home },
      });
      if (r.status !== 0) throw new Error(`codex execpolicy check failed (${r.status}): ${r.stderr}`);
      return JSON.parse(r.stdout.trim().split('\n').pop()!) as { decision?: string; matchedRules: unknown[] };
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  it.skipIf(!codex)(`codex execpolicy check accepts the file and decides like the rules above${codex ? '' : ` (skipped: ${why})`}`, () => {
    expect(check(['tools/cmd/halugraph-client', 'wait', '--timeout', '280']).decision).toBe('allow');
    expect(check(['./tools/cmd/halugraph-client', 'hello', '--name', 'Codex']).decision).toBe('allow');
    expect(check(['python3', 'tools/cmd/halugraph-client', 'ping']).decision).toBe('allow');
    expect(check(['tools\\cmd\\halugraph-client.cmd', 'events']).decision).toBe('allow');
    for (const argv of [['tools/cmd/halugraph-clientX'], ['python3', '-c', '1'], ['rm', '-rf', '/'], ['curl', 'http://127.0.0.1/']]) {
      expect(check(argv).matchedRules, argv.join(' ')).toEqual([]);
    }
  }, 60_000);
});

describe('Codex notes for the agent', () => {
  const agents = read('AGENTS.md');
  const codex = agents.slice(agents.indexOf('## 12. Codex'));

  it('AGENTS.md §12: hello as Codex, wait --timeout 280, keep polling the running session, trust the folder', () => {
    expect(agents).toContain('## 12. Codex');
    for (const needle of [
      'tools/cmd/halugraph-client hello --name Codex',
      'tools/cmd/halugraph-client wait --timeout 280',
      'ping --wait 280',
      'Process running with session ID N',
      'never start a second `wait`',
      '.codex/rules/halugraph.rules',
      'trust',
      'cannot reach halugraph from inside the Codex sandbox',
    ]) {
      expect(codex, needle).toContain(needle);
    }
    // Codex truncates AGENTS.md at 32 KiB: the Codex notes must be inside that
    expect(Buffer.byteLength(agents, 'utf8')).toBeLessThan(32 * 1024);
  });

  it('(review) Codex meets the Codex rules where it acts: §1 hello name, §2 wait rule, compile.md Step 13 — and the hello name selects the server\'s wait instructions', () => {
    const startup = agents.slice(agents.indexOf('## 1. Startup'), agents.indexOf('## 2. THE LOOP'));
    expect(startup).toMatch(/hello --name "Claude Code"`[^\n]*Codex: `--name Codex`/);
    const loop = agents.slice(agents.indexOf('## 2. THE LOOP'), agents.indexOf('## 3. Events'));
    expect(loop).toMatch(/Codex[^\n]*§12/);
    const compile = read('process/compile.md');
    const step13 = compile.slice(compile.indexOf('### Step 13'), compile.indexOf('## 3. plan.md template'));
    expect(step13).toMatch(/wait` \(Bash timeout 600000 ms; Codex: `wait --timeout 280`/);
    // the server tells the agents apart by exactly these names (src/server/instructions.ts agentFamily)
    expect(agentFamily('Claude Code')).toBe('claude');
    expect(agentFamily('Codex')).toBe('codex');
  });

  it('(review) the client reference and --help say that the hello name picks the wait instructions (Codex: --name Codex)', () => {
    const doc = read('tools/doc/halugraph-client.md');
    const hello = doc.slice(doc.indexOf('### `hello`'), doc.indexOf('### `wait`'));
    expect(hello).toMatch(/\| `--name N` \|[^\n]*`"Claude Code"`[^\n]*`Codex`[^\n]*wait/);
    const client = read('tools/cmd/halugraph-client');
    expect(client).toContain(`['hello', 'hello --name "Claude Code"', 'hello --name Codex']`);
  });

  it('the client reference gives the wait timeout per agent and explains the sandbox error', () => {
    const doc = read('tools/doc/halugraph-client.md');
    const perAgent = doc.slice(doc.indexOf('**Waiting, per agent:**'), doc.indexOf('## Connection and project discovery'));
    expect(perAgent).toMatch(/\| Claude Code \|[^\n]*600000/);
    expect(perAgent).toMatch(/\| Codex \|[^\n]*wait --timeout 280[^\n]*Process running with session ID N/);
    expect(perAgent).toMatch(/\| other tools \|[^\n]*--timeout 100/);
    expect(doc).toMatch(/\| exit 2, `cannot reach halugraph from inside the Codex sandbox[^\n]*CODEX_SANDBOX_NETWORK_DISABLED=1[^\n]*trust/);
  });

  it('README.md tells the artist about the launcher, Codex and the trust question', () => {
    const readme = read('README.md');
    expect(readme).toContain('**Start agent**');
    expect(readme).toMatch(/claude\s+# or: codex/);
    expect(readme).toMatch(/trust this\s+folder/);
    expect(readme).toContain('`.codex/`');
  });
});
