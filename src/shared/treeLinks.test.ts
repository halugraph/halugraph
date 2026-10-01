/**
 * treeLinks.ts — the one symlink-escape rule of a fetched / imported tree (M7, spec §13.8, D7), and the linear
 * readers of git's listing output. Paths and targets are BYTE strings (`b('Été')` = the UTF-8 bytes of 'Été').
 */
import { BlobBatchReader, LsTreeLinkReader, MAX_LINK_STEPS, MAX_TREE_LINKS, bytesToByteString, bytesToText, checkTreeLinks, type TreeLink } from './treeLinks';
import { cpuMs, makeRng } from './testHelpers';

/** Text → its UTF-8 bytes as a byte string. */
const b = (text: string): string => bytesToByteString(new TextEncoder().encode(text));
const L = (path: string, target: string): TreeLink => ({ path: b(path), target: b(target) });
/** The refused link paths (as text). */
const bad = (links: TreeLink[], prefix = ''): string[] => {
  const r = checkTreeLinks(links, { prefix: b(prefix) });
  expect(r.refused, 'the tree itself is not refused').toBeNull();
  return r.problems.map((p) => bytesToText(p.path));
};
const reasonOf = (links: TreeLink[], path: string): string | undefined => checkTreeLinks(links).problems.find((p) => p.path === b(path))?.reason;

describe('checkTreeLinks: absolute targets, climbs, chains (the rules of both former checks)', () => {
  it('absolute targets (POSIX, drive, UNC, backslash), empty / NUL targets and climbs above the project are refused; links inside are fine', () => {
    const links = [
      L('ok/inner', '../graphs/main.yml'),
      L('ok/self', '.'),
      L('ok/down', 'a/b/../c'),
      L('ok/dangling', 'not/here'),
      L('abs', '/etc/passwd'),
      L('drive', 'C:\\Users\\x'),
      L('drive2', 'c:x'),
      L('unc', '\\\\srv\\share'),
      L('back', '..\\..\\x'),
      L('k', '../.claude/.credentials.json'),
      L('agents/compiles/build/latest/k', '../../../../../.claude/.credentials.json'),
      L('deep/link', 'sub/../../../x'),
      L('empty', ''),
      L('nul', 'a\0b'),
    ];
    expect(bad(links)).toEqual(['abs', 'agents/compiles/build/latest/k', 'back', 'deep/link', 'drive', 'drive2', 'empty', 'k', 'nul', 'unc']);
    expect(reasonOf(links, 'abs')).toMatch(/absolute/);
    expect(reasonOf(links, 'empty')).toMatch(/empty/);
    expect(reasonOf(links, 'k')).toMatch(/outside the project/);
  });

  it('a target longer than 4095 bytes is refused (Linux cannot create it); 4095 bytes are fine', () => {
    expect(bad([L('ok', 'a/'.repeat(2047) + 'b')])).toEqual([]);
    expect(bad([L('long', 'a/'.repeat(2048))])).toEqual(['long']);
  });

  it('chains are followed: a → . and b → a/a/a/../.. leaves; a loop, and a link through a refused link, are refused', () => {
    expect(bad([L('a', '.'), L('b', 'a/a/a/../..')])).toEqual(['b']);
    expect(bad([L('d', '.'), L('y', 'd/d/d/../../..')])).toEqual(['y']);
    expect(bad([L('sub/up', '..'), L('sub/x', 'up/..')])).toEqual(['sub/x']);
    expect(bad([L('a', 'b'), L('b', 'c'), L('x/y', '../a')])).toEqual([]);
    expect(bad([L('p', 'q/x'), L('q', 'p/x')])).toEqual(['p', 'q']);
    expect(bad([L('a', 'b'), L('b', 'a/x')])).toEqual(['a', 'b']);
    expect(bad([L('up', '..'), L('via', 'up/x')])).toEqual(['up', 'via']);
    expect(bad([L('abs', '/tmp'), L('z/w', '../abs/x')])).toEqual(['abs', 'z/w']);
    expect(reasonOf([L('up', '..'), L('via', 'up/x')], 'via')).toMatch(/through a link/);
    expect(reasonOf([L('p', 'q/x'), L('q', 'p/x')], 'q')).toMatch(/loop|through/);
  });

  it('a chain of more than 40 links is refused; 40 are fine', () => {
    const chain = (n: number): TreeLink[] => Array.from({ length: n }, (_, i) => L(`l${String(i).padStart(3, '0')}`, i === n - 1 ? 'end' : `l${String(i + 1).padStart(3, '0')}`));
    expect(bad(chain(40))).toEqual([]);
    expect(bad(chain(43))).toContain('l000');
  });

  it('links that stay inside the project (the import test tree) pass', () => {
    expect(bad([L('docs/readme', '../README.md'), L('self', '.'), L('deep/a/b/root', '../../..'), L('dangling', 'not/here'), L('sub/up', '..'), L('sub/x', 'up/README.md'), L('dö cs/ä ß', '../README.md')])).toEqual([]);
  });

  it('a nested project: only links inside its folder count; the folder itself (or one above it) being a link is refused; leaving and coming back in is leaving', () => {
    const links = [L('outer-link', '/etc'), L('other/x', '../../..'), L('proj ✨/ok', 'a'), L('proj ✨/esc', '../README.md'), L('proj ✨/sub/up', '../ok')];
    expect(bad(links, 'proj ✨/')).toEqual(['proj ✨/esc']);
    expect(bad([L('proj ✨/round', '../proj ✨/a')], 'proj ✨/')).toEqual(['proj ✨/round']);
    expect(bad([L('proj ✨', 'elsewhere')], 'proj ✨/')).toEqual(['proj ✨']);
    expect(bad([L('a', 'b')], 'a/b/')).toEqual(['a']);
    // the prefix compares like the names: a case variant of the folder is the folder
    expect(bad([L('PROJ ✨/esc', '../x')], 'proj ✨/')).toEqual(['PROJ ✨/esc']);
  });
});

