import { isValidSlug, SLUG_RE } from './cloudNames';
import {
  AGENT_FILES_LIMITS,
  asAgentFilesInfo,
  asZipRefusal,
  asZipWarnings,
  DEFAULT_DOWNLOAD_GB_PER_DAY,
  MAX_DOWNLOAD_GB_PER_DAY,
  MAX_ZIP_UPLOAD_MB,
  slugFromZipName,
  ZIP_DOWNLOAD_LIMITS,
  ZIP_HELD_PACK_FILES,
  ZIP_HISTORY_LIMITS,
  ZIP_HISTORY_PROBLEMS,
  ZIP_RULES,
  ZIP_SKIP_REASONS,
  ZIP_SLUG_PART_MAX,
  ZIP_SNAPSHOT_MAX_BYTES,
  ZIP_STEM_RE,
  ZIP_STREAM_LIMITS,
  ZIP_UPLOAD_LIMITS,
  ZIP_WARNING_RULES,
  zipMiB,
  zipSlugPart,
  zipStamp,
  zipStem,
} from './zipRules';
import { makeRng } from './testHelpers';

const MiB = 2 ** 20;
const GiB = 2 ** 30;

describe('the limits (spec §13.15)', () => {
  it('download: 200 000 entries and 2 GB (decimal), slug part 32, snapshot 64 MiB, 256 held pack files', () => {
    expect(ZIP_DOWNLOAD_LIMITS).toEqual({ entries: 200_000, bytes: 2_000_000_000 });
    expect([ZIP_SLUG_PART_MAX, ZIP_SNAPSHOT_MAX_BYTES, ZIP_HELD_PACK_FILES]).toEqual([32, 64 * MiB, 256]);
  });

  it('upload: 95 MiB, 50 000 records and paths, 1 GiB, 32 MiB of central directory, 1024 / 64 / 255, 1 MiB .hlg', () => {
    expect(MAX_ZIP_UPLOAD_MB).toBe(95);
    expect(ZIP_UPLOAD_LIMITS).toEqual({
      records: 50_000,
      pathsToCreate: 50_000,
      uncompressedBytes: GiB,
      centralDirectoryBytes: 32 * MiB,
      nameBytes: 1024,
      segments: 64,
      segmentBytes: 255,
      extraBytes: 4096,
      commentBytes: 4096,
      linkTargetBytes: 4095,
      hlgBytes: MiB,
    });
  });

  it('history: 10 000 refs, 256 packs, 200 000 objects, 1 GiB each, 4 GiB in all, 512 MiB packed, 50 000 / 1 GiB of HEAD’s tree, 2 GiB address space, 5 min (client 7)', () => {
    expect(ZIP_HISTORY_LIMITS).toEqual({
      refs: 10_000,
      packs: 256,
      objects: 200_000,
      objectBytes: GiB,
      objectsTotalBytes: 4 * GiB,
      packedBytes: 512 * MiB,
      treeEntries: 50_000,
      treeBytes: GiB,
      addressSpaceKiB: 2_097_152,
      importMs: 5 * 60_000,
      clientWaitMs: 7 * 60_000,
    });
    expect(ZIP_HISTORY_LIMITS.addressSpaceKiB * 1024).toBe(2 * GiB);
    // revision 4 (R4-8): only HEAD's tree is checked — no limit on tip trees any more
    expect(ZIP_HISTORY_LIMITS).not.toHaveProperty('tipTrees');
  });

  it('streams: 2 per user, 6 in all, 2 per supervisor; 120 s silence; 32 MiB per 10 min; 6 h; 64 MiB charges; + 512 MiB; 60 s tokens; 10-minute checks; 20-minute PUT', () => {
    expect(ZIP_STREAM_LIMITS).toEqual({
      userStreams: 2,
      streams: 6,
      supervisorStreams: 2,
      silenceMs: 120_000,
      floorBytes: 32 * MiB,
      floorWindowMs: 10 * 60_000,
      maxMs: 6 * 3600_000,
      chargeBytes: 64 * MiB,
      slackBytes: 512 * MiB,
      tokenMs: 60_000,
      activityMs: 60_000,
      checkReuseMs: 10 * 60_000,
      putWaitMs: 20 * 60_000,
      downloadsPerHour: 20,
      uploadsPerHour: 10,
    });
  });

  it('the daily budget: 10 GB by default, at most 1000; agent files: 2 000 files / 16 MiB read, 20 listed, 5 in a note, a 64 KiB record', () => {
    expect([DEFAULT_DOWNLOAD_GB_PER_DAY, MAX_DOWNLOAD_GB_PER_DAY]).toEqual([10, 1000]);
    expect(AGENT_FILES_LIMITS).toEqual({ files: 2000, bytes: 16 * MiB, listed: 20, notePaths: 5, recordBytes: 64 * 1024 });
  });

  it('are frozen', () => {
    for (const o of [ZIP_DOWNLOAD_LIMITS, ZIP_UPLOAD_LIMITS, ZIP_HISTORY_LIMITS, ZIP_STREAM_LIMITS, AGENT_FILES_LIMITS]) expect(Object.isFrozen(o)).toBe(true);
  });
});

