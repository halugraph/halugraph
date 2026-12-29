/**
 * Every literal `tools/cmd/halugraph-client …` command line in the template's markdown (AGENTS.md,
 * process/*.md, agents/**) must be accepted by the REAL client's argument parser. The client runs
 * against a temp project where halugraph is not running, so a valid command line ends with exit 3
 * ("halugraph not running") and an invalid one with a usage error.
 *
 * Runs the client with a working python ≥ 3.8 (templates/testPlatform.ts: python3 / python / py -3, probed —
 * on Windows `python3` may be the Microsoft Store stub). Skipped only when there is none.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraphYaml, validateProject, type Diagnostic } from '../src/shared/index';
import { copyDir, findPython, posixShell, sh } from './testPlatform';

// These tests run the real toolchain (Git Bash / bash, node, tsc, vite, python) many times per test: 1–3 s a
// run on a loaded Windows machine, which the default 30 s budget does not cover (seen on real Windows with
// the whole suite running in parallel). They check behaviour, not speed.
vi.setConfig({ testTimeout: 180000, hookTimeout: 60000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');
const CLIENT = path.join(ROOT, 'tools', 'cmd', 'halugraph-client');

/** Placeholders used in the docs → concrete values. */
const SUBSTITUTIONS: Record<string, string> = {
  '<id>': '20260928-180000',
  '<prev>': '20260928-170000',
  '<graph>': 'main',
  '<name>': 'main',
  '<n>': '3',
  '<title>': 'Title',
  '<message>': 'message',
  '<reason>': 'reason',
  '<doing what>': 'working',
  '<what you are doing>': 'working',
};

function markdownFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(ROOT, abs).split(path.sep).join('/');
      if (rel === 'tools') continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith('.md')) out.push(rel);
    }
  };
  walk(ROOT);
  return out.sort();
}

/** The markdown the agent reads that may quote client command lines: `markdownFiles()` plus (M6) the MCP reference. */
function agentDocs(): string[] {
  return markdownFiles().concat(['tools/doc/halugraph-mcp.md']);
}

/** Minimal shell-like splitting (double/single quotes, no escapes needed in our docs). */
function splitArgs(line: string): string[] {
  const args: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const m of line.matchAll(re)) args.push(m[1] ?? m[2] ?? m[3]);
  return args;
}