describe('checkTreeLinks: names that differ only in case or Unicode form (round 4, new problem 1)', () => {
  it("the verifier's tree: X → ., x → sub, k → X/X/X/X/X/X/../../../../../../.claude/.credentials.json — refused whichever link sorts first", () => {
    const dir = 'agents/compiles/build/latest/';
    const k = L(`${dir}k`, 'X/X/X/X/X/X/../../../../../../.claude/.credentials.json');
    for (const [first, second] of [
      [L(`${dir}X`, '.'), L(`${dir}x`, 'sub')],
      [L(`${dir}x`, '.'), L(`${dir}X`, 'sub')],
    ]) {
      for (const links of [[first, second, k], [second, first, k], [k, second, first]]) {
        const r = bad(links);
        expect(r).toContain(`${dir}k`);
        expect(r).toEqual(expect.arrayContaining([`${dir}X`, `${dir}x`]));
      }
    }
    expect(reasonOf([L('X', '.'), L('x', 'sub')], 'X')).toMatch(/letter case/);
  });

  it('é as NFC and as NFD (e + U+0301) collide; both links and every link through them are refused', () => {
    const nfc = 'caf\u00e9';
    const nfd = 'cafe\u0301';
    expect(b(nfc)).not.toBe(b(nfd));
    expect(bad([L(nfd, '.'), L(nfc, 'sub'), L('k', `${nfc}/${nfc}/../..`)])).toEqual(['k', nfc, nfd].sort((x, y) => (b(x) < b(y) ? -1 : 1)));
    // one of them alone is an ordinary link, reached by the other spelling (macOS / Windows open it)
    expect(bad([L(nfc, '.'), L('k', `${nfd}/../x`)])).toEqual(['k']);
  });

  it('names that are not UTF-8 keep their identity (bytes) — two that would both decode to U+FFFD collide and are refused', () => {
    const ff = { path: 'a\xff', target: '.' };
    const fe = { path: 'a\xfe', target: 'sub' };
    expect(checkTreeLinks([ff]).problems).toEqual([]);
    expect(checkTreeLinks([ff, fe]).problems.map((p) => p.path)).toEqual(['a\xfe', 'a\xff']);
    // a target reaching the link by its exact bytes
    expect(checkTreeLinks([ff, { path: 'k', target: 'a\xff/../..' }]).problems.map((p) => p.path)).toEqual(['k']);
  });

  it('other case foldings: ß / SS, final sigma, the Kelvin sign, trailing dots and spaces (Windows drops them)', () => {
    for (const [one, two] of [
      ['straße', 'STRASSE'],
      ['ς', 'σ'],
      ['\u212a', 'k'],
      ['name.', 'name'],
      ['name ', 'NAME'],
    ]) {
      expect(bad([L(one, '.'), L(two, 'sub')]), `${one} / ${two}`).toEqual([one, two].sort((x, y) => (b(x) < b(y) ? -1 : 1)));
    }
  });

  it('a name that is a link AND (on a case-insensitive disk) a folder: both are followed — Y → ., X → a/b/c, k → Y/X/../.. leaves through a folder x', () => {
    // lexically Y/X/../.. is "." and through the links it is "a"; a folder named x checked out over the link X
    // (or Windows resolving `..` lexically after following Y) makes it the parent of the project
    expect(bad([L('Y', '.'), L('X', 'a/b/c'), L('k', 'Y/X/../..')])).toEqual(['k']);
  });

  it('a backslash in a target or a link name is refused: Windows splits there, Linux does not — no single reading is safe', () => {
    // Linux: "D\\b" is one folder (depth 1), so D\\b/../.. leaves; split at the backslash, D → p/q would hide it
    expect(bad([L('D', 'p/q'), L('k', 'D\\b/../..')])).toEqual(['k']);
    // Windows: S\\S\\S is S/S/S = the project folder (S → .), so S\\S\\S/.. leaves; one Linux name, it would not
    expect(bad([L('S', '.'), L('k', 'S\\S\\S/..')])).toEqual(['k']);
    expect(reasonOf([L('k', 'a\\b')], 'k')).toMatch(/backslash/);
    expect(bad([L('x\\y', '.')])).toEqual(['x\\y']);
    expect(reasonOf([L('x\\y', '.')], 'x\\y')).toMatch(/name holds a backslash/);
  });

  it('code points HFS+ ignores (zero-width joiners, BOM …) do not hide a link or a collision', () => {
    expect(bad([L('S', '.'), L('k', 'S\u200c/../x')])).toEqual(['k']);
    expect(bad([L('S', '.'), L('S\ufeff', 'sub')])).toEqual(['S', 'S\ufeff']);
  });

  it('Windows aliases in targets: "..." may be "." (trailing dots dropped), a stream / drive name and an 8.3 short name are refused', () => {
    expect(bad([L('k', '.../..')])).toEqual(['k']);
    expect(bad([L('k', 'a/.. /..')])).toEqual(['k']);
    expect(bad([L('k', 'a/.../x')])).toEqual([]);
    expect(bad([L('s', 'x::$DATA')])).toEqual(['s']);
    expect(bad([L('s', 'sub/x:y')])).toEqual(['s']);
    expect(bad([L('g', 'GIT~1/config')])).toEqual(['g']);
    expect(bad([L('g', 'sub/progr~12.txt')])).toEqual(['g']);
    expect(bad([L('ok', 'sub/progra~12.txt')])).toEqual([]); // 9 characters before the dot: no 8.3 name
    expect(bad([L('ok', 'a~b/approx~.txt')])).toEqual([]);
    // a target naming a link with a trailing dot reaches that link (Windows opens "S" for "S.")
    expect(bad([L('S', '.'), L('k', 'S./S./x/../../..')])).toEqual(['k']);
  });
});

