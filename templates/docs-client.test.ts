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
      const r = spawnSync('python3', [CLIENT, '--root', fakeRoot, ...args], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 3) problems.push(`${file}: exit ${r.status}: ${line}\n    ${String(r.stderr).trim().slice(0, 240)}`);
    }
    expect(problems).toEqual([]);
  });
});