/** Literal command lines (synopsis lines with NAME / [--flag] / … placeholders are skipped). */
function documentedCommands(): Array<{ file: string; line: string }> {
  const seen = new Set<string>();
  const out: Array<{ file: string; line: string }> = [];
  for (const file of agentDocs()) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const m of text.matchAll(/tools\/cmd\/halugraph-client\s+([^\n`]*)/g)) {
      let line = m[1].split(/\s+\|\s+|\s+&&\s+|\s{2,}#/)[0].trim();
      if (!/^[a-z]/.test(line)) continue;
      if (/\b[A-Z]{2,}\b|…\]|\[--/.test(line)) continue;
      for (const [k, v] of Object.entries(SUBSTITUTIONS)) line = line.split(k).join(v);
      if (seen.has(line)) continue;
      seen.add(line);
      out.push({ file, line });
    }
  }
  return out;
}

const python = findPython();
const available = python !== null && fs.existsSync(CLIENT);

describe.skipIf(!available)('documented client commands parse with the real client', () => {
  let fakeRoot: string;

  beforeAll(() => {
    fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg docs client ✨ '));
    fs.mkdirSync(path.join(fakeRoot, 'util'));
    fs.writeFileSync(path.join(fakeRoot, '.hlg'), 'halugraph: 0.1.0\nname: docs-check\ndescription: ""\nmain: main\n');
  });
  afterAll(() => {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  });

  it('finds a meaningful number of documented commands', () => {
    expect(documentedCommands().length).toBeGreaterThan(30);
  });

  it('every documented command line is accepted (exit 3 = parsed, halugraph not running)', () => {
    const problems: string[] = [];
    const markdown = path.join(fakeRoot, 'reply.md');
    fs.writeFileSync(markdown, '# Reply\n');
    const batch = path.join(fakeRoot, 'batch.json');
    fs.writeFileSync(batch, '[]');
    for (const { file, line } of documentedCommands()) {
      const args = splitArgs(line);
      // `dialog --file` and `edit --file` read the file before talking to the server: point them at a real one.
      if (args[0] === 'dialog' || args[0] === 'edit') {
        const i = args.indexOf('--file');
        if (i >= 0) args[i + 1] = args[0] === 'edit' ? batch : markdown;
      }
      // `ping --wait S` really waits S seconds for halugraph: one attempt is enough to prove it parses.
      if (args[0] === 'ping') {
        const i = args.indexOf('--wait');
        if (i >= 0) args[i + 1] = '0';
      }
      const r = spawnSync(python![0], [...python!.slice(1), CLIENT, '--root', fakeRoot, ...args], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 3) problems.push(`${file}: exit ${r.status}: ${line}\n    ${String(r.stderr).trim().slice(0, 240)}`);
    }
    expect(problems).toEqual([]);
  });
});

/**
 * The documented client command lines as the agent would paste them into its shell: fenced lines with their
 * `\` continuations joined, and inline `…` spans; cut at a pipe / && (what follows is not the client); every
 * `<placeholder>` filled in (an unknown unquoted one is reported, never run — `<x>` is a redirection in a shell).
 */
function shellCommandLines(): Array<{ file: string; line: string }> {
  const values: Record<string, string> = { ...SUBSTITUTIONS, '<file>': 'notes', '<file name>': 'notes.md' };
  const seen = new Set<string>();
  const out: Array<{ file: string; line: string }> = [];
  for (const file of agentDocs()) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\\\n\s*/g, ' ');
    for (const m of text.matchAll(/(?:^|[\s`(])tools\/cmd\/halugraph-client\s+([^\n`]*)/g)) {
      let line = m[1].split(/\s+\|\s+|\s+&&\s+/)[0].trim();
      if (!/^[a-z]/.test(line)) continue;
      if (/\b[A-Z]{2,}\b|…\]|\[--|\(--/.test(line)) continue; // synopsis lines (NAME, [--flag], (--a | --b))
      for (const [k, v] of Object.entries(values)) line = line.split(k).join(v);
      line = line.replace(/--wait \d+/, '--wait 0'); // one attempt proves it parses
      if (seen.has(line)) continue;
      seen.add(line);
      out.push({ file, line });
    }
  }
  return out;
}

describe.skipIf(!available)('documented client commands run verbatim in the agent shell (Git Bash on Windows) through the launcher', () => {
  it('every one reaches the client and ends with exit 3 (parsed; halugraph not running)', () => {
    posixShell(); // throws with a clear message on a Windows without Git Bash
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg docs shell ✨ '));
    try {
      const root = path.join(base, 'my project — 音');
      fs.mkdirSync(path.join(root, 'util'), { recursive: true });
      fs.writeFileSync(path.join(root, '.hlg'), 'halugraph: 0.1.0\nname: docs-check\ndescription: ""\nmain: main\n');
      copyDir(path.join(ROOT, 'tools'), path.join(root, 'tools'));
      const lines = shellCommandLines();
      expect(lines.length).toBeGreaterThan(30);
      const problems: string[] = [];
      const script: string[] = [];
      lines.forEach(({ file, line }, i) => {
        const unknown = line.replace(/"[^"]*"|'[^']*'/g, '""').match(/<[^<>\s][^<>]*>/g); // quoted text is just text
        if (unknown) return problems.push(`${file}: unknown placeholder ${unknown.join(', ')}: ${line}`);
        for (const m of line.matchAll(/--file[ =](\S+)/g)) {
          fs.mkdirSync(path.dirname(path.join(root, m[1])), { recursive: true });
          fs.writeFileSync(path.join(root, m[1]), line.startsWith('edit ') ? '[]' : '# Plan ✨\n');
        }
        // each line runs exactly as written (a trailing `# comment` included), its exit code tagged with its index
        script.push(`{ tools/cmd/halugraph-client ${line}\n} </dev/null >/dev/null 2>&1; echo "@@${i} $?"`);
      });
      const r = sh(root, script.join('\n'), 290000); // ~1 s a line through Git Bash + launcher on Windows
      const codes = new Map([...r.out.matchAll(/^@@(\d+) (\d+)\r?$/gm)].map((m) => [Number(m[1]), Number(m[2])]));
      lines.forEach(({ file, line }, i) => {
        if (codes.has(i) && codes.get(i) !== 3) problems.push(`${file}: exit ${codes.get(i)}: ${line}`);
      });
      expect(problems).toEqual([]);
      expect(codes.size, r.out).toBe(lines.length);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 300000);
});

