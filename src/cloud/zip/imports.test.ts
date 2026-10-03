import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const skip = process.platform === 'win32';
const SRC = path.resolve(__dirname, '..', '..');
const ZIP = path.join(SRC, 'cloud', 'zip');

/** Every .ts / .tsx / .mjs / .js file below `dir`. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) {
      if (d.name !== 'node_modules') out.push(...sources(p));
    } else if (/\.(?:tsx?|m?js)$/.test(d.name)) out.push(p);
  }
  return out;
}

const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;

/** The files a module imports (relative specifiers, resolved without an extension). */
function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(SPEC)) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    out.push(path.resolve(path.dirname(file), spec).replace(/\.(?:tsx?|m?js)$/, ''));
  }
  return out;
}

/** Modules (tests left out: a test may use the reader as an oracle; the shipped code is what matters) importing a `bad` target. */
function offenders(dirs: string[], bad: (target: string) => boolean): string[] {
  const out: string[] = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const f of sources(d)) {
      if (/\.test\.[cm]?[jt]sx?$/.test(f)) continue;
      for (const t of importsOf(f)) if (bad(t)) out.push(`${f} → ${t}`);
    }
  }
  return out;
}

describe.skipIf(skip)('who may import the zip codec (spec §13.15, D25) — cloud mode is Linux-only (spec §13)', () => {
  it('the scan sees imports (it finds the codec\'s own)', () => {
    expect(importsOf(path.join(ZIP, 'read.ts'))).toContain(path.join(ZIP, 'names'));
    expect(offenders([ZIP], (t) => t === path.join(ZIP, 'names')).length).toBeGreaterThan(0);
  });

  it('the scan sees static, dynamic, type-only and require imports', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg zip imports-'));
    try {
      const gw = path.join(tmp, 'gateway');
      fs.mkdirSync(gw);
      fs.writeFileSync(path.join(gw, 'a.ts'), "import { openZip } from '../zip/read';\n");
      fs.writeFileSync(path.join(gw, 'b.ts'), "const m = await import('../zip/extract.ts');\n");
      fs.writeFileSync(path.join(gw, 'c.ts'), "import type { X } from \"../zip/read\";\nconst r = require('../zip/read.js');\n");
      fs.writeFileSync(path.join(gw, 'd.ts'), "import '../zip/read';\n");
      const zip = path.join(tmp, 'zip');
      const found = offenders([gw], (t) => t === path.join(zip, 'read') || t === path.join(zip, 'extract'));
      expect(found.length).toBe(5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('no module under src/cloud/gateway/ or src/cloud/auth/ (tests aside) imports read.ts or extract.ts: the gateway never parses a .zip', () => {
    const readers = [path.join(ZIP, 'read'), path.join(ZIP, 'extract')];
    expect(offenders([path.join(SRC, 'cloud', 'gateway'), path.join(SRC, 'cloud', 'auth')], (t) => readers.includes(t))).toEqual([]);
  });

  it('no module under src/server/, src/ui/, src/dashboard/ or src/shared/ (tests aside) imports src/cloud/zip/', () => {
    const dirs = ['server', 'ui', 'dashboard', 'shared'].map((d) => path.join(SRC, d));
    expect(offenders(dirs, (t) => t === ZIP || t.startsWith(ZIP + path.sep))).toEqual([]);
  });
});