describe('the rule and warning names (spec §13.15, Appendix A.5)', () => {
  it('history-unavailable lists exactly the history problems', () => {
    expect([...ZIP_RULES['history-unavailable']]).toEqual([...ZIP_HISTORY_PROBLEMS]);
    expect([...ZIP_HISTORY_PROBLEMS]).toEqual(['no-git', 'nested', 'gitfile', 'alternates', 'outside', 'reftable', 'git-metadata']);
    expect([...ZIP_SKIP_REASONS]).toEqual(['nested-repository', 'special-file', 'unsafe-name']);
  });

  it('every refusal code has rules, and no rule name is used by two codes except the history problems', () => {
    const seen = new Map<string, string>();
    for (const [code, rules] of Object.entries(ZIP_RULES)) {
      expect(rules.length, code).toBeGreaterThan(0);
      for (const r of rules) {
        if (code !== 'history-unavailable') {
          expect(seen.get(r), `${code}: ${r}`).toBeUndefined();
          seen.set(r, code);
        }
      }
    }
    expect(Object.keys(ZIP_RULES)).toEqual(['zip-too-large', 'zip-invalid', 'not-a-project', 'history-unavailable']);
  });

  it('the warnings, agent-files first; ignored-skipped is new in revision 4', () => {
    expect([...ZIP_WARNING_RULES]).toEqual(['agent-files', 'case-collision', 'windows-name', 'name-codepage', 'refs-dropped', 'ignored-skipped', 'history-empty']);
  });
});