describe('tools/doc/halugraph-client.md examples match what halugraph really prints', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'tools', 'doc', 'halugraph-client.md'), 'utf8');
  const section = (heading: string) => {
    const start = doc.indexOf(heading);
    expect(start, heading).toBeGreaterThanOrEqual(0);
    const end = doc.indexOf('\n## ', start);
    const next = doc.indexOf('\n### ', start + heading.length);
    return doc.slice(start, Math.min(...[end, next].filter((i) => i >= 0), doc.length));
  };

  it('the `validate` example is exactly the diagnostic the real validator reports for a misspelled type', () => {
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(section('### `validate`'))![1]) as { diagnostics: Diagnostic[] };
    expect(example.diagnostics).toHaveLength(1);
    const shown = example.diagnostics[0];
    // Rebuild the situation the example describes: node osc2 in graph main has the type "audio/oscilator".
    const typo = /unknown type \\?"([^"\\]+)\\?"/.exec(shown.message)?.[1];
    expect(typo).toBe('audio/oscilator');
    const graph = parseGraphYaml(`description: ""\nnodes:\n  - id: ${shown.node}\n    type: ${typo}\n    action: ""\n    inputs: []\n    outputs: []\n`);
    expect(graph.diagnostics).toEqual([]);
    const real = validateProject({ graphs: { [shown.graph!]: graph.value! }, nodeTypes: {}, main: shown.graph }).filter((d) => d.code === 'unknown-type');
    expect(real).toEqual([shown]);
  });

  it('the `ask` row and section list all three results (answered, pending, cancelled)', () => {
    const row = doc.split('\n').find((l) => l.startsWith('| [`ask`]'));
    for (const status of ['answered', 'pending', 'cancelled']) {
      expect(row, status).toContain(`\`${status}\``);
      expect(section('### `ask`')).toContain(`"status": "${status}"`);
    }
  });

  it('`ping --wait` is documented as the way to wait for halugraph (no sleep loops anywhere in the agent docs)', () => {
    expect(section('### `ping`')).toContain('tools/cmd/halugraph-client ping [--wait S]');
    for (const f of agentDocs().concat(['tools/doc/halugraph-client.md', 'tools/README.md'])) {
      const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
      expect(text, f).not.toMatch(/\bsleep \d+/);
    }
  });
});

// Previews are served on their OWN origin (spec §5.3: same host, the next port — 4748 next to the
// default 4747), not on the halugraph UI's origin; all builds of a project share that preview origin.
describe('the template docs describe the preview origin as the server serves it', () => {
  const all = markdownFiles().concat(['tools/doc/halugraph-client.md', 'tools/README.md']).filter((f) => fs.existsSync(path.join(ROOT, f)));
  const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');

  it('no doc or node type says the preview shares its origin with the halugraph UI', () => {
    const nodeTypes: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (/\.ya?ml$/.test(e.name)) nodeTypes.push(rel);
      }
    };
    walk('nodes');
    expect(nodeTypes.length).toBeGreaterThan(50);
    for (const f of [...all, ...nodeTypes, 'process/templates/vite-app/src/hlg-runtime.ts']) {
      expect(read(f), f).not.toMatch(/shares? (its|the) origin with the halugraph UI|same origin as the halugraph UI|\*\*Shared origin\.\*\*|previews share the halugraph origin/i);
    }
  });

  it('absolute preview URLs use the preview port (4748), never the UI port (4747)', () => {
    let seen = 0;
    for (const f of all) {
      const text = read(f);
      expect(text, f).not.toMatch(/127\.0\.0\.1:4747\/preview\//);
      seen += (text.match(/127\.0\.0\.1:4748\/preview\//g) ?? []).length;
    }
    expect(seen).toBeGreaterThanOrEqual(3); // README, and the client reference's previewBaseUrl examples
  });

  it('process/compile.md tells the agent the preview is its own origin, shared by every build → namespaced storage', () => {
    const md = read('process/compile.md');
    expect(md).toMatch(/own origin/i);
    expect(md).toContain('ctx.app.storage');
    expect(md).toMatch(/every build|all builds/i);
  });

  it('the client reference explains that previewUrl is a path on the preview origin (previewBaseUrl)', () => {
    const doc = read('tools/doc/halugraph-client.md');
    expect(doc).toMatch(/previewBaseUrl[\s\S]{0,120}(own origin|another port|preview origin)/i);
  });
});