describe('checkTreeLinks: bounded work (round 4, new problem 3)', () => {
  /** The verifier's tree: b → 'c/'×790 + '../'×790 (3950 bytes) and n links l_i → b/b/…/b (39 hops). */
  function hostile(n: number): TreeLink[] {
    const links = [L('b', 'c/'.repeat(790) + '../'.repeat(790))];
    for (let i = 0; i < n; i++) links.push(L(`l${i}`, Array.from({ length: 39 }, () => 'b').join('/')));
    return links;
  }

  it('the hostile tree with 200 links is checked in milliseconds, not 38 s (cpuMs, best of 5)', () => {
    const links = hostile(200);
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 5 });
    expect(result).toEqual({ problems: [], refused: null }); // every link stays inside
    expect(ms).toBeLessThan(80); // measured ~9 ms alone, up to ~2.5× in a full parallel run (the former check: 38.8 s)
  });

  it('with 5000 links the step budget ends the check: the whole tree is refused, still within the budget (cpuMs)', () => {
    const links = hostile(5000);
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 3 });
    expect(result.refused).toMatch(/more than 1000000 steps/);
    expect(ms).toBeLessThan(400); // measured ~65 ms alone
  });

  it('a fan-out of links (each link a folder of links) cannot multiply the work: refused or done within the budget (cpuMs)', () => {
    // d0 … d29 each → ".", and k → d0/d1/…/d29 repeated: every component has two alternatives
    const links: TreeLink[] = Array.from({ length: 30 }, (_, i) => L(`d${i}`, '.'));
    for (let i = 0; i < 200; i++) links.push(L(`k${i}`, Array.from({ length: 60 }, (_, j) => `d${j % 30}`).join('/') + '/../x'));
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 3 });
    expect(result.refused !== null || result.problems.some((p) => p.path === 'k0')).toBe(true);
    expect(ms).toBeLessThan(150); // measured ~18 ms alone
  });

  it('more than MAX_TREE_LINKS links → the tree is refused without resolving anything', () => {
    const many = Array.from({ length: MAX_TREE_LINKS + 1 }, (_, i) => ({ path: `l${i}`, target: 'x' }));
    const { ms, result } = cpuMs(() => checkTreeLinks(many), { runs: 3 });
    expect(result.refused).toMatch(/more than 20000 symbolic links/);
    expect(ms).toBeLessThan(5);
    expect(checkTreeLinks(many.slice(0, 3), { maxLinks: 2 }).refused).toMatch(/more than 2/);
    expect(MAX_LINK_STEPS).toBe(1_000_000);
  });
});

