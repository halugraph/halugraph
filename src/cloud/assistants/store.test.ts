/** The files of the connections (spec §13.19 Scopes and tokens): a full list of used tokens, files that cannot be read or removed. */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTree } from '../../server/testSpawn';
import { openAssistantStore, type AssistantStoreOptions } from './store';

const [unlink, open, readFile] = [fsp.unlink, fsp.open, fsp.readFile];
const denied = () => Promise.reject(Object.assign(new Error('EACCES: test'), { code: 'EACCES' }));

describe('the store of connections', () => {
  let dataDir: string;
  let now: number;
  let logs: string[];
  beforeEach(async () => {
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg store ü-'));
    now = 1_000_000;
    logs = [];
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await removeTree(dataDir);
  });
  const start = (o: Partial<AssistantStoreOptions> = {}) => openAssistantStore({ dataDir, clock: { now: () => now }, log: (l) => logs.push(l), ...o });
  const create = (s: Awaited<ReturnType<typeof start>>) => s.create({ userId: 1, client: 'claude', name: 'Claude', scopes: ['projects:read'], sessionId: 's', password: null });
  /** Unlink, or writing too, fails in the folder of the connections. */
  const failing = (what: { unlink?: boolean; open?: boolean }) => {
    const here = (p: unknown) => String(p).includes(`${path.sep}assistants${path.sep}`);
    vi.spyOn(fsp, 'unlink').mockImplementation((p) => (what.unlink && here(p) ? denied() : unlink(p)));
    vi.spyOn(fsp, 'open').mockImplementation((p, ...rest) => (what.open && here(p) ? denied() : open(p, ...rest)));
  };

  it('never forgets a used refresh token: a connection whose list is full gets no new pair', async () => {
    const s = await start({ maxHashes: 3 });
    const { connection, tokens } = await create(s);
    let last = tokens.refresh;
    for (let i = 0; i < 4; i++) {
      const r = await s.refresh(connection.id, last);
      if (typeof r === 'string') throw new Error(`refresh ${i}: ${r}`);
      last = r.tokens.refresh;
      expect(s.find(tokens.refresh)?.kind).toBe(i === 0 ? 'previous' : 'stolen');
    }
    expect(await s.refresh(connection.id, last)).toBe('full');
    expect(s.find(tokens.refresh)?.kind).toBe('stolen');
  });

  it('the same for the tokens of lost answers', async () => {
    const s = await start({ maxHashes: 3 });
    const { connection, tokens } = await create(s);
    let last = tokens.refresh;
    const seen: string[] = [];
    let end: unknown;
    for (let i = 0; i < 9 && end === undefined; i++) {
      const r = await s.refresh(connection.id, last);
      if (typeof r === 'string') end = r;
      else if (i % 2 === 1) last = r.tokens.refresh; // every other answer is lost
      else seen.push(r.tokens.refresh);
    }
    expect(end).toBe('full');
    expect(s.find(seen[0])?.kind).toBe('stolen');
  });

  it('a file that cannot be removed is emptied of its tokens, stays out of a restart and goes later', async () => {
    const s = await start();
    const { connection, tokens } = await create(s);
    failing({ unlink: true });
    expect(await s.end(connection.id)).toEqual({ connection, fileLeft: false });
    const file = path.join(s.dir, `${connection.id}.json`);
    expect(await fsp.readFile(file, 'utf8')).toBe('{"schema":1,"ended":true}\n');
    logs = [];
    const again = await start();
    expect([again.all(), again.find(tokens.access), logs.some((l) => l.includes('connected again'))]).toEqual([[], null, false]);
    vi.restoreAllMocks();
    await again.retryRemovals();
    expect(await fsp.readdir(s.dir)).toEqual([]);
  });

  it('a file that can be neither removed nor changed is told, and said again until it is gone', async () => {
    const s = await start();
    const { connection } = await create(s);
    failing({ unlink: true, open: true });
    expect(await s.end(connection.id)).toEqual({ connection, fileLeft: true });
    const said = () => logs.filter((l) => l.includes(connection.id) && l.includes('would work again')).length;
    expect(said()).toBe(1);
    await s.retryRemovals();
    expect(said()).toBe(1); // (the sweep runs every 5 seconds)
    now += 10 * 60_000;
    await s.retryRemovals();
    expect(said()).toBe(2);
    vi.restoreAllMocks();
    await s.retryRemovals();
    expect(await fsp.readdir(s.dir)).toEqual([]);
  });

  it('a file that cannot be read at the start is read once more; then its connection ends, and does not come back', async () => {
    const s = await start();
    const [a, b] = [await create(s), await create(s)];
    let fails = 1;
    vi.spyOn(fsp, 'readFile').mockImplementation(((p: string, ...rest: []) => {
      if (String(p).includes(a.connection.id) && fails-- > 0) return denied();
      if (String(p).includes(b.connection.id)) return denied();
      return readFile(p, ...rest);
    }) as typeof fsp.readFile);
    const again = await start();
    expect(again.all().map((c) => c.id)).toEqual([a.connection.id]);
    expect(logs.filter((l) => l.includes(b.connection.id) && l.includes('connected again'))).toHaveLength(1);
    vi.restoreAllMocks();
    // readable again: nobody could end it meanwhile, so it stays out
    const later = await start();
    expect([later.all().length, later.find(b.tokens.access)]).toEqual([1, null]);
  });
});