describe('zipSlugPart / zipStem / ZIP_STEM_RE (spec §13.15 The file name)', () => {
  it('keeps a short slug, cuts a long one to 32', () => {
    expect(zipSlugPart('my-synth')).toBe('my-synth');
    const forty = 'abcdefghij'.repeat(4);
    expect(zipSlugPart(forty)).toBe(forty.slice(0, 32));
  });

  it('removes every trailing hyphen of the cut (SLUG_RE allows inner "--")', () => {
    expect(zipSlugPart(`${'a'.repeat(31)}-bcdefgh`)).toBe('a'.repeat(31));
    const doubled = `${'a'.repeat(30)}--${'b'.repeat(8)}`; // "--" at positions 31–32
    expect(SLUG_RE.test(doubled)).toBe(true);
    expect(zipSlugPart(doubled)).toBe('a'.repeat(30));
    expect(ZIP_STEM_RE.test(zipStem(doubled, '20261003-0607'))).toBe(true);
    const triple = `${'a'.repeat(29)}---${'b'.repeat(8)}`;
    expect(zipSlugPart(triple)).toBe('a'.repeat(29));
  });

  it('every valid slug gives a stem ZIP_STEM_RE accepts (seeded)', () => {
    const seed = 0x5a1f;
    const rng = makeRng(seed);
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789-';
    let tried = 0;
    while (tried < 2000) {
      const n = 1 + rng.int(40);
      let s = '';
      for (let i = 0; i < n; i++) s += rng.pick([...alphabet]);
      if (!SLUG_RE.test(s)) continue;
      tried++;
      const stem = zipStem(s, '20261003-0607');
      expect(ZIP_STEM_RE.test(stem), `seed ${seed}: ${s} → ${stem}`).toBe(true);
    }
  });

  it('zipStamp formats the gateway clock’s UTC parts; zipStem refuses another stamp', () => {
    expect(zipStamp({ year: 2026, month: 10, day: 3, hour: 6, minute: 7 })).toBe('20261003-0607');
    expect(zipStem('demo', zipStamp({ year: 2026, month: 1, day: 31, hour: 23, minute: 59 }))).toBe('demo-20260131-2359');
    expect(() => zipStem('demo', '2026-10-03')).toThrow(TypeError);
    expect(() => zipStamp({ year: 10_000, month: 1, day: 1, hour: 0, minute: 0 })).toThrow(TypeError);
    expect(() => zipStamp({ year: 2026, month: 13, day: 1, hour: 0, minute: 0 })).toThrow(TypeError);
  });

  it('ZIP_STEM_RE refuses a 33-character slug part, upper case, a hyphen at either end, and a stem without its stamp', () => {
    expect(ZIP_STEM_RE.test(`${'a'.repeat(32)}-20261003-0607`)).toBe(true);
    expect(ZIP_STEM_RE.test(`${'a'.repeat(33)}-20261003-0607`)).toBe(false);
    expect(ZIP_STEM_RE.test('Demo-20261003-0607')).toBe(false);
    expect(ZIP_STEM_RE.test('demo--20261003-0607')).toBe(false);
    expect(ZIP_STEM_RE.test('-demo-20261003-0607')).toBe(false);
    expect(ZIP_STEM_RE.test('demo')).toBe(false);
    expect(ZIP_STEM_RE.test('demo-20261003-0607/..')).toBe(false);
  });
});

describe('slugFromZipName (spec §13.15 Dashboard)', () => {
  const none = () => false;

  it('drops the folder, .zip in any case and halugraph’s own -yyyymmdd-hhmm', () => {
    expect(slugFromZipName('my-synth-20261002-1200.zip', none)).toBe('my-synth');
    expect(slugFromZipName('My Synth (copy).ZIP', none)).toBe('my-synth-copy');
    expect(slugFromZipName('C:\\Users\\Ada\\Downloads\\proj.zip', none)).toBe('proj');
    expect(slugFromZipName('/home/ada/a.b.c.zip', none)).toBe('a-b-c');
    expect(slugFromZipName('repo-main.zip', none)).toBe('repo-main');
    // only a trailing stamp, and only one
    expect(slugFromZipName('x-20261002-1200-20261002-1200.zip', none)).toBe('x-20261002-1200');
  });

  it('maps every run of other characters to one hyphen and trims hyphens at both ends', () => {
    expect(slugFromZipName('Ünïcode☃.zip', none)).toBe('n-code');
    expect(slugFromZipName('--__weird__--.zip', none)).toBe('weird');
    expect(slugFromZipName('  spaced  out  .zip', none)).toBe('spaced-out');
  });

  it('empty → project', () => {
    expect(slugFromZipName('.zip', none)).toBe('project');
    expect(slugFromZipName('☃☃☃.zip', none)).toBe('project');
    expect(slugFromZipName('', none)).toBe('project');
  });

  it('cuts to 40 characters without a trailing hyphen', () => {
    const sixty = 'abcdefghij'.repeat(6);
    expect(slugFromZipName(`${sixty}.zip`, none)).toBe(sixty.slice(0, 40));
    expect(slugFromZipName(`${'a'.repeat(39)} tail.zip`, none)).toBe('a'.repeat(39));
  });

  it('a taken name gets -2, -3 …, its base cut so the whole stays within 40 characters', () => {
    const taken = new Set(['my-synth', 'my-synth-2']);
    expect(slugFromZipName('my-synth.zip', (s) => taken.has(s))).toBe('my-synth-3');
    const forty = 'b'.repeat(40);
    const s = slugFromZipName(`${forty}.zip`, (x) => x === forty);
    expect(s).toBe(`${'b'.repeat(38)}-2`);
    expect(s.length).toBe(40);
    // a cut that would end in a hyphen loses it before the suffix
    const hy = `${'c'.repeat(37)}-de`;
    expect(slugFromZipName(`${hy}.zip`, (x) => x === hy)).toBe(`${'c'.repeat(37)}-2`);
  });

  it('a reserved device name is skipped like a taken one', () => {
    expect(slugFromZipName('con.zip', none)).toBe('con-2');
    expect(slugFromZipName('NUL.zip', none)).toBe('nul-2');
    expect(slugFromZipName('com1.zip', (x) => x === 'com1-2')).toBe('com1-3');
  });

  it('every answer is a valid slug, or empty when -2 … -999 are all taken', () => {
    expect(slugFromZipName('a.zip', () => true)).toBe('');
    const seed = 0x2a2a;
    const rng = makeRng(seed);
    const chars = 'aZ09-_. é☃/\\\u0000\u202e';
    for (let i = 0; i < 1000; i++) {
      let name = '';
      const n = rng.int(70);
      for (let j = 0; j < n; j++) name += rng.pick([...chars]);
      const s = slugFromZipName(`${name}.zip`, (x) => x.length % 3 === 0);
      expect(s === '' || isValidSlug(s), `seed ${seed}: ${JSON.stringify(name)} → ${s}`).toBe(true);
    }
  });
});