/**
 * *(round 5)* Folding a name (`String#normalize`) is quadratic on a run of combining marks: the verifier's 19 999
 * links with distinct 4 040-byte targets of U+0301 / U+0316 took 54 s (a 41 s event-loop stall of the supervisor).
 * A component over 255 bytes is refused before any normalization, and every fold is charged to the step budget.
 */
describe('checkTreeLinks: long components and the cost of folding names (round 5)', () => {
  /** 'a' + U+0301 × n + U+0316 × n + a number: one name of combining marks (canonical reordering is quadratic). */
  const marks = (n: number, i: number): string => 'a' + '́'.repeat(n) + '̖'.repeat(n) + String(i);

  it('a link name or target component over 255 bytes (Linux / macOS NAME_MAX) is refused; 255 bytes are fine — bytes, not characters', () => {
    expect(bad([L('ok', 'a'.repeat(255)), L('d/' + 'n'.repeat(255), '.'), L('ü', 'é'.repeat(127) + 'x')])).toEqual([]); // 'é' × 127 + 'x' = 255 bytes
    expect(bad([L('t', 'a'.repeat(256))])).toEqual(['t']);
    expect(bad([L('t', `sub/${'é'.repeat(128)}/x`)])).toEqual(['t']); // 128 characters, 256 bytes
    expect(bad([L('n'.repeat(256), '.')])).toEqual(['n'.repeat(256)]);
    expect(bad([L(`${'é'.repeat(128)}/k`, 'x')])).toEqual([`${'é'.repeat(128)}/k`]);
    expect(reasonOf([L('t', 'a'.repeat(256))], 't')).toMatch(/target has a part longer than 255 bytes/);
    expect(reasonOf([L('n'.repeat(256), '.')], 'n'.repeat(256))).toMatch(/name has a part longer than 255 bytes/);
  });

  it('before any normalization: the long name or target of the verifier never reaches String#normalize', () => {
    const normalize = vi.spyOn(String.prototype, 'normalize');
    try {
      const r = checkTreeLinks([L('l1', marks(1010, 1)), L(marks(200, 2), '.')]);
      // (sorted by path: 'a…' before 'l1')
      expect(r.problems.map((p) => p.reason)).toEqual([expect.stringMatching(/name has a part longer than 255 bytes/), expect.stringMatching(/target has a part longer than 255 bytes/)]);
      expect(normalize).not.toHaveBeenCalled();
    } finally {
      normalize.mockRestore();
    }
  });

  it('a nested project: a long folder name of the project itself (Windows: 255 UTF-16 units) is no problem; a long name that is not the folder is refused (it might fold to it)', () => {
    const folder = '✨'.repeat(100); // 300 bytes
    expect(bad([L(`${folder}/ok`, 'x'), L('outside/k', '../../x')], `${folder}/`)).toEqual([]);
    expect(bad([L(`${folder}/esc`, '../x')], `${folder}/`)).toEqual([`${folder}/esc`]);
    expect(bad([L(`${'✨'.repeat(99)}✨‌/k`, 'x')], `${folder}/`)).toEqual([`${'✨'.repeat(99)}✨‌/k`]);
  });

  it("the verifier's tree: 19 999 links with distinct 4 040-byte targets of combining marks are refused in milliseconds, not 54 s (cpuMs)", () => {
    expect(reasonOf([L('l1', marks(1010, 1))], 'l1')).toMatch(/longer than 255 bytes/); // (fails fast without the rule)
    const links = Array.from({ length: 19_999 }, (_, i) => L(`l${i}`, marks(1010, i)));
    expect(links[0].target.length).toBe(4042);
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 3 });
    expect(result.problems).toHaveLength(19_999);
    expect(ms).toBeLessThan(300); // measured ~47 ms alone (before: ~2 ms per link, 40 s)
  });

  it('many distinct components of combining marks under 255 bytes: folding is charged to the step budget, the tree refused in milliseconds (cpuMs)', () => {
    // 20 000 links, each target 15 distinct 250-byte components: 300 000 folds of ~13 µs (4 s) without the charge
    const targets = Array.from({ length: 20_000 }, (_, i) => L(`t${i}`, Array.from({ length: 15 }, (_, j) => marks(62, i * 15 + j)).join('/')));
    expect(targets[0].target.split('/')[0].length).toBeLessThanOrEqual(255);
    const t = cpuMs(() => checkTreeLinks(targets), { runs: 3 });
    expect(t.result.refused).toMatch(/more than 1000000 steps/);
    expect(t.ms).toBeLessThan(600); // measured ~117 ms alone, most of it reading the 76 MB of targets once
    // the same for link names: 20 000 links named by distinct 250-byte components
    const names = Array.from({ length: 20_000 }, (_, i) => L(`${marks(62, i)}/${marks(62, i + 20_000)}`, '.'));
    const n = cpuMs(() => checkTreeLinks(names), { runs: 3 });
    expect(n.result.refused).toMatch(/more than 1000000 steps/);
    expect(n.ms).toBeLessThan(400); // measured ~60 ms alone
  });

  it('a fold that needs Unicode normalization is charged by its length: a small budget refuses a tree of long names that a large one accepts', () => {
    // 'é' × 100 = 200 bytes: not ASCII, so normalized (and charged ~200 steps per fold)
    const links = Array.from({ length: 10 }, (_, i) => L(`${'é'.repeat(100)}${i}`, `${'ü'.repeat(100)}${i}`));
    expect(checkTreeLinks(links, { maxSteps: 3000 }).refused).toMatch(/more than 3000 steps/); // 20 folds × ~200
    expect(checkTreeLinks(links, { maxSteps: 10_000 })).toEqual({ problems: [], refused: null });
  });

  it('(round 6) an ASCII fold (toUpperCase, linear) is charged one step per 8 bytes, not its length: the same tree in ASCII passes the small budget', () => {
    const ascii = Array.from({ length: 10 }, (_, i) => L(`${'n'.repeat(200)}${i}`, `${'t'.repeat(200)}${i}`));
    expect(checkTreeLinks(ascii, { maxSteps: 3000 })).toEqual({ problems: [], refused: null }); // 20 folds × 26
    // … yet charged: a budget below the folds alone still refuses it
    expect(checkTreeLinks(ascii, { maxSteps: 400 }).refused).toMatch(/more than 400 steps/);
  });

  it('(round 6) many distinct 250-byte ASCII components still exhaust the budget as fast as combining marks do (cpuMs)', () => {
    // 20 000 links, each target 16 distinct 250-byte ASCII components: 320 000 folds, 80 MB
    const links = Array.from({ length: 20_000 }, (_, i) => L(`a${i}`, Array.from({ length: 16 }, (_, j) => `${i}-${j}-`.padEnd(250, 'q')).join('/')));
    expect(links[0].target.length).toBeLessThanOrEqual(4095);
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 3 });
    expect(result.refused).toMatch(/more than 1000000 steps/);
    expect(ms).toBeLessThan(600); // measured ~117 ms alone; the per-8-byte charge itself is pinned by the step-count test above
  });
});

