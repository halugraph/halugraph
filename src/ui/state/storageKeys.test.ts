/**
 * *(M7, spec §13.6 item 2)* Every browser storage key in `src/ui` (and the two it shares with the dashboard) has a scope decision. One origin holds many
 * users and projects in the cloud, so a new key must be classified in `STORAGE_KEY_SCOPES`
 * (`state/storageScope.ts`) — project, user or browser — before it ships, and a project / user key must be read
 * and written through `scopedKey`. The keys are found by parsing every UI module (plus `index.html`) for
 * `halugraph.<name>` literals.
 *
 * Test-only (reads the repository with node:fs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { UI_ROOT, stringLiterals, uiSourceModules } from '../test/sourceLiterals';
import { SCOPES_INDEX_KEY, STORAGE_KEY_SCOPES } from './storageScope';

const KEY_RE = /^halugraph\.[A-Za-z0-9_.-]+$/;
/** Literals that look like keys but are not: *(halugraph AI)* the site's name in texts when the page has no host. */
const NOT_KEYS = new Set(['halugraph.com']);

/** `key → modules that spell it`. */
function keysInSource(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const add = (key: string, rel: string) => found.set(key, [...new Set([...(found.get(key) ?? []), rel])]);
  for (const { rel, file } of uiSourceModules()) {
    if (rel === 'state/storageScope.ts') continue; // the decision table itself
    for (const lit of stringLiterals(fs.readFileSync(file, 'utf8'), file)) if (KEY_RE.test(lit.text) && !NOT_KEYS.has(lit.text)) add(lit.text, rel);
  }
  // the switches the editor shares with the dashboard
  for (const rel of ['../shared/phoneLayout.ts', '../shared/pageZoom.ts']) {
    const file = path.join(UI_ROOT, rel);
    for (const lit of stringLiterals(fs.readFileSync(file, 'utf8'), file)) if (KEY_RE.test(lit.text)) add(lit.text, rel);
  }
  const html = fs.readFileSync(path.join(UI_ROOT, 'index.html'), 'utf8');
  for (const m of html.matchAll(/['"](halugraph\.[A-Za-z0-9_.-]+)['"]/g)) add(m[1], 'index.html');
  return found;
}

describe('browser storage keys (spec §13.6 item 2)', () => {
  const found = keysInSource();

  it('finds the keys at all (the scan works)', () => {
    expect(found.get('halugraph.layout.v1')).toEqual(['layout/persistence.ts', 'state/view.ts']);
    expect(found.get('halugraph.theme')).toEqual(expect.arrayContaining(['state/ui.ts', 'index.html']));
  });

  it('every key in src/ui has a scope decision', () => {
    const undecided = [...found.keys()].filter((k) => !Object.hasOwn(STORAGE_KEY_SCOPES, k));
    expect(undecided, 'add these to STORAGE_KEY_SCOPES (state/storageScope.ts) and to spec §13.6 if not per browser').toEqual([]);
  });

  it('every decision names a key the UI still uses', () => {
    // the scope index is written by storageScope.ts itself
    const stale = Object.keys(STORAGE_KEY_SCOPES).filter((k) => !found.has(k) && k !== SCOPES_INDEX_KEY);
    expect(stale).toEqual([]);
  });

  it('modules with a project or user key read and write storage only through scopedKey', () => {
    const unscoped: string[] = [];
    for (const [key, modules] of found) {
      if ((STORAGE_KEY_SCOPES[key] ?? 'browser') === 'browser') continue;
      for (const rel of modules) {
        if (rel === 'index.html') {
          unscoped.push(`${key} in index.html (the inline script cannot scope)`);
          continue;
        }
        const code = fs.readFileSync(path.join(UI_ROOT, rel), 'utf8');
        const calls = [...code.matchAll(/\.(?:getItem|setItem|removeItem)\(\s*([^\s,)][^,)]*)/g)];
        if (calls.length === 0) unscoped.push(`${key} in ${rel}: no storage call found (the check cannot see it)`);
        for (const c of calls) if (!c[1].startsWith('scopedKey(')) unscoped.push(`${key} in ${rel}: ${c[0]}`);
      }
    }
    expect(unscoped).toEqual([]);
  });

  it('no storage access with a literal key outside the halugraph namespace', () => {
    const odd: string[] = [];
    for (const { rel, file } of uiSourceModules()) {
      const code = fs.readFileSync(file, 'utf8');
      for (const m of code.matchAll(/\b(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)\(\s*(['"`])([^'"`]*)\1/g)) {
        if (!KEY_RE.test(m[2])) odd.push(`${rel}: ${m[2]}`);
      }
    }
    expect(odd).toEqual([]);
  });
});