describe('zipMiB (the upload sentence’s number, spec §13.15)', () => {
  it('MiB with one decimal, rounded up, a trailing .0 dropped', () => {
    expect(zipMiB(0)).toBe('0');
    expect(zipMiB(1)).toBe('0.1');
    expect(zipMiB(MiB)).toBe('1');
    expect(zipMiB(1.5 * MiB)).toBe('1.5');
    expect(zipMiB(95 * MiB)).toBe('95');
    expect(zipMiB(95 * MiB + 1)).toBe('95.1');
    expect(zipMiB(Math.round(120.25 * MiB))).toBe('120.3');
  });

  it('a file over the limit never reads as within it', () => {
    const seed = 0x95;
    const rng = makeRng(seed);
    for (let i = 0; i < 1000; i++) {
      const bytes = 95 * MiB + 1 + rng.int(MiB);
      expect(Number(zipMiB(bytes)), `seed ${seed}: ${bytes}`).toBeGreaterThan(95);
    }
  });

  it('refuses what is not a byte count', () => {
    expect(() => zipMiB(-1)).toThrow(TypeError);
    expect(() => zipMiB(1.5)).toThrow(TypeError);
    expect(() => zipMiB(Number.NaN)).toThrow(TypeError);
  });
});

describe('asZipRefusal (a workspace answer, untrusted)', () => {
  it('keeps a known code with one of its rules and the fields of the right types', () => {
    expect(asZipRefusal({ code: 'zip-invalid', rule: 'overlap', path: 'a/b', count: 3, extra: 'x' })).toEqual({ code: 'zip-invalid', rule: 'overlap', path: 'a/b', count: 3 });
    expect(asZipRefusal({ code: 'zip-too-large', rule: 'entries', limit: 50_000 })).toEqual({ code: 'zip-too-large', rule: 'entries', limit: 50_000 });
    expect(asZipRefusal({ code: 'history-unavailable', rule: 'reftable' })).toEqual({ code: 'history-unavailable', rule: 'reftable' });
    expect(asZipRefusal({ code: 'zip-invalid', rule: 'link', path: 'l', target: '../x', reason: 'leaves the project' })).toEqual({
      code: 'zip-invalid',
      rule: 'link',
      path: 'l',
      target: '../x',
      reason: 'leaves the project',
    });
  });

  it('null for an unknown code, a rule of another code, or no object', () => {
    expect(asZipRefusal({ code: 'zip-evil', rule: 'overlap' })).toBeNull();
    expect(asZipRefusal({ code: 'not-a-project', rule: 'overlap' })).toBeNull();
    expect(asZipRefusal({ code: 'zip-invalid' })).toBeNull();
    expect(asZipRefusal({ code: 'zip-invalid', rule: 'toString' })).toBeNull();
    expect(asZipRefusal({ code: '__proto__', rule: 'x' })).toBeNull();
    for (const v of [null, undefined, 'zip-invalid', 42, [], [{ code: 'zip-invalid', rule: 'crc' }]]) expect(asZipRefusal(v)).toBeNull();
  });

  it('drops fields of the wrong type or size', () => {
    const long = 'x'.repeat(1025);
    expect(asZipRefusal({ code: 'zip-invalid', rule: 'duplicate', path: long, path2: 7, target: {}, reason: ['r'], count: -1, limit: 1.5 })).toEqual({ code: 'zip-invalid', rule: 'duplicate' });
    expect(asZipRefusal({ code: 'zip-invalid', rule: 'duplicate', count: Number.MAX_SAFE_INTEGER + 1 })).toEqual({ code: 'zip-invalid', rule: 'duplicate' });
    expect(asZipRefusal({ code: 'zip-invalid', rule: 'duplicate', path: 'x'.repeat(1024) })?.path).toHaveLength(1024);
  });
});

