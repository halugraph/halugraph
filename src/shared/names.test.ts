import {
  GRAPH_EXTENSIONS,
  NAME_SEGMENT_RE,
  NODE_EXTENSIONS,
  NODE_ID_RE,
  WINDOWS_RESERVED_NAMES,
  defaultCategory,
  entityNameFromRelPath,
  isValidEntityName,
  isValidNodeId,
  lastSegment,
  nonPortableNameProblem,
  suggestNodeId,
  uniqueName,
} from './names';

describe('constants', () => {
  it('exposes the documented regexes and extensions', () => {
    expect(NAME_SEGMENT_RE.source).toBe('^[A-Za-z0-9_][A-Za-z0-9_.-]*$');
    expect(NODE_ID_RE.source).toBe('^[A-Za-z_][A-Za-z0-9_-]*$');
    expect(GRAPH_EXTENSIONS[0]).toBe('.yml');
    expect(NODE_EXTENSIONS[0]).toBe('.yaml');
    expect([...GRAPH_EXTENSIONS].sort()).toEqual([...NODE_EXTENSIONS].sort());
  });
});

describe('isValidEntityName', () => {
  it.each([
    'main',
    'a',
    '0',
    '_',
    'synth/voice',
    'examples/lib/voice',
    'ui/slider',
    'graph-input',
    'a.b',
    'v1.2',
    'a_b-c.d',
    '9lives',
    'A/B/C/D/E',
    'trailing-',
    'name.yml',
  ])('accepts %j', (name) => {
    expect(isValidEntityName(name)).toBe(true);
  });

  it.each([
    ['', 'empty'],
    ['/', 'only slash'],
    ['/main', 'leading slash'],
    ['main/', 'trailing slash'],
    ['a//b', 'empty segment'],
    ['.', 'dot segment'],
    ['..', 'dot-dot segment'],
    ['a/../b', 'traversal'],
    ['../a', 'leading traversal'],
    ['a/..', 'trailing traversal'],
    ['./a', 'current dir'],
    ['a..b', 'double dot inside a segment'],
    ['.hidden', 'leading dot'],
    ['-dash', 'leading dash'],
    ['a b', 'space'],
    [' a', 'leading space'],
    ['a ', 'trailing space'],
    ['a\\b', 'backslash'],
    ['ümlaut', 'unicode letter'],
    ['日本', 'CJK'],
    ['🎉', 'emoji'],
    ['a:b', 'colon'],
    ['a*b', 'star'],
    ['a\nb', 'newline'],
    ['a\tb', 'tab'],
    ['a/ b', 'space in segment'],
  ])('rejects %j (%s)', (name) => {
    expect(isValidEntityName(name)).toBe(false);
  });

  it('reserves "__proto__" as a segment (records keyed by name would silently drop it); lookalikes are fine', () => {
    for (const name of ['__proto__', 'a/__proto__', '__proto__/x']) expect(isValidEntityName(name), name).toBe(false);
    for (const name of ['__proto', '__proto__x', 'x__proto__', 'constructor', 'toString', 'hasOwnProperty']) expect(isValidEntityName(name), name).toBe(true);
  });

  it('rejects non-string input defensively', () => {
    expect(isValidEntityName(undefined as unknown as string)).toBe(false);
    expect(isValidEntityName(42 as unknown as string)).toBe(false);
  });
});

describe('isValidNodeId', () => {
  it.each(['a', 'A', '_', '_1', 'slider1', 'graph-input1', 'a-b_c', 'x-', 'CamelCase'])('accepts %j', (id) => {
    expect(isValidNodeId(id)).toBe(true);
  });

  it.each(['', '1a', '9', '-a', 'a.b', 'a b', ' a', 'a ', 'ü', 'a/b', 'a#b', '#0', 'a\n', '日本', 'a:b'])(
    'rejects %j',
    (id) => {
      expect(isValidNodeId(id)).toBe(false);
    },
  );

  it('reserves "__proto__" (maps keyed by node id would silently drop it); lookalikes are fine', () => {
    expect(isValidNodeId('__proto__')).toBe(false);
    for (const id of ['__proto__1', '_proto_', 'constructor', 'toString']) expect(isValidNodeId(id), id).toBe(true);
    expect(isValidNodeId(suggestNodeId('__proto__', []))).toBe(true);
  });

  it('rejects non-string input defensively', () => {
    expect(isValidNodeId(null as unknown as string)).toBe(false);
  });
});