/**
 * *(round 6)* Round 5 charged every fold its length, so ordinary large trees of ASCII names ran out of the step budget
 * (the verifier's 20 000 links of 50-character names, 5 000 links of 200-byte names) — round 4 had accepted them.
 */
describe('checkTreeLinks: large benign trees are accepted, quickly (round 6)', () => {
  /** n links `<prefix>assets/linked/<stem>.png` → `../../shared/images/<stem>.png`, each stem distinct, `len` bytes. */
  const benign = (n: number, len: number, prefix = ''): TreeLink[] =>
    Array.from({ length: n }, (_, i) => {
      const stem = `f${i}-`.padEnd(len, 'x');
      return L(`${prefix}assets/linked/${stem}.png`, `../../shared/images/${stem}.png`);
    });

  it("the verifier's tree: 20 000 links with distinct 50-character ASCII names pass (cpuMs)", () => {
    const links = benign(20_000, 50);
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 3 });
    expect(result).toEqual({ problems: [], refused: null });
    expect(ms).toBeLessThan(400); // measured ~75 ms alone, ~190 ms in a full parallel run
    // with room to spare: a third of the budget is enough (it takes ~240 000 steps)
    expect(checkTreeLinks(links, { maxSteps: MAX_LINK_STEPS / 3 })).toEqual({ problems: [], refused: null });
  });

  it('5 000 links with distinct 200-byte ASCII names pass, also in a nested project (cpuMs)', () => {
    const links = benign(5_000, 200);
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 3 });
    expect(result).toEqual({ problems: [], refused: null });
    expect(ms).toBeLessThan(150); // measured ~21 ms alone
    const nested = benign(5_000, 200, 'apps/proj ✨/');
    expect(checkTreeLinks(nested, { prefix: b('apps/proj ✨/') })).toEqual({ problems: [], refused: null });
  });

  it('20 000 links with distinct ASCII names of 250 bytes (the longest part) pass (cpuMs)', () => {
    const links = benign(20_000, 246); // 246 + '.png' = 250 bytes
    const { ms, result } = cpuMs(() => checkTreeLinks(links), { runs: 2 });
    expect(result).toEqual({ problems: [], refused: null }); // ~740 000 steps
    expect(ms).toBeLessThan(500); // measured ~105 ms alone
  });
});

