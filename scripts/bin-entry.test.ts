/**
 * `bin/halugraph.js` must load on old Node so that its version check can speak (spec §5.1, installers): no top-level
 * `await`, no `?.` / `??`, no class fields, no `node:` specifiers. The syntax is checked with esbuild (a dev
 * dependency; TypeScript 7 has no stable JavaScript parser API): the file transformed for `node12.17` (with dynamic
 * `import()` declared supported, as Node 12.17 has it, and class fields declared unsupported) must come out exactly as
 * transformed for `esnext` — any lowering means newer syntax — and top-level `await` is an error there. Then the check
 * itself: a faked old `process.versions.node` gets `nodeTooOldCli`, exit 1; the running Node gets through.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { DESKTOP_TEXT, NODE_MIN_MAJOR, fillText } from '../src/shared/desktop';
import { HALUGRAPH_VERSION } from '../src/shared/version';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO, 'bin', 'halugraph.js');

/** Newer syntax than Node 12.17 understands, or null. */
function newerSyntax(code: string): string | null {
  const common = { format: 'esm' as const, loader: 'js' as const };
  let old: string;
  try {
    old = transformSync(code, { ...common, target: 'node12.17', supported: { 'dynamic-import': true, 'class-field': false, 'class-static-field': false } }).code;
  } catch (err) {
    return (err as Error).message.split('\n').slice(0, 3).join(' ');
  }
  const now = transformSync(code, { ...common, target: 'esnext' }).code;
  return old === now ? null : `lowered for node12.17:\n${old}`;
}

describe('the syntax check itself (controls)', () => {
  it('flags ?., ??, class fields and top-level await; passes import(), import.meta, var / let / arrow functions', () => {
    for (const bad of ['const a = {}; console.log(a?.b);', 'const a = null; console.log(a ?? 1);', 'class A { x = 1 }', 'class A { static y = 2 }', "import 'fs'; await 1;"]) {
      expect(newerSyntax(bad), bad).not.toBeNull();
    }
    expect(newerSyntax("import { a } from 'fs';\nconst x = import('./y.js').then(function (m) { return m; });\nconsole.log(import.meta.url, x, () => 1);\n")).toBeNull();
  });
});

describe('bin/halugraph.js', () => {
  const code = fs.readFileSync(BIN, 'utf8');

  it('has no syntax newer than Node 12.17 and no node: specifiers', () => {
    expect(newerSyntax(code)).toBeNull();
    expect(code).not.toMatch(/from\s+['"]node:/);
    expect(code).not.toMatch(/import\s*\(\s*['"]node:/);
  });

  it('imports nothing of its own (it is copied alone into test folders and installed layouts)', () => {
    const specifiers = [...code.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specifiers).toEqual(['fs', 'path', 'url']);
  });

  it(`the minimum is NODE_MIN_MAJOR (${NODE_MIN_MAJOR}) and the message is nodeTooOldCli`, () => {
    expect(code).toContain(`var NODE_MIN_MAJOR = ${NODE_MIN_MAJOR};`);
    const [before, after] = DESKTOP_TEXT.nodeTooOldCli.split('<v>');
    expect(code).toContain(`console.error('${before}' + nodeVersion + '${after}');`);
  });

  /** Run the launcher with `process.versions.node` faked (a preload), from the sources. */
  function runWith(version: string | null, args: string[]) {
    const preload = version === null ? [] : ['--import', `data:text/javascript,Object.defineProperty(process.versions,"node",{value:${JSON.stringify(version)}})`];
    return spawnSync(process.execPath, [...preload, BIN, ...args], { cwd: REPO, encoding: 'utf8', env: { ...process.env, HALUGRAPH_FROM_SOURCE: '1', HALUGRAPH_NO_UPDATE: '1' }, timeout: 60_000 });
  }

  it('an older Node: nodeTooOldCli on stderr, exit 1, nothing else loaded or printed', () => {
    for (const v of ['20.11.1', '12.17.0', '21.99.99']) {
      const r = runWith(v, ['--version']);
      expect(r.status, v).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe(`${fillText(DESKTOP_TEXT.nodeTooOldCli, { v })}\n`);
    }
  });

  it('Node 22 or newer gets through (the running one, and a faked 22.0.0)', () => {
    for (const v of [null, '22.0.0']) {
      const r = runWith(v, ['--version']);
      expect(r.status, `${v}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe(`halugraph ${HALUGRAPH_VERSION}`);
    }
  });
});