describe('suggestNodeId', () => {
  it('uses the last type segment plus the smallest free positive integer', () => {
    expect(suggestNodeId('ui/slider', [])).toBe('slider1');
    expect(suggestNodeId('ui/slider', ['slider1'])).toBe('slider2');
    expect(suggestNodeId('ui/slider', ['slider1', 'slider3'])).toBe('slider2');
    expect(suggestNodeId('ui/slider', new Set(['slider2']))).toBe('slider1');
  });

  it('keeps dashes and underscores', () => {
    expect(suggestNodeId('graph-input', [])).toBe('graph-input1');
    expect(suggestNodeId('math/map_range', [])).toBe('map_range1');
  });

  it('sanitizes invalid characters to "_"', () => {
    expect(suggestNodeId('a.b', [])).toBe('a_b1');
    expect(suggestNodeId('my type', [])).toBe('my_type1');
    expect(suggestNodeId('x/ü', [])).toBe('_1');
    expect(suggestNodeId('🎉', [])).toBe('_1');
    expect(suggestNodeId('日本', [])).toBe('__1');
  });

  it('prefixes a leading digit or dash with "n"', () => {
    expect(suggestNodeId('graphics/3d', [])).toBe('n3d1');
    expect(suggestNodeId('-x', [])).toBe('n-x1');
  });

  it('falls back to "node" for empty types', () => {
    expect(suggestNodeId('', [])).toBe('node1');
    expect(suggestNodeId('ui/', [])).toBe('ui1'); // trailing slashes are ignored, like lastSegment
    expect(suggestNodeId('   ', ['node1'])).toBe('___1');
  });

  it('always returns a valid node id', () => {
    for (const t of ['', '.', '..', '1', 'a/b/c', '日本/🎉', 'x y z', '-', '_', 'a\nb']) {
      expect(isValidNodeId(suggestNodeId(t, []))).toBe(true);
    }
  });

  it('accepts any iterable, including a generator', () => {
    function* ids() {
      yield 'osc1';
      yield 'osc2';
    }
    expect(suggestNodeId('audio/osc', ids())).toBe('osc3');
  });

  it('handles many existing ids', () => {
    const existing = Array.from({ length: 500 }, (_, i) => `slider${i + 1}`);
    expect(suggestNodeId('ui/slider', existing)).toBe('slider501');
  });
});

describe('uniqueName', () => {
  it('returns base when free', () => {
    expect(uniqueName('voice', [])).toBe('voice');
    expect(uniqueName('voice', ['other'])).toBe('voice');
  });

  it('appends 2, 3, … when taken', () => {
    expect(uniqueName('voice', ['voice'])).toBe('voice2');
    expect(uniqueName('voice', ['voice', 'voice2'])).toBe('voice3');
    expect(uniqueName('voice', new Set(['voice', 'voice3']))).toBe('voice2');
  });

  it('works with empty base and unicode', () => {
    expect(uniqueName('', [''])).toBe('2');
    expect(uniqueName('日本', ['日本'])).toBe('日本2');
  });
});

