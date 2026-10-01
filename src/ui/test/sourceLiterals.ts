/**
 * Test helper (never imported by the app): the UI's source modules and the string literals in them, parsed
 * with Vite's parser (oxc: TypeScript + JSX), so comments and regular expressions never count. Used by the
 * guards that read the source: `api/paths.test.ts` (no hand-built `/api`, `/ws`, `/preview` URLs) and
 * `state/storageKeys.test.ts` (every browser storage key has a scope decision).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';

/** Absolute path of `src/ui`. */
export const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Test files and test helpers (never part of the app bundle), by path relative to `src/ui`. */
export function isTestModule(rel: string): boolean {
  const base = rel.split('/').pop() ?? rel;
  return /\.test\.tsx?$/.test(base) || rel.startsWith('test/') || /^test[A-Z_-]/.test(base) || base === 'testing.ts' || base.startsWith('test-');
}

/** Every app module of `src/ui` (`.ts` / `.tsx`, tests excluded): `{ rel, file }`, `rel` with `/`. */
export function uiSourceModules(): { rel: string; file: string }[] {
  const out: { rel: string; file: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name)) {
        const rel = path.relative(UI_ROOT, full).split(path.sep).join('/');
        if (!isTestModule(rel)) out.push({ rel, file: full });
      }
    }
  };
  walk(UI_ROOT);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** Line (1-based) of `offset` in `code`. */
function lineOf(code: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) if (code.charCodeAt(i) === 10) line++;
  return line;
}

/**
 * Every string literal and every template-literal part of `code` (`'a'`, `"b"`, `` `c${x}d` `` → `c`, `d`),
 * JSX attribute strings included, with its line. Throws when the file does not parse.
 */
export function stringLiterals(code: string, fileName = 'x.tsx'): { text: string; line: number }[] {
  const parsed = parseSync(fileName, code, { lang: fileName.endsWith('.tsx') ? 'tsx' : 'ts' });
  if (parsed.errors.length > 0) throw new Error(`${fileName}: cannot parse (${parsed.errors[0].message})`);
  const out: { text: string; line: number }[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const n = node as { type?: unknown; value?: unknown; start?: unknown };
    let text: string | null = null;
    if (n.type === 'Literal' && typeof n.value === 'string') text = n.value;
    else if (n.type === 'TemplateElement' && typeof n.value === 'object' && n.value !== null) {
      const v = n.value as { cooked?: unknown; raw?: unknown };
      text = typeof v.cooked === 'string' ? v.cooked : typeof v.raw === 'string' ? v.raw : null;
    }
    if (text !== null) out.push({ text, line: lineOf(code, typeof n.start === 'number' ? n.start : 0) });
    for (const value of Object.values(node)) if (typeof value === 'object' && value !== null) visit(value);
  };
  visit(parsed.program);
  return out;
}