/**
 * A reference resolver: plain strings, no memo, every alternative by depth-first search (exponential — small
 * trees only). The rule of the module header, written the slow obvious way.
 */
function referenceBad(links: TreeLink[]): Set<string> {
  const fold = (s: string): string => {
    const t = bytesToText(s).replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, '');
    return t.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC').replace(/[. ]+$/, '');
  };
  const key = (parts: string[]): string => parts.map(fold).join('/');
  const byKey = new Map<string, TreeLink[]>();
  for (const l of links) {
    const k = key(l.path.split('/').filter(Boolean));
    byKey.set(k, [...(byKey.get(k) ?? []), l]);
  }
  const out = new Set<string>();
  const leaves = (l: TreeLink, visiting: TreeLink[]): boolean => {
    if ((byKey.get(key(l.path.split('/').filter(Boolean))) ?? []).length > 1) return true;
    const t = l.target;
    if (t === '' || t.includes('\0') || t.length > 4095 || /^(?:\/|[A-Za-z]:)/.test(t) || t.includes('\\') || l.path.includes('\\')) return true;
    const parts = t.split('/');
    if (parts.some((p) => p.includes(':') || (/^[^.~/]{1,7}~[1-9][0-9]{0,5}(?:\.[^./]{1,3})?$/.test(p) && p.split('.')[0].length <= 8))) return true;
    if (visiting.includes(l) || visiting.length > 40) return true;
    const walk = (stack: string[], i: number): boolean => {
      if (i === parts.length) return false;
      const part = parts[i];
      if (part === '' || part === '.') return walk(stack, i + 1);
      const pop = (): boolean => (stack.length === 0 ? true : walk(stack.slice(0, -1), i + 1));
      if (part === '..') return pop();
      const push = (): boolean => {
        const at = [...stack, part];
        if (walk(at, i + 1)) return true;
        for (const target of byKey.get(key(at)) ?? []) {
          if (leaves(target, [...visiting, l])) return true;
          // where the link leads: every end of its own walk
          for (const end of ends(target)) if (walk(end, i + 1)) return true;
        }
        return false;
      };
      if (/^[. ]+$/.test(part)) return walk(stack, i + 1) || pop() || push();
      return push();
    };
    return walk(l.path.split('/').filter(Boolean).slice(0, -1), 0);
  };
  /** Every folder (as parts) a link's target may end in (the link is known not to leave). */
  const ends = (l: TreeLink): string[][] => {
    const parts = l.target.split('/');
    const res: string[][] = [];
    const walk = (stack: string[], i: number, depth: number): void => {
      if (depth > 40) return;
      if (i === parts.length) {
        res.push(stack);
        return;
      }
      const part = parts[i];
      if (part === '' || part === '.') return walk(stack, i + 1, depth);
      if (part === '..') return walk(stack.slice(0, -1), i + 1, depth);
      const at = [...stack, part];
      walk(at, i + 1, depth);
      for (const t of byKey.get(key(at)) ?? []) for (const end of ends(t)) walk(end, i + 1, depth + 1);
      if (/^[. ]+$/.test(part)) {
        walk(stack, i + 1, depth);
        walk(stack.slice(0, -1), i + 1, depth);
      }
    };
    walk(l.path.split('/').filter(Boolean).slice(0, -1), 0, 0);
    return res;
  };
  for (const l of links) if (leaves(l, [])) out.add(bytesToText(l.path));
  return out;
}

describe('checkTreeLinks: seeded property tests', () => {
  it('seeded fuzz: never throws, and every lexically escaping target is caught', () => {
    const rng = makeRng(0x5ec1);
    const parts = ['a', 'b', '..', '.', '', 'A', 'x', '...'];
    for (let i = 0; i < 2000; i++) {
      const links = Array.from({ length: 1 + rng.int(5) }, (_, j) => L(['a', 'b', 'x', `n${j}`][rng.int(4)] + (rng.chance(0.3) ? '/x' : ''), Array.from({ length: 1 + rng.int(6) }, () => rng.pick(parts)).join(rng.chance(0.2) ? '\\' : '/')));
      let refused: string[];
      try {
        refused = checkTreeLinks(links).problems.map((p) => p.path);
      } catch (err) {
        throw new Error(`seed 0x5ec1 case ${i} ${JSON.stringify(links)} threw: ${(err as Error).message}`);
      }
      for (const l of links) {
        let depth = l.path.split('/').length - 1;
        let escapes = false;
        for (const p of l.target.split(/[\\/]+/)) {
          if (p === '..') depth--;
          else if (p !== '' && p !== '.') depth++;
          if (depth < 0) escapes = true;
        }
        if (escapes) expect(refused, `seed 0x5ec1 case ${i}: ${JSON.stringify(links)}`).toContain(l.path);
      }
    }
  });

  it('seeded: the same verdicts as a slow reference resolver (every alternative, no memo) on small trees', () => {
    const seed = 0x7a11;
    const rng = makeRng(seed);
    const names = ['a', 'A', 'b', 'é', 'e\u0301', 'x', 'a\u200d', 'b\\x'];
    const parts = ['a', 'A', 'b', 'é', 'e\u0301', 'x', '..', '.', '...', 'a\u200d', 'b\\x'];
    for (let i = 0; i < 1500; i++) {
      const links: TreeLink[] = [];
      for (let j = 0, n = 1 + rng.int(4); j < n; j++) {
        const path = [rng.pick(names), ...(rng.chance(0.3) ? [rng.pick(names)] : [])].join('/');
        links.push(L(path, Array.from({ length: 1 + rng.int(5) }, () => rng.pick(parts)).join('/')));
      }
      const unique = [...new Map(links.map((l) => [l.path, l])).values()];
      const got = new Set(checkTreeLinks(unique).problems.map((p) => bytesToText(p.path)));
      const want = referenceBad(unique);
      expect([...got].sort(), `seed ${seed} case ${i}: ${JSON.stringify(unique.map((l) => [bytesToText(l.path), bytesToText(l.target)]))}`).toEqual([...want].sort());
    }
  });
});

