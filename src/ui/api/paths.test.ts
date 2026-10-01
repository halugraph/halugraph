/**
 * *(M7, spec §13.6 item 1)* No hand-built root-relative URLs: in the cloud the UI lives under
 * `/<login>/<slug>/`, so `/api/…`, `/ws…` and `/preview/…` must come from `api/base.ts` (`appBase`). This test
 * parses every UI source module (test files excluded) and fails on any string literal or template-literal part
 * that starts with `/api`, `/ws` or `/preview`, outside `api/client.ts` and `api/base.ts`. Comments may name
 * the paths.
 *
 * Test-only (reads the repository with node:fs).
 */
import fs from 'node:fs';
import { isTestModule, stringLiterals, uiSourceModules } from '../test/sourceLiterals';

const ALLOWED = new Set(['api/client.ts', 'api/base.ts']);
const BANNED = /^\/(api|ws|preview)(?![A-Za-z0-9_-])/;

/** The literals of `code` a UI module may not contain. */
function bannedLiterals(code: string, fileName = 'x.tsx') {
  return stringLiterals(code, fileName).filter((l) => BANNED.test(l.text));
}

describe('root-relative URLs in the UI', () => {
  it('the detector finds literals and template parts, not comments, regexes or longer words', () => {
    const code = [
      "const a = '/api/project';",
      'const b = `${host}/ws`;',
      'const c = "/preview/latest/";',
      '// a comment about /api/x',
      '/* and /ws here */',
      'const d = /\\/api\\//;',
      "const e = '/apis-are-fine';",
      "const f = '/wsx';",
      'const g = `/preview${x}`;',
      "const h = <a href='/api/x'>t</a>;",
      "const i: string = '/ws/terminal/' + id;",
    ].join('\n');
    expect(bannedLiterals(code).map((h) => h.text)).toEqual(['/api/project', '/ws', '/preview/latest/', '/preview', '/api/x', '/ws/terminal/']);
  });

  it('classifies test helpers', () => {
    expect(isTestModule('state/store.test.ts')).toBe(true);
    expect(isTestModule('test/fixtures.ts')).toBe(true);
    expect(isTestModule('editors/graph/test-attachments.ts')).toBe(true);
    expect(isTestModule('editors/nodetype/testUtils.tsx')).toBe(true);
    expect(isTestModule('tutorial/testing.ts')).toBe(true);
    expect(isTestModule('state/store.ts')).toBe(false);
    expect(isTestModule('terminal/token.ts')).toBe(false);
  });

  it('no UI module outside api/client.ts and api/base.ts spells /api, /ws or /preview', () => {
    const offenders: string[] = [];
    for (const { rel, file } of uiSourceModules()) {
      if (ALLOWED.has(rel)) continue;
      for (const hit of bannedLiterals(fs.readFileSync(file, 'utf8'), file)) offenders.push(`${rel}:${hit.line} ${JSON.stringify(hit.text)}`);
    }
    expect(offenders).toEqual([]);
  });
});