describe('entityNameFromRelPath', () => {
  it.each([
    ['main.yml', 'main'],
    ['main.yaml', 'main'],
    ['synth/voice.yml', 'synth/voice'],
    ['examples/lib/voice.yaml', 'examples/lib/voice'],
    ['synth\\voice.yml', 'synth/voice'],
    ['a\\b\\c.yaml', 'a/b/c'],
    ['./main.yml', 'main'],
    ['.\\main.yml', 'main'],
    ['my graph.yml', 'my graph'],
    ['v1.2.yml', 'v1.2'],
    ['a.yml.yml', 'a.yml'],
    ['audio/dac.yaml', 'audio/dac'],
  ])('%j → %j', (input, expected) => {
    expect(entityNameFromRelPath(input)).toBe(expected);
  });

  it.each(['main.json', 'main', 'main.YML', 'main.yml.bak', 'README.md', '.yml', '.yaml', '', 'dir/'])(
    '%j → null',
    (input) => {
      expect(entityNameFromRelPath(input)).toBeNull();
    },
  );
});

describe('lastSegment', () => {
  it.each([
    ['audio/dac', 'dac'],
    ['dac', 'dac'],
    ['a/b/c', 'c'],
    ['', ''],
    ['a/b/', 'b'],
    ['日本/語', '語'],
  ])('%j → %j', (input, expected) => {
    expect(lastSegment(input)).toBe(expected);
  });
});

describe('defaultCategory', () => {
  it.each([
    ['ui/x', 'UI'],
    ['ui/slider', 'UI'],
    ['audio/x', 'Audio'],
    ['audio/dac', 'Audio'],
    ['media/image', 'Media'],
    ['graphics/sub/shader', 'Graphics'],
    ['math/math', 'Math'],
    ['output', 'Core'],
    ['freeform', 'Core'],
    ['', 'Core'],
    ['x/y', 'X'],
    ['3d/mesh', '3D'],
    ['my-stuff/thing', 'My Stuff'],
    ['my_stuff/thing', 'My Stuff'],
    ['ui-kit/thing', 'Ui Kit'],
    ['__/x', 'Core'],
    ['MIDI/in', 'MIDI'],
    ['midi/in', 'Midi'],
  ])('%j → %j', (input, expected) => {
    expect(defaultCategory(input)).toBe(expected);
  });
});

// (M4, spec §10) Names Windows cannot store — pure, shared by the server (400 at create time) and the UI's
// name dialogs. Every reserved device name, in any case, alone / before an extension / as any segment.
describe('nonPortableNameProblem / WINDOWS_RESERVED_NAMES', () => {
  it('lists con, prn, aux, nul, com0–com9, lpt0–lpt9 (lower-case, each once)', () => {
    const expected = ['con', 'prn', 'aux', 'nul', ...Array.from({ length: 10 }, (_, i) => [`com${i}`, `lpt${i}`]).flat()];
    expect([...WINDOWS_RESERVED_NAMES].sort()).toEqual(expected.sort());
  });

  it('refuses every reserved name in any case, alone, before an extension and as any segment — each a valid entity name', () => {
    for (const reserved of WINDOWS_RESERVED_NAMES) {
      for (const seg of [reserved, reserved.toUpperCase(), reserved[0].toUpperCase() + reserved.slice(1), `${reserved}.v2`, `${reserved}.a.b`]) {
        for (const name of [seg, `synth/${seg}`, `${seg}/voice`, `a/${seg}/b`]) {
          expect(isValidEntityName(name), name).toBe(true);
          expect(nonPortableNameProblem(name), name).toMatch(/reserved device name on Windows/);
        }
      }
    }
  });

  it('accepts names that merely contain a reserved name', () => {
    for (const name of ['console', 'icon', 'auxiliary', 'nullable', 'com', 'com10', 'lpt', 'x.con', 'a-con', 'con_', '_nul', 'prn2', 'synth/voice', 'a.b/c']) {
      expect(nonPortableNameProblem(name), name).toBeNull();
    }
  });

  it('refuses a segment ending in a dot (Windows drops it: folder "a." is "a")', () => {
    expect(nonPortableNameProblem('a./b')).toMatch(/ends with a dot/);
    expect(nonPortableNameProblem('x/y.')).toMatch(/ends with a dot/);
    expect(nonPortableNameProblem('a.b')).toBeNull();
  });
});
