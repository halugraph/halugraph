/**
 * Every literal `tools/cmd/vibegraph-client …` command line in the template's markdown (AGENTS.md,
 * process/*.md, agents/**) must be accepted by the REAL client's argument parser. The client runs
 * against a temp project where vibegraph is not running, so a valid command line ends with exit 3
 * ("vibegraph not running") and an invalid one with a usage error.
 *
 * Skipped when python3 or the client (owned by the client engineer) is not available.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraphYaml, validateProject, type Diagnostic } from '../src/shared/index';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'project');
const CLIENT = path.join(ROOT, 'tools', 'cmd', 'vibegraph-client');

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
  for (const file of markdownFiles()) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const m of text.matchAll(/tools\/cmd\/vibegraph-client\s+([^\n`]*)/g)) {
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

const python = spawnSync('python3', ['--version']);
const available = python.status === 0 && fs.existsSync(CLIENT);

describe.skipIf(!available)('documented client commands parse with the real client', () => {
  let fakeRoot: string;

  beforeAll(() => {
    fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vg docs client ✨ '));
    fs.mkdirSync(path.join(fakeRoot, 'util'));
    fs.writeFileSync(path.join(fakeRoot, '.vg'), 'vibegraph: 0.1.0\nname: docs-check\ndescription: ""\nmain: main\n');
  });
  afterAll(() => {
    fs.rmSync(fakeRoot, { recursive: true, force: true });
  });

  it('finds a meaningful number of documented commands', () => {
    expect(documentedCommands().length).toBeGreaterThan(30);
  });

  it('every documented command line is accepted (exit 3 = parsed, vibegraph not running)', () => {
    const problems: string[] = [];
    const markdown = path.join(fakeRoot, 'reply.md');
    fs.writeFileSync(markdown, '# Reply\n');
    for (const { file, line } of documentedCommands()) {
      const args = splitArgs(line);
      // `dialog --file` reads the file before talking to the server: point it at a real one.
      if (args[0] === 'dialog') {
        const i = args.indexOf('--file');
        if (i >= 0) args[i + 1] = markdown;
      }
      // `ping --wait S` really waits S seconds for vibegraph: one attempt is enough to prove it parses.
      if (args[0] === 'ping') {
        const i = args.indexOf('--wait');
        if (i >= 0) args[i + 1] = '0';
      }
      const r = spawnSync('python3', [CLIENT, '--root', fakeRoot, ...args], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 3) problems.push(`${file}: exit ${r.status}: ${line}\n    ${String(r.stderr).trim().slice(0, 240)}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('tools/doc/vibegraph-client.md examples match what vibegraph really prints', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'tools', 'doc', 'vibegraph-client.md'), 'utf8');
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

  it('`ping --wait` is documented as the way to wait for vibegraph (no sleep loops anywhere in the agent docs)', () => {
    expect(section('### `ping`')).toContain('tools/cmd/vibegraph-client ping [--wait S]');
    for (const f of markdownFiles().concat(['tools/doc/vibegraph-client.md', 'tools/README.md'])) {
      const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
      expect(text, f).not.toMatch(/\bsleep \d+/);
    }
  });
});

// Previews are served on their OWN origin (spec §5.3: same host, the next port — 4748 next to the
// default 4747), not on the vibegraph UI's origin; all builds of a project share that preview origin.
describe('the template docs describe the preview origin as the server serves it', () => {
  const all = markdownFiles().concat(['tools/doc/vibegraph-client.md', 'tools/README.md']).filter((f) => fs.existsSync(path.join(ROOT, f)));
  const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');

  it('no doc or node type says the preview shares its origin with the vibegraph UI', () => {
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
    for (const f of [...all, ...nodeTypes, 'process/templates/vite-app/src/vg-runtime.ts']) {
      expect(read(f), f).not.toMatch(/shares? (its|the) origin with the vibegraph UI|same origin as the vibegraph UI|\*\*Shared origin\.\*\*|previews share the vibegraph origin/i);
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
    const doc = read('tools/doc/vibegraph-client.md');
    expect(doc).toMatch(/previewBaseUrl[\s\S]{0,120}(own origin|another port|preview origin)/i);
  });
});