describe('asZipWarnings (a workspace answer, untrusted)', () => {
  it('keeps known rules with their checked fields, in order', () => {
    expect(
      asZipWarnings([
        { rule: 'agent-files', count: 2, paths: ['.claude/settings.json', 'tools/cmd/x', 5] },
        { rule: 'windows-name', path: 'a:b', why: 'character' },
        { rule: 'windows-name', path: 'con.txt', why: 'evil' },
        { rule: 'case-collision', path: 'README', path2: 'readme' },
        { rule: 'unknown-rule', path: 'x' },
        { rule: 'ignored-skipped', count: 12 },
      ]),
    ).toEqual([
      { rule: 'agent-files', count: 2, paths: ['.claude/settings.json', 'tools/cmd/x'] },
      { rule: 'windows-name', path: 'a:b', why: 'character' },
      { rule: 'windows-name', path: 'con.txt' },
      { rule: 'case-collision', path: 'README', path2: 'readme' },
      { rule: 'ignored-skipped', count: 12 },
    ]);
  });

  it('at most 20 warnings and 20 paths in one; anything not an array → []', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ rule: 'windows-name', path: `f${i}:x` }));
    expect(asZipWarnings(many)).toHaveLength(20);
    const paths = Array.from({ length: 30 }, (_, i) => `p${i}`);
    expect(asZipWarnings([{ rule: 'agent-files', count: 30, paths }])[0].paths).toHaveLength(20);
    for (const v of [null, undefined, {}, 'agent-files', 3]) expect(asZipWarnings(v)).toEqual([]);
    expect(asZipWarnings([null, 1, 'x', []])).toEqual([]);
  });
});

describe('asAgentFilesInfo (a project server or workspace answer, untrusted)', () => {
  it('keeps the checked fields', () => {
    expect(asAgentFilesInfo({ changed: ['.mcp.json', 'opencode.json'], count: 2 })).toEqual({ changed: ['.mcp.json', 'opencode.json'], count: 2 });
    expect(asAgentFilesInfo({ changed: ['a'], count: 40, source: 'upload' })).toEqual({ changed: ['a'], count: 40, source: 'upload' });
    expect(asAgentFilesInfo({ changed: [], count: 0, source: 'github', unknown: true })).toEqual({ changed: [], count: 0, source: 'github', unknown: true });
  });

  it('drops bad paths, keeps at most 20, never a count below the paths kept; drops an unknown source', () => {
    const r = asAgentFilesInfo({ changed: ['ok', 3, 'x'.repeat(1025), ...Array.from({ length: 30 }, (_, i) => `p${i}`)], count: 1, source: 'evil', unknown: 'yes' });
    expect(r?.changed).toHaveLength(20);
    expect(r?.changed[0]).toBe('ok');
    expect(r?.count).toBe(20);
    expect(r).not.toHaveProperty('source');
    expect(r).not.toHaveProperty('unknown');
  });

  it('null without an array of changes or a count', () => {
    for (const v of [null, undefined, 'x', [], { changed: 'a', count: 1 }, { changed: [] }, { changed: [], count: -1 }, { changed: [], count: 0.5 }]) expect(asAgentFilesInfo(v)).toBeNull();
  });
});
