import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CompileManager } from '../server/compiles';
import { rmrf } from '../server/fsutil';
import { Git } from '../server/git';
import { ProjectStore } from '../server/store';
import { compareCompileIds, isCompileId } from '../server/timestamp';
import { COMPILE_ID_RE, compareCompileIdTexts, isCompileIdText, newestSucceeded, type CompileRecordFacts } from './compileIds';
import { makeRng } from './testHelpers';

const tmpDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

describe('compile ids (spec §5.6), the same rule as src/server/timestamp.ts', () => {
  it.each(['20261002-185959', '20261002-185959-2', '20261002-185959-9', '20261002-185959-10', '20261002-185959-123'])('accepts %j', (id) => {
    expect(isCompileIdText(id)).toBe(true);
    expect(COMPILE_ID_RE.test(id)).toBe(true);
  });
  it.each(['', 'latest', '20261002-18595', '20261002_185959', '20261002-185959-1', '20261002-185959-0', '20261002-185959-01', '20261002-185959-', ' 20261002-185959', '20261002-185959\n', '../20261002-185959', 'x'])(
    'refuses %j',
    (id) => {
      expect(isCompileIdText(id)).toBe(false);
    },
  );
  it('bounds the collision suffix to 6 digits (at most 22 characters): a longer one is no compile id here (sites store and check it; finding: a 116-character id poisoned index.json)', () => {
    expect(isCompileIdText('20261002-185959-999999')).toBe(true);
    expect('20261002-185959-999999'.length).toBe(22);
    for (const id of ['20261002-185959-1000000', `20261002-120000-${'9'.repeat(100)}`]) {
      expect(isCompileIdText(id), id).toBe(false);
      // src/server/timestamp.ts never makes one: it would take a million compiles in one second
      expect(isCompileId(id), id).toBe(true);
    }
  });
  it('every id it accepts, src/server/timestamp.ts accepts too', () => {
    const rng = makeRng(0x1313);
    for (let i = 0; i < 500; i++) {
      const id = `2026${String(rng.int(10000)).padStart(4, '0')}-${String(rng.int(1_000_000)).padStart(6, '0')}${rng.chance(0.5) ? '' : `-${2 + rng.int(999_998)}`}`;
      if (isCompileIdText(id)) expect(isCompileId(id), `seed 0x1313: ${id}`).toBe(true);
    }
  });
  it('refuses what is not text', () => {
    for (const v of [null, undefined, 20261002185959, {}, ['20261002-185959']]) expect(isCompileIdText(v)).toBe(false);
  });
  it('seeded: agrees with isCompileId and compareCompileIds on random candidates', () => {
    const seed = 0xc0de;
    const rng = makeRng(seed);
    const digits = (n: number) => Array.from({ length: n }, () => String(rng.int(10))).join('');
    const candidate = () => {
      const base = `${digits(rng.chance(0.9) ? 8 : 7)}-${digits(rng.chance(0.9) ? 6 : 5)}`;
      const r = rng.int(6);
      return r === 0 ? base : r === 1 ? `${base}-${rng.int(30)}` : r === 2 ? `${base}-0${rng.int(10)}` : r === 3 ? `${base}x` : `${base}-${2 + rng.int(8)}`;
    };
    for (let i = 0; i < 2000; i++) {
      const a = candidate();
      const b = rng.chance(0.3) ? a.replace(/-\d+$/, '') : candidate();
      expect(isCompileIdText(a), `seed ${seed}: ${a}`).toBe(isCompileId(a));
      if (isCompileId(a) && isCompileId(b)) expect(Math.sign(compareCompileIdTexts(a, b)), `seed ${seed}: ${a} vs ${b}`).toBe(Math.sign(compareCompileIds(a, b)));
    }
  });
});

describe('newestSucceeded (`latest` without a project server, spec §13.13)', () => {
  const rec = (id: string, state: string, finishedAt?: string): CompileRecordFacts => ({ id, state, ...(finishedAt === undefined ? {} : { finishedAt }) });

  it('none succeeded → null', () => {
    expect(newestSucceeded([])).toBeNull();
    expect(newestSucceeded([rec('20261002-100000', 'failed', '2026-10-02T10:01:00.000Z'), rec('20261002-100001', 'running')])).toBeNull();
  });
  it('the succeeded record that finished last; ties → the newer id (-10 after -9)', () => {
    expect(
      newestSucceeded([
        rec('20261002-100000', 'succeeded', '2026-10-02T10:05:00.000Z'),
        rec('20261002-100100', 'succeeded', '2026-10-02T10:02:00.000Z'),
        rec('20261002-100200', 'failed', '2026-10-02T10:09:00.000Z'),
      ]),
    ).toBe('20261002-100000');
    const t = '2026-10-02T10:05:00.000Z';
    expect(newestSucceeded([rec('20261002-100000-10', 'succeeded', t), rec('20261002-100000-9', 'succeeded', t)])).toBe('20261002-100000-10');
  });
  it('a record without finishedAt counts as finished earliest', () => {
    expect(newestSucceeded([rec('20261002-110000', 'succeeded'), rec('20261002-100000', 'succeeded', '2026-10-02T10:00:00.000Z')])).toBe('20261002-100000');
    expect(newestSucceeded([rec('20261002-110000', 'succeeded'), rec('20261002-100000', 'succeeded')])).toBe('20261002-110000');
  });
  it('records whose id is no compile id, or whose finishedAt is not text, are ignored (they come from a workspace)', () => {
    expect(newestSucceeded([rec('../../etc', 'succeeded', '9999'), rec('20261002-100000', 'succeeded', '2026-10-02T10:00:00.000Z')])).toBe('20261002-100000');
    expect(newestSucceeded([{ id: '20261002-120000', state: 'succeeded', finishedAt: 5 as unknown as string }])).toBeNull();
  });

  it('seeded: the same choice as CompileManager.latestBuild() falls back to after a restart (records on disk, no build/latest)', async () => {
    const states = ['succeeded', 'succeeded', 'failed', 'cancelled', 'queued', 'running'] as const;
    const times = ['2026-10-02T10:00:00.000Z', '2026-10-02T10:00:00.000Z', '2026-10-02T10:01:00.000Z', '2026-10-02T09:59:59.999Z', undefined];
    for (let seed = 1; seed <= 25; seed++) {
      const rng = makeRng(seed);
      const root = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg compile ids ü-')));
      tmpDirs.push(root);
      const ids = new Set<string>();
      while (ids.size < 1 + rng.int(9)) {
        const base = `20261002-10${String(rng.int(3)).padStart(2, '0')}00`;
        const k = rng.int(4);
        ids.add(k <= 1 ? base : `${base}-${[2, 9, 10][k - 1] ?? 2}`);
      }
      const records: CompileRecordFacts[] = [];
      for (const id of ids) {
        const r: CompileRecordFacts & { graph: string; requestedAt: string } = { id, graph: 'main', requestedAt: '2026-10-02T09:00:00.000Z', state: rng.pick(states) };
        const finishedAt = rng.pick(times);
        if (finishedAt !== undefined) r.finishedAt = finishedAt;
        records.push(r);
        await fsp.mkdir(path.join(root, 'agents', 'compiles', id), { recursive: true });
        await fsp.writeFile(path.join(root, 'agents', 'compiles', id, 'compile.json'), JSON.stringify(r));
      }
      const mgr = new CompileManager(root, new ProjectStore(root), new Git(root));
      await mgr.load();
      expect(newestSucceeded(records), `seed ${seed}: ${JSON.stringify(records)}`).toBe(mgr.latestBuild()?.id ?? null);
      await mgr.close();
    }
  });
});
