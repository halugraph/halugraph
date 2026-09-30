import { nonPortableNameProblem } from '../../shared/names';
import { caseCollision, nameTakenProblem, portableNameProblem } from './names';

describe('portableNameProblem (names Windows cannot store: refused at create / rename on every platform, spec §10)', () => {
  it.each([
    ['con', '“con” is a reserved device name on Windows'],
    ['Aux.v2', '“Aux.v2” is a reserved device name on Windows'],
    ['synth/NUL', '“NUL” is a reserved device name on Windows'],
    ['com0', '“com0” is a reserved device name on Windows'],
    ['lpt9/x', '“lpt9” is a reserved device name on Windows'],
    ['end.', '“end.” ends with a dot, which Windows drops'],
    ['a./b', '“a.” ends with a dot, which Windows drops'],
  ])('%j → artist-facing message built from the shared rule', (name, head) => {
    const msg = portableNameProblem(name);
    expect(msg).toBe(`${head} — pick another name, so the project also opens there.`);
    expect(nonPortableNameProblem(name)).not.toBeNull(); // the same rule as the server's save
  });

  it.each(['console', 'com10', 'lpt', 'connect/x', 'aux_bus', 'v1.2', 'main', 'synth/voice'])('%j is portable', (name) => {
    expect(portableNameProblem(name)).toBeNull();
  });
});

describe('caseCollision (mirrors the server: one file on case-insensitive file systems)', () => {
  it.each([
    ['main', ['Main'], { kind: 'name', existing: 'Main', given: 'main' }],
    ['synth/pad', ['Synth/voice'], { kind: 'folder', existing: 'Synth', given: 'synth' }],
    ['a/B/c', ['a/b/d'], { kind: 'folder', existing: 'a/b', given: 'a/B' }],
    ['Synth/pad', ['Synth/voice'], null],
    ['main', ['main'], null], // exact matches are the caller's business
    ['synth', ['Synth/voice'], null], // a graph next to a folder of that name is fine (synth.yml vs synth/)
    ['x', [], null],
  ] as const)('%s vs %j', (name, existing, out) => {
    expect(caseCollision(name, existing)).toEqual(out);
  });

  it('ignores the names in `ignore` (the doc being renamed)', () => {
    expect(caseCollision('Main', ['main'], { ignore: ['main'] })).toBeNull();
  });
});

describe('nameTakenProblem', () => {
  it('exact, case-only and folder-case clashes get an artist-friendly message', () => {
    expect(nameTakenProblem('main', ['main'], 'graph')).toBe('A graph named “main” already exists.');
    expect(nameTakenProblem('Main', ['main'], 'graph')).toBe('A graph named “main” already exists (names are not case-sensitive).');
    expect(nameTakenProblem('synth/pad', ['Synth/voice'], 'node type')).toMatch(/folder “synth” differs only in letter case from “Synth” — use “Synth\/pad”/);
    expect(nameTakenProblem('fresh', ['main'], 'graph')).toBeNull();
  });

  it('renames: the doc itself is ignored, but a case-only rename is refused (save would delete the file it wrote)', () => {
    expect(nameTakenProblem('main', ['main'], 'graph', { renaming: 'main' })).toBeNull();
    expect(nameTakenProblem('Main', ['main'], 'graph', { renaming: 'main' })).toMatch(/Only the letter case differs from “main”/);
    expect(nameTakenProblem('other', ['main', 'Other'], 'graph', { renaming: 'main' })).toMatch(/already exists/);
  });

  it('pending deletes: the exact name may come back, a case variant may not', () => {
    expect(nameTakenProblem('voice', ['main'], 'graph', { pending: ['voice'] })).toBeNull();
    expect(nameTakenProblem('Voice', ['main'], 'graph', { pending: ['voice'] })).toMatch(/already exists \(names are not case-sensitive\)/);
  });

  it('is not fooled by prototype names', () => {
    expect(nameTakenProblem('constructor', ['toString'], 'graph')).toBeNull();
    expect(nameTakenProblem('__proto__', ['__PROTO__'], 'graph')).toMatch(/already exists/);
  });
});
