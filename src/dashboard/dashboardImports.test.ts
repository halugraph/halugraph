/**
 * *(M7, zip; spec §13.15, plan C18)* What the dashboard takes from the project UI (`src/ui/`): only the theme, the brand
 * (`brand`, `components/Logo`; spec §13.18) and the Download .zip dialog with its words (`cloud/zip/ZipDownloadDialog`, `cloud/zip/text`) — and they stay
 * presentational: nothing they import (transitively, value imports) comes from `src/ui/state/`, the project API client
 * (`src/ui/api/`) or the gateway client of the project page (`src/ui/cloud/client.ts`). A second bundle must not pull in
 * the project UI's stores.
 *
 * Test-only (reads the repository with node:fs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const UI = path.join(REPO, 'src/ui');
const DASH = path.join(REPO, 'src/dashboard');

/** The relative import specifiers of a file; `values` leaves out `import type …` / `export type …`. */
function importsOf(file: string, values: boolean): string[] {
  const src = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  const re = /(?:^|\n)\s*(import|export)\s+(type\s+)?[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  for (const m of src.matchAll(re)) {
    const spec = m[3] ?? m[4] ?? m[5];
    if (!spec || !spec.startsWith('.')) continue;
    if (values && m[2]) continue;
    out.push(spec);
  }
  return out;
}

/** A relative specifier resolved to a source file (`.ts`, `.tsx`, or `index.*`). */
function resolve(from: string, spec: string): string {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  throw new Error(`cannot resolve ${spec} from ${from}`);
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !p.includes(`${path.sep}test${path.sep}`)) out.push(p);
  }
  return out;
}

const rel = (p: string) => path.relative(REPO, p).split(path.sep).join('/');

describe('the dashboard and src/ui (spec §13.15)', () => {
  it('the dashboard imports from src/ui only the theme, the brand and the Download .zip dialog with its words', () => {
    const used = new Set<string>();
    for (const file of sourceFiles(DASH)) {
      for (const spec of importsOf(file, false)) {
        const target = resolve(file, spec);
        if (target.startsWith(UI + path.sep)) used.add(rel(target));
      }
    }
    expect([...used].sort()).toEqual(['src/ui/brand.ts', 'src/ui/cloud/zip/ZipDownloadDialog.tsx', 'src/ui/cloud/zip/text.ts', 'src/ui/components/Logo.tsx', 'src/ui/theme.ts']);
  });

  it('the dialog and its words import nothing from the UI state, the API client or the project page’s gateway client (transitively)', () => {
    const seen = new Set<string>();
    const queue = [path.join(UI, 'cloud/zip/ZipDownloadDialog.tsx'), path.join(UI, 'cloud/zip/text.ts'), path.join(UI, 'components/Logo.tsx')];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of importsOf(file, true)) queue.push(resolve(file, spec));
    }
    const reached = [...seen].map(rel).sort();
    for (const r of reached) {
      expect(r, `${r} is reached from the dialog`).toMatch(/^src\/(shared\/|ui\/(brand\.ts|components\/Logo\.tsx|cloud\/zip\/(ZipDownloadDialog\.tsx|text\.ts))$)/);
    }
    expect(reached).toContain('src/ui/cloud/zip/text.ts');
  });
});