describe('LsTreeLinkReader / BlobBatchReader: git output in chunks of any size', () => {
  const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const OID = (n: number): string => n.toString(16).padStart(40, '0');
  function lsTree(records: { mode: string; type: string; oid: string; path: string }[]): Uint8Array {
    return enc(records.map((r) => `${r.mode} ${r.type} ${r.oid}\t${r.path}\0`).join(''));
  }
  function chunked(bytes: Uint8Array, seed: number): Uint8Array[] {
    const rng = makeRng(seed);
    const out: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; ) {
      const n = 1 + rng.int(rng.chance(0.5) ? 7 : 5000);
      out.push(bytes.subarray(i, i + n));
      i += n;
    }
    return out;
  }

  it('keeps only links (mode 120000), with byte paths (newline, tab, invalid UTF-8, a 30 KB link name; a 1 MB name that is no link skipped), whatever the chunking (seeded)', () => {
    const records = [
      { mode: '100644', type: 'blob', oid: OID(1), path: 'plain.txt' },
      { mode: '120000', type: 'blob', oid: OID(2), path: b('dir ✨/lnk') },
      { mode: '040000', type: 'tree', oid: OID(3), path: 'never-recursive' },
      { mode: '120000', type: 'blob', oid: OID(4), path: 'nl\nname\ttab' },
      { mode: '160000', type: 'commit', oid: OID(5), path: 'submodule' },
      { mode: '120000', type: 'blob', oid: OID(6), path: 'bad\xff\xfe' },
      { mode: '100644', type: 'blob', oid: OID(7), path: 'x'.repeat(1 << 20) },
      { mode: '120000', type: 'blob', oid: OID(8), path: 'y'.repeat(30_000) },
    ];
    const bytes = lsTree(records);
    for (const seed of [1, 2, 3]) {
      const r = new LsTreeLinkReader();
      for (const c of chunked(bytes, seed)) expect(r.push(c)).toBe(true);
      r.end();
      expect(r.links, `seed ${seed}`).toEqual(records.filter((x) => x.mode === '120000').map((x) => ({ oid: x.oid, path: x.path })));
    }
  });

  it('stops after more than maxLinks links, a link name over the limit, or too many name bytes in all — the tree refused; malformed or unfinished output throws', () => {
    const r = new LsTreeLinkReader(2);
    expect(r.push(lsTree([1, 2, 3, 4].map((n) => ({ mode: '120000', type: 'blob', oid: OID(n), path: `l${n}` }))))).toBe(false);
    expect(r.refused).toBe('the tree has more than 2 symbolic links');
    expect(r.links).toHaveLength(2);
    const long = new LsTreeLinkReader(10, 100);
    // a long name that is no link is fine (skipped, never held); a link's is not
    expect(long.push(lsTree([{ mode: '100644', type: 'blob', oid: OID(1), path: 'x'.repeat(1 << 20) }]))).toBe(true);
    expect(long.push(lsTree([{ mode: '120000', type: 'blob', oid: OID(2), path: 'y'.repeat(101) }]))).toBe(false);
    expect(long.refused).toMatch(/name is longer than 100 bytes/);
    const huge = new LsTreeLinkReader(10, 100);
    for (const c of chunked(lsTree([{ mode: '120000', type: 'blob', oid: OID(3), path: 'z'.repeat(1 << 20) }]), 9)) if (!huge.push(c)) break;
    expect(huge.refused).toMatch(/longer than 100 bytes/);
    const total = new LsTreeLinkReader(10, 100, 250);
    expect(total.push(lsTree([1, 2, 3].map((n) => ({ mode: '120000', type: 'blob', oid: OID(n), path: 'n'.repeat(100) }))))).toBe(false);
    expect(total.refused).toMatch(/longer than 250 bytes together/);
    expect(() => new LsTreeLinkReader().push(enc('120000 blob nothex\tx\0'))).toThrow();
    expect(() => new LsTreeLinkReader().push(enc('120000 blob\0'))).toThrow();
    const open = new LsTreeLinkReader();
    open.push(enc(`120000 blob ${OID(1)}\tunfinished`));
    expect(() => open.end()).toThrow();
  });

  it('cat-file --batch: the first 4096 bytes of each blob (a 2 MB blob is skipped, not held), whatever the chunking (seeded)', () => {
    const blobs = [
      [OID(1), '../x'],
      [OID(2), ''],
      [OID(3), 'z'.repeat(2 << 20)],
      [OID(4), 'nl\nin\ntarget\xff'],
    ] as const;
    const bytes = enc(blobs.map(([oid, c]) => `${oid} blob ${c.length}\n${c}\n`).join(''));
    for (const seed of [4, 5, 6]) {
      const r = new BlobBatchReader();
      for (const c of chunked(bytes, seed)) r.push(c);
      r.end();
      expect(r.blobs.get(OID(1))).toBe('../x');
      expect(r.blobs.get(OID(2))).toBe('');
      expect(r.blobs.get(OID(3))).toBe('z'.repeat(4096));
      expect(r.blobs.get(OID(4))).toBe('nl\nin\ntarget\xff');
    }
  });

  it('a listener gets every object whole, in order, as it streams (seeded chunking)', () => {
    const blobs = [
      [OID(1), 'abc'],
      [OID(2), ''],
      [OID(3), 'q'.repeat(10_000)],
    ] as const;
    const bytes = enc(blobs.map(([oid, c]) => `${oid} blob ${c.length}\n${c}\n`).join(''));
    for (const seed of [7, 8]) {
      const seen: [string, number, string][] = [];
      const r = new BlobBatchReader(0, {
        start: (oid, size) => seen.push([oid, size, '']),
        data: (piece) => (seen[seen.length - 1][2] += bytesToByteString(piece)),
        end: () => seen.push(['end', 0, '']),
      });
      for (const c of chunked(bytes, seed)) r.push(c);
      r.end();
      expect(seen, `seed ${seed}`).toEqual(blobs.flatMap(([oid, c]) => [[oid, c.length, c], ['end', 0, '']]));
      expect(r.blobs.get(OID(3))).toBe('');
    }
  });

  it('cat-file --batch: missing objects, other types and malformed or unfinished output throw', () => {
    expect(() => new BlobBatchReader().push(enc(`${OID(1)} missing\n`))).toThrow(/missing/);
    expect(() => new BlobBatchReader().push(enc(`${OID(1)} tree 3\nabc\n`))).toThrow();
    expect(() => new BlobBatchReader().push(enc(`${OID(1)} blob 3\nabcX`))).toThrow();
    expect(() => new BlobBatchReader().push(enc('x'.repeat(600)))).toThrow();
    const open = new BlobBatchReader();
    open.push(enc(`${OID(1)} blob 10\nabc`));
    expect(() => open.end()).toThrow();
  });

  it('a 32 MB name in 64 KB chunks is read in linear time and not held (cpuMs) — the former readers copied it per chunk', () => {
    const head = enc(`100644 blob ${OID(1)}\t`);
    const body = new Uint8Array(64 * 1024).fill(0x61);
    const tail = lsTree([{ mode: '120000', type: 'blob', oid: OID(2), path: 'l' }]);
    const { ms, result } = cpuMs(
      () => {
        const r = new LsTreeLinkReader();
        r.push(head);
        for (let i = 0; i < 512; i++) r.push(body);
        r.push(Uint8Array.of(0));
        r.push(tail);
        r.end();
        return r.links;
      },
      { runs: 3 },
    );
    expect(result).toEqual([{ oid: OID(2), path: 'l' }]);
    expect(ms).toBeLessThan(60); // measured ~8 ms alone
  });

  it('a 64 MB blob is read in linear time (cpuMs)', () => {
    const header = enc(`${OID(9)} blob ${64 << 20}\n`);
    const body = new Uint8Array(64 * 1024).fill(0x61);
    const { ms } = cpuMs(
      () => {
        const r = new BlobBatchReader();
        r.push(header);
        for (let i = 0; i < 1024; i++) r.push(body);
        r.push(enc('\n'));
        r.end();
        return r.blobs.get(OID(9))!.length;
      },
      { runs: 3 },
    );
    expect(ms).toBeLessThan(5); // measured ~0.2 ms
  });
});
