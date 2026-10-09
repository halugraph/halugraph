import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../../shared/testHelpers';
import type { UserProfile } from '../contracts';
import { PASSWORD_ID_BASE } from './passwords';
import { createUserStore, isUnboundLogin, ProfileError } from './users';
import { fakeClock } from './testTimers';

const WIN = process.platform === 'win32';
let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg users-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const store = (clock = fakeClock()) => createUserStore({ dataDir, clock });
const ok = <T extends { ok: boolean }>(r: T) => {
  if (!r.ok) throw new Error(`expected ok: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
};
const profileFile = (id: number) => path.join(dataDir, 'users', String(id), 'profile.json');

describe.skipIf(WIN)('user store (spec §13.3: identity is the numeric GitHub id) — cloud mode is Linux-only (spec §13)', () => {
  it('creates a profile at the first login with the next sequence number', async () => {
    const clock = fakeClock(Date.UTC(2026, 9, 1, 9));
    const s = store(clock);
    const a = ok(await s.upsertOnLogin({ id: 1234567, login: 'SKMP', name: 'Stefanos', avatarUrl: 'https://avatars.githubusercontent.com/u/1' }));
    expect(a.created).toBe(true);
    expect(a.profile).toEqual({
      schema: 1,
      id: 1234567,
      login: 'skmp',
      name: 'Stefanos',
      avatarUrl: 'https://avatars.githubusercontent.com/u/1',
      seq: 1,
      createdAt: '2026-10-01T09:00:00.000Z',
      lastLoginAt: '2026-10-01T09:00:00.000Z',
      projects: {},
    });
    const b = ok(await s.upsertOnLogin({ id: 42, login: 'some-artist' }));
    expect(b.profile.seq).toBe(2);
    expect(JSON.parse(fs.readFileSync(profileFile(42), 'utf8'))).toEqual(b.profile);
    expect(await s.get(1234567)).toEqual(a.profile);
    expect(await s.get(99)).toBeNull();
  });

  it('keeps profiles 0600 in 0700 folders', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'a' }));
    expect(fs.statSync(path.join(dataDir, 'users')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dataDir, 'users', '7')).mode & 0o777).toBe(0o700);
    expect(fs.statSync(profileFile(7)).mode & 0o777).toBe(0o600);
  });

  it('a later login updates name, avatar and lastLoginAt, never the sequence number', async () => {
    const clock = fakeClock();
    const s = store(clock);
    const first = ok(await s.upsertOnLogin({ id: 7, login: 'a', name: 'A' }));
    clock.advance(60_000);
    const again = ok(await s.upsertOnLogin({ id: 7, login: 'a', name: 'Ä Ü 🎹' }));
    expect(again.created).toBe(false);
    expect(again.profile).toMatchObject({ seq: first.profile.seq, name: 'Ä Ü 🎹', createdAt: first.profile.createdAt });
    expect(again.profile.lastLoginAt).not.toBe(first.profile.lastLoginAt);
  });

  it('keeps only http(s) avatar URLs and plain names', async () => {
    const s = store();
    const p = ok(await s.upsertOnLogin({ id: 7, login: 'a', name: 'x\u0000y', avatarUrl: 'javascript:alert(1)' })).profile;
    expect(p.avatarUrl).toBeUndefined();
    expect(p.name).toBe('xy');
  });

  it('a GitHub rename (same id, new login) updates the profile and the lookups', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'old-name' }));
    const r = ok(await s.upsertOnLogin({ id: 7, login: 'New-Name' }));
    expect(r.profile.login).toBe('new-name');
    expect(await s.byLogin('old-name')).toBeNull();
    expect((await s.byLogin('NEW-name'))?.id).toBe(7);
  });

  it('a login bound to another id is refused with cloud-login-rebound, without using a sequence number', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'alice' }));
    expect(await s.upsertOnLogin({ id: 8, login: 'Alice' })).toEqual({ ok: false, code: 'cloud-login-rebound', boundTo: 7 });
    expect(await s.get(8)).toBeNull();
    expect(ok(await s.upsertOnLogin({ id: 9, login: 'bob' })).profile.seq).toBe(2);
  });

  it('rebind releases the login: the new owner gets in; the old owner gets their own login back at their next login', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'alice' }));
    const released = await s.releaseLogin('ALICE');
    expect(released?.id).toBe(7);
    expect(isUnboundLogin(released!.login)).toBe(true);
    expect(await s.byLogin('alice')).toBeNull();
    const fresh = ok(await s.upsertOnLogin({ id: 8, login: 'alice' }));
    expect(fresh).toMatchObject({ created: true, profile: { seq: 2, login: 'alice' } });
    const back = ok(await s.upsertOnLogin({ id: 7, login: 'alice-2' }));
    expect(back.profile).toMatchObject({ seq: 1, login: 'alice-2' });
    expect(await s.releaseLogin('nobody')).toBeNull();
    expect(await s.releaseLogin('not a login')).toBeNull();
  });

  it('*(featured, spec §13.16 Artist profile)* every other profile writer keeps the artist fields: a sign-in, a GitHub rename with a new name, releaseLogin, the sign-in after a rebind, a password sign-in', async () => {
    const s = store();
    const artist = { artistName: 'Ann Lee', homepage: 'https://ann.example/', noFeature: true as const, artistUpdatedAt: '2026-10-09T10:00:00.000Z' };
    const keeps = (p: UserProfile | null | undefined) => expect(p).toMatchObject(artist);
    ok(await s.upsertOnLogin({ id: 7, login: 'ann', name: 'Ann' }));
    await s.update(7, (cur) => ({ ...cur, ...artist }));
    keeps(ok(await s.upsertOnLogin({ id: 7, login: 'ann' })).profile);
    const renamed = ok(await s.upsertOnLogin({ id: 7, login: 'ann-lee', name: 'A. Lee' })).profile;
    expect(renamed).toMatchObject({ login: 'ann-lee', name: 'A. Lee' });
    keeps(renamed);
    keeps(await s.releaseLogin('ann-lee'));
    keeps(await s.get(7));
    keeps(ok(await s.upsertOnLogin({ id: 7, login: 'ann-lee-2' })).profile);
    keeps(await s.get(7));
    const pw = ok(await s.upsertPasswordLogin('bob')).profile;
    await s.update(pw.id, (cur) => ({ ...cur, ...artist }));
    keeps(ok(await s.upsertPasswordLogin('BOB')).profile);
    keeps(await s.get(pw.id));
  });

  it('never reuses a sequence number, even after a profile is removed', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 1, login: 'a' }));
    ok(await s.upsertOnLogin({ id: 2, login: 'b' }));
    fs.rmSync(path.join(dataDir, 'users', '2'), { recursive: true });
    expect(ok(await s.upsertOnLogin({ id: 3, login: 'c' })).profile.seq).toBe(3);
    // a lost counter file falls back to the highest number in use
    fs.rmSync(path.join(dataDir, 'users', '.seq'));
    expect(ok(await s.upsertOnLogin({ id: 4, login: 'd' })).profile.seq).toBe(4);
  });

  it('allocates unique numbers under concurrency, also across store instances (seeded)', async () => {
    const seed = 2026;
    const rng = makeRng(seed);
    const a = store();
    const b = store();
    const ids = Array.from({ length: 30 }, (_, i) => 100 + i);
    const calls = ids.flatMap((id) => [id, id]).map((id) => (rng.chance(0.5) ? a : b).upsertOnLogin({ id, login: `u${id}` }));
    const results = (await Promise.all(calls)).map(ok);
    expect(results.filter((r) => r.created), `seed ${seed}`).toHaveLength(30);
    const seqs = new Set((await a.list()).map((p) => p.seq));
    expect(seqs.size).toBe(30);
    expect([...seqs].sort((x, y) => x - y)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it('update is an atomic read-modify-write that cannot change the id or the number', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'a' }));
    const rec = { id: '0123456789ab', slug: 'my-synth', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' };
    const p = await s.update(7, (cur) => ({ ...cur, projects: { ...cur.projects, [rec.id]: rec } }));
    expect(p.projects[rec.id]).toEqual(rec);
    expect((await s.get(7))?.projects[rec.id]).toEqual(rec);
    await expect(s.update(7, (cur) => ({ ...cur, seq: 99 }))).rejects.toThrow(/seq/);
    await expect(s.update(7, (cur) => ({ ...cur, id: 8 }))).rejects.toThrow(/id/);
    await expect(s.update(8, (cur) => cur)).rejects.toThrow(/no profile/);
    // concurrent updates do not lose each other
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        s.update(7, (cur) => ({ ...cur, projects: { ...cur.projects, [`00000000000${i}`]: { ...rec, id: `00000000000${i}`, slug: `p${i}` } } })),
      ),
    );
    expect(Object.keys((await s.get(7))!.projects)).toHaveLength(11);
  });

  it('finds a project by its preview id', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'a' }));
    const rec = { id: '0123456789ab', slug: 'synth', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' };
    await s.update(7, (cur) => ({ ...cur, projects: { [rec.id]: rec } }));
    expect(await s.byPreviewId('abcdefghijklmnop')).toMatchObject({ user: { id: 7 }, project: rec });
    expect(await s.byPreviewId('ABCDEFGHIJKLMNOP')).toBeNull();
    expect(await s.byPreviewId('zzzzzzzzzzzzzzzz')).toBeNull();
    expect(await s.byPreviewId('../../etc/passwd')).toBeNull();
    // a hand-damaged record never matches a host that is not a preview id
    await s.update(7, (cur) => ({ ...cur, projects: { ...cur.projects, '0123456789ac': { ...rec, id: '0123456789ac', previewId: 'NOT-AN-ID' } } }));
    expect(await s.byPreviewId('NOT-AN-ID')).toBeNull();
  });

  it('ownPreview: the slug and login of the user\'s own project with that preview id; null for anyone else\'s, an unknown user, a rotated id (spec §13.7)', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'a' }));
    ok(await s.upsertOnLogin({ id: 8, login: 'b' }));
    const mine = { id: '0123456789ab', slug: 'synth', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' };
    const theirs = { id: '0123456789ac', slug: 'drums', previewId: 'bbbbbbbbbbbbbbbb', createdAt: '2026-10-01T00:00:00.000Z' };
    await s.update(7, (cur) => ({ ...cur, projects: { [mine.id]: mine } }));
    await s.update(8, (cur) => ({ ...cur, projects: { [theirs.id]: theirs } }));
    expect(await s.ownPreview!(7, mine.previewId)).toEqual({ slug: 'synth', login: 'a' });
    expect(await s.ownPreview!(7, theirs.previewId)).toBeNull();
    expect(await s.ownPreview!(8, mine.previewId)).toBeNull();
    expect(await s.ownPreview!(9, mine.previewId)).toBeNull();
    for (const bad of ['ABCDEFGHIJKLMNOP', '../../etc/passwd', '', 'abcdefghijklmnopq']) expect(await s.ownPreview!(7, bad), bad).toBeNull();
    // rotated: the old id is nobody's at once, the new one is the owner's
    await s.update(7, (cur) => ({ ...cur, projects: { [mine.id]: { ...mine, previewId: 'cccccccccccccccc' } } }));
    expect(await s.ownPreview!(7, mine.previewId)).toBeNull();
    expect(await s.ownPreview!(7, 'cccccccccccccccc')).toEqual({ slug: 'synth', login: 'a' });
    // trashed (the record is gone) and a profile that cannot be read: null, never a throw
    await s.update(7, (cur) => ({ ...cur, projects: {} }));
    expect(await s.ownPreview!(7, 'cccccccccccccccc')).toBeNull();
    fs.writeFileSync(profileFile(8), '{oops');
    expect(await s.ownPreview!(8, theirs.previewId)).toBeNull();
  });

  it('ownPreview costs one stat on a warm cache and clones nothing; another process\'s edit is seen at once', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'a' }));
    const rec = { id: '0123456789ab', slug: 'synth', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' };
    await s.update(7, (cur) => ({ ...cur, projects: { [rec.id]: rec } }));
    expect(await s.ownPreview!(7, rec.previewId)).not.toBeNull(); // warms the cache
    const stats = vi.spyOn(fsp, 'stat');
    const reads = vi.spyOn(fsp, 'readFile');
    const clones = vi.spyOn(globalThis, 'structuredClone');
    try {
      for (let i = 0; i < 10; i++) expect(await s.ownPreview!(7, rec.previewId)).toEqual({ slug: 'synth', login: 'a' });
      expect(stats.mock.calls.length).toBe(10);
      expect(reads).not.toHaveBeenCalled();
      expect(clones).not.toHaveBeenCalled();
      // the host CLI (another process) rotates it: the next call sees the file changed
      const other = createUserStore({ dataDir, clock: fakeClock() });
      await other.update(7, (cur) => ({ ...cur, projects: { [rec.id]: { ...rec, previewId: 'dddddddddddddddd' } } }));
      expect(await s.ownPreview!(7, rec.previewId)).toBeNull();
    } finally {
      stats.mockRestore();
      reads.mockRestore();
      clones.mockRestore();
    }
  });

  it('sees edits made by another process (the host CLI)', async () => {
    const s = store();
    const p = ok(await s.upsertOnLogin({ id: 7, login: 'a' })).profile;
    expect((await s.get(7))?.name).toBeUndefined();
    const edited: UserProfile = { ...p, name: 'Edited' };
    fs.writeFileSync(profileFile(7) + '.x', JSON.stringify(edited));
    fs.renameSync(profileFile(7) + '.x', profileFile(7));
    expect((await s.get(7))?.name).toBe('Edited');
  });

  it('refuses a newer schema and a damaged profile instead of guessing', async () => {
    const s = store();
    const p = ok(await s.upsertOnLogin({ id: 7, login: 'a' })).profile;
    fs.writeFileSync(profileFile(7), JSON.stringify({ ...p, schema: 2 }));
    await expect(s.get(7)).rejects.toThrow(ProfileError);
    await expect(s.get(7)).rejects.toThrow(/newer/);
    fs.writeFileSync(profileFile(7), '{not json');
    await expect(s.get(7)).rejects.toThrow(/profile\.json/);
    fs.writeFileSync(profileFile(7), JSON.stringify({ ...p, id: 8 }));
    await expect(s.get(7)).rejects.toThrow(/id/);
    // a login check never skips a damaged profile that may hold the login being checked …
    await expect(s.upsertOnLogin({ id: 9, login: 'a' })).rejects.toThrow(ProfileError);
    // … nor the identity's own damaged profile; any other login goes ahead (D4)
    await expect(s.upsertOnLogin({ id: 7, login: 'zz' })).rejects.toThrow(ProfileError);
    expect(ok(await s.upsertOnLogin({ id: 9, login: 'b' })).profile.seq).toBe(2);
  });

  describe('a bad profile is skipped by every listing and reported (D4, findings #7 / #14)', () => {
    async function seeded() {
      const logs: string[] = [];
      const s = createUserStore({ dataDir, clock: fakeClock(), log: (l) => logs.push(l) });
      ok(await s.upsertOnLogin({ id: 7, login: 'alice' }));
      ok(await s.upsertOnLogin({ id: 8, login: 'bob' }));
      const carol = ok(await s.upsertOnLogin({ id: 9, login: 'carol' })).profile;
      const rec = { id: '0123456789ab', slug: 'synth', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' };
      await s.update(8, (cur) => ({ ...cur, projects: { [rec.id]: rec } }));
      return { s, logs, carol, rec };
    }

    it('checkProfiles names every unreadable, damaged or newer-schema profile; a good store has none', async () => {
      const { s, carol } = await seeded();
      expect(await s.checkProfiles()).toEqual([]);
      fs.writeFileSync(profileFile(9), JSON.stringify({ ...carol, schema: 2 }));
      fs.mkdirSync(path.join(dataDir, 'users', '10'));
      fs.writeFileSync(profileFile(10), '{"schema":1,"id":10,"login":"dave","seq');
      const problems = await s.checkProfiles();
      expect(problems).toEqual([
        { id: 9, file: profileFile(9), kind: 'newer-schema', message: expect.stringMatching(/profile\.json: written by a newer halugraph \(schema 2\)/) },
        { id: 10, file: profileFile(10), kind: 'damaged', message: expect.stringContaining('not valid JSON') },
      ]);
    });

    it.skipIf(process.getuid?.() === 0)('an unreadable profile is a problem of its own kind (not run as root: root reads 0000 files)', async () => {
      const { s } = await seeded();
      fs.chmodSync(profileFile(7), 0);
      try {
        expect(await s.checkProfiles()).toEqual([{ id: 7, file: profileFile(7), kind: 'unreadable', message: expect.stringContaining(profileFile(7)) }]);
        expect((await s.list()).map((p) => p.id)).toEqual([8, 9]);
      } finally {
        fs.chmodSync(profileFile(7), 0o600);
      }
    });

    it('list, byPreviewId and byLogin skip a bad profile of someone else and log it once', async () => {
      const { s, logs, carol, rec } = await seeded();
      fs.writeFileSync(profileFile(9), JSON.stringify({ ...carol, schema: 2 }));
      expect((await s.list()).map((p) => p.id)).toEqual([7, 8]);
      expect(await s.byPreviewId('abcdefghijklmnop')).toMatchObject({ user: { id: 8 }, project: rec });
      expect((await s.byLogin('alice'))?.id).toBe(7);
      expect(await s.byLogin('nobody')).toBeNull();
      expect((await s.scan()).problems.map((p) => p.id)).toEqual([9]);
      expect(logs.filter((l) => l.includes(profileFile(9)))).toHaveLength(1);
      // the lookup of the login a damaged profile may hold fails loudly instead of answering "no such user"
      await expect(s.byLogin('carol')).rejects.toThrow(/9\/profile\.json/);
      // a new login still works
      expect(ok(await s.upsertOnLogin({ id: 11, login: 'erin' })).profile.seq).toBe(4);
    });
  });

  describe('a bad profile with no readable login pauses new bindings of a login (round 4, decision d)', () => {
    async function seeded() {
      const s = createUserStore({ dataDir, clock: fakeClock(), log: () => undefined });
      ok(await s.upsertOnLogin({ id: 7, login: 'alice' }));
      const carol = ok(await s.upsertOnLogin({ id: 9, login: 'carol' })).profile;
      return { s, carol };
    }
    const damages: [string, (carol: UserProfile) => void][] = [
      ['empty', () => fs.writeFileSync(profileFile(9), '')],
      ['garbage bytes', () => fs.writeFileSync(profileFile(9), Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x7b]))],
      ['truncated before the login', () => fs.writeFileSync(profileFile(9), '{"schema":1,"id":9,"lo')],
      ['valid JSON without a login', (c) => fs.writeFileSync(profileFile(9), JSON.stringify({ ...c, login: 5 }))],
    ];
    for (const [what, damage] of damages) {
      it(`${what}: a first login of another id is refused (sign-in paused), not bound to a fresh profile`, async () => {
        const { s, carol } = await seeded();
        damage(carol);
        const e = await s.upsertOnLogin({ id: 99, login: 'carol' }).catch((x: unknown) => x);
        expect(e).toBeInstanceOf(ProfileError);
        expect((e as ProfileError).message).toMatch(/sign-in.*paused/i);
        expect((e as ProfileError).id).toBe(9);
        // no profile 99 was written
        expect(fs.existsSync(path.join(dataDir, 'users', '99'))).toBe(false);
        // any new login is paused (the profile may hold any of them) …
        await expect(s.upsertOnLogin({ id: 100, login: 'zoe' })).rejects.toThrow(/paused/);
        // … and so is a rename (a login bound anew); a known user with the same login still signs in
        await expect(s.upsertOnLogin({ id: 7, login: 'alice2' })).rejects.toThrow(/paused/);
        expect(ok(await s.upsertOnLogin({ id: 7, login: 'alice' })).created).toBe(false);
      });
    }

    it.skipIf(process.getuid?.() === 0)('an unreadable profile (mode 0000) pauses a first login too (not run as root: root reads 0000 files)', async () => {
      const { s } = await seeded();
      fs.chmodSync(profileFile(9), 0);
      try {
        await expect(s.upsertOnLogin({ id: 99, login: 'carol' })).rejects.toThrow(/paused/);
      } finally {
        fs.chmodSync(profileFile(9), 0o600);
      }
    });

    it('a newer-schema profile whose login is spelled with \\u escapes still holds it', async () => {
      const { s, carol } = await seeded();
      fs.writeFileSync(profileFile(9), JSON.stringify({ ...carol, schema: 2 }).replace('"carol"', '"\\u0063arol"'));
      expect(fs.readFileSync(profileFile(9), 'utf8')).not.toContain('"carol"');
      await expect(s.upsertOnLogin({ id: 99, login: 'carol' })).rejects.toThrow(ProfileError);
      await expect(s.byLogin('carol')).rejects.toThrow(/9\/profile\.json/);
      // its login is readable, so other logins go ahead
      expect(ok(await s.upsertOnLogin({ id: 100, login: 'zoe' })).profile.seq).toBe(3);
    });

    it('a number a bad profile holds is never handed out again, even with .seq damaged', async () => {
      const { s, carol } = await seeded();
      // carol (seq 2) is now a newer schema with a readable seq; .seq is lost
      fs.writeFileSync(profileFile(9), JSON.stringify({ ...carol, schema: 2 }));
      fs.writeFileSync(path.join(dataDir, 'users', '.seq'), 'garbage');
      expect(ok(await s.upsertOnLogin({ id: 100, login: 'zoe' })).profile.seq).toBe(3);
    });

    it('with .seq lost and a bad profile whose number cannot be read, no number is handed out', async () => {
      const { s, carol } = await seeded();
      fs.writeFileSync(profileFile(9), JSON.stringify({ ...carol, schema: 2, seq: 'two' }));
      fs.rmSync(path.join(dataDir, 'users', '.seq'));
      await expect(s.upsertOnLogin({ id: 100, login: 'zoe' })).rejects.toThrow(/number/);
      expect(fs.existsSync(path.join(dataDir, 'users', '100'))).toBe(false);
      // with the counter there, the counter is enough
      fs.writeFileSync(path.join(dataDir, 'users', '.seq'), '2\n');
      expect(ok(await s.upsertOnLogin({ id: 100, login: 'zoe' })).profile.seq).toBe(3);
    });

    it('scan names the readable login of a bad profile (the CLI’s hint), checkProfiles keeps its four fields', async () => {
      const { s, carol } = await seeded();
      fs.writeFileSync(profileFile(9), JSON.stringify({ ...carol, schema: 2 }));
      expect((await s.scan()).problems).toEqual([expect.objectContaining({ id: 9, login: 'carol', kind: 'newer-schema' })]);
      expect(Object.keys((await s.checkProfiles())[0]).sort()).toEqual(['file', 'id', 'kind', 'message']);
      fs.writeFileSync(profileFile(9), '');
      expect((await s.scan()).problems[0].login).toBeUndefined();
    });
  });

  it('ignores folders that are not GitHub ids', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'a' }));
    fs.mkdirSync(path.join(dataDir, 'users', 'not-an-id'));
    fs.mkdirSync(path.join(dataDir, 'users', '0'));
    expect((await s.list()).map((p) => p.id)).toEqual([7]);
    expect(await s.get(-1)).toBeNull();
    expect(await s.get(1.5)).toBeNull();
  });

  it('refuses an identity whose login cannot be a GitHub login', async () => {
    const s = store();
    await expect(s.upsertOnLogin({ id: 7, login: '../etc' })).rejects.toThrow(/login/);
    await expect(s.upsertOnLogin({ id: 0, login: 'a' })).rejects.toThrow(/id/);
  });

  it('works without the users folder', async () => {
    const s = store();
    expect(await s.list()).toEqual([]);
    expect(await s.byLogin('a')).toBeNull();
  });
});

describe.skipIf(WIN)('password users (spec §13.3 Password sign-in: ids 2^50 + n) — cloud mode is Linux-only (spec §13)', () => {
  it('the first sign-in creates a profile with source password and the id 2^50 + n (n its sequence number)', async () => {
    const clock = fakeClock(Date.UTC(2026, 9, 2, 9));
    const s = store(clock);
    ok(await s.upsertOnLogin({ id: 1234567, login: 'skmp' }));
    const a = ok(await s.upsertPasswordLogin('Alice'));
    expect(a.created).toBe(true);
    expect(a.profile).toEqual({
      schema: 1,
      id: PASSWORD_ID_BASE + 2,
      login: 'alice',
      seq: 2,
      createdAt: '2026-10-02T09:00:00.000Z',
      lastLoginAt: '2026-10-02T09:00:00.000Z',
      projects: {},
      source: 'password',
    });
    expect(String(a.profile.id)).toBe('1125899906842626');
    expect(JSON.parse(fs.readFileSync(profileFile(a.profile.id), 'utf8'))).toEqual(a.profile);
    expect(fs.statSync(profileFile(a.profile.id)).mode & 0o777).toBe(0o600);
    expect(await s.get(a.profile.id)).toEqual(a.profile);
    expect((await s.byLogin('ALICE'))?.id).toBe(a.profile.id);
    expect((await s.list()).map((p) => p.login)).toEqual(['skmp', 'alice']);
  });

  it('a later sign-in finds the same profile (updates lastLoginAt only); the login is bound to that id', async () => {
    const clock = fakeClock();
    const s = store(clock);
    const first = ok(await s.upsertPasswordLogin('bob'));
    clock.advance(60_000);
    const again = ok(await s.upsertPasswordLogin('BOB'));
    expect(again.created).toBe(false);
    expect(again.profile).toEqual({ ...first.profile, lastLoginAt: new Date(clock.now()).toISOString() });
  });

  it('removing a user from the ACL and adding the same login later gives them their workspace back (same id)', async () => {
    const s = store();
    const first = ok(await s.upsertPasswordLogin('carol'));
    ok(await s.upsertPasswordLogin('dave'));
    // (the ACL is the operator's: the profile stays whatever the file says)
    expect(ok(await s.upsertPasswordLogin('carol')).profile.id).toBe(first.profile.id);
  });

  it('ids are never reused: a removed profile’s number (and so its id) is never handed out again', async () => {
    const s = store();
    const a = ok(await s.upsertPasswordLogin('a1'));
    const b = ok(await s.upsertPasswordLogin('b1'));
    fs.rmSync(path.join(dataDir, 'users', String(b.profile.id)), { recursive: true });
    const c = ok(await s.upsertPasswordLogin('c1'));
    expect(new Set([a.profile.id, b.profile.id, c.profile.id]).size).toBe(3);
    expect(c.profile.id).toBe(PASSWORD_ID_BASE + 3);
    // and a GitHub login after them takes the next number, its own id
    const g = ok(await s.upsertOnLogin({ id: 99, login: 'gh-user' }));
    expect(g.profile).toMatchObject({ id: 99, seq: 4 });
    expect(g.profile.source).toBeUndefined();
  });

  it('a login bound to a GitHub profile is refused (cloud-login-rebound), and a GitHub sign-in of a password login too', async () => {
    const s = store();
    ok(await s.upsertOnLogin({ id: 7, login: 'skmp' }));
    expect(await s.upsertPasswordLogin('SKMP')).toEqual({ ok: false, code: 'cloud-login-rebound', boundTo: 7 });
    const pw = ok(await s.upsertPasswordLogin('erin'));
    expect(await s.upsertOnLogin({ id: 8, login: 'erin' })).toEqual({ ok: false, code: 'cloud-login-rebound', boundTo: pw.profile.id });
    // users rebind parks the GitHub profile's login; then the password user can have it
    await s.releaseLogin('skmp');
    expect(ok(await s.upsertPasswordLogin('skmp')).created).toBe(true);
  });

  it('allocates unique ids under concurrency, also across store instances (seeded)', async () => {
    const seed = 50;
    const rng = makeRng(seed);
    const a = store();
    const b = store();
    const logins = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const results = (await Promise.all(logins.flatMap((l) => [l, l.toUpperCase()]).map((l) => (rng.chance(0.5) ? a : b).upsertPasswordLogin(l)))).map(ok);
    expect(results.filter((r) => r.created), `seed ${seed}`).toHaveLength(20);
    const ids = new Set((await a.list()).map((p) => p.id));
    expect(ids.size).toBe(20);
    for (const id of ids) expect(id).toBeGreaterThan(PASSWORD_ID_BASE);
  });

  it('a damaged profile this sign-in may concern answers cloud-profile-damaged (never a guess)', async () => {
    const s = store();
    const f = ok(await s.upsertPasswordLogin('frank'));
    fs.writeFileSync(profileFile(f.profile.id), JSON.stringify({ ...f.profile, schema: 2 }));
    expect(await s.upsertPasswordLogin('frank')).toMatchObject({ ok: false, code: 'cloud-profile-damaged', boundTo: f.profile.id });
    // a bad profile whose login cannot be read pauses new bindings; known logins still sign in
    fs.writeFileSync(profileFile(f.profile.id), JSON.stringify(f.profile));
    const g = ok(await s.upsertPasswordLogin('grace'));
    fs.writeFileSync(profileFile(g.profile.id), '');
    expect(await s.upsertPasswordLogin('heidi')).toMatchObject({ ok: false, code: 'cloud-profile-damaged', message: expect.stringMatching(/paused/) });
    expect(ok(await s.upsertPasswordLogin('frank')).created).toBe(false);
    // with .seq lost and that bad profile's number unknown: no number is handed out
    fs.rmSync(path.join(dataDir, 'users', '.seq'));
    expect(await s.upsertPasswordLogin('heidi')).toMatchObject({ ok: false, code: 'cloud-profile-damaged' });
  });

  it('refuses a login that is not a valid login', async () => {
    const s = store();
    for (const l of ['../etc', '', '_unbound-5', 'a b', 'x'.repeat(40)]) await expect(s.upsertPasswordLogin(l), l).rejects.toThrow(/login/);
  });

  it('profile.json keeps source and range together: a password profile below 2^50, a GitHub one above, or another source is damaged', async () => {
    const s = store();
    const p = ok(await s.upsertPasswordLogin('ivan'));
    const good = p.profile;
    fs.writeFileSync(profileFile(good.id), JSON.stringify({ ...good, source: 'github' }));
    await expect(s.get(good.id)).rejects.toThrow(/source/);
    fs.writeFileSync(profileFile(good.id), JSON.stringify({ ...good, source: 'ldap' }));
    await expect(s.get(good.id)).rejects.toThrow(/source/);
    fs.writeFileSync(profileFile(good.id), JSON.stringify({ ...good, source: undefined }));
    await expect(s.get(good.id)).rejects.toThrow(/source/);
    fs.writeFileSync(profileFile(good.id), JSON.stringify(good));
    const judy = ok(await s.upsertOnLogin({ id: 5, login: 'judy' })).profile;
    fs.writeFileSync(profileFile(5), JSON.stringify({ ...judy, source: 'password' }));
    await expect(s.get(5)).rejects.toThrow(/source/);
    fs.writeFileSync(profileFile(5), JSON.stringify({ ...judy, source: 'github' }));
    await expect(s.get(5)).resolves.toMatchObject({ source: 'github' });
  });

  it('update cannot change the source; a GitHub id in the password range is refused at sign-in', async () => {
    const s = store();
    const p = ok(await s.upsertPasswordLogin('kim'));
    await expect(s.update(p.profile.id, (x) => ({ ...x, source: 'github' }))).rejects.toThrow(/source/);
    await expect(s.update(p.profile.id, (x) => ({ ...x, login: 'kim2' }))).resolves.toMatchObject({ login: 'kim2', source: 'password' });
    await expect(s.upsertOnLogin({ id: PASSWORD_ID_BASE + 9, login: 'mallory' })).rejects.toThrow(/GitHub id/);
    await expect(s.upsertOnLogin({ id: PASSWORD_ID_BASE, login: 'mallory' })).rejects.toThrow(/GitHub id/);
  });
});

describe.skipIf(WIN)('loginIndex (spec §13.13 Serving: the owner of a published site, all in memory) — cloud mode is Linux-only (spec §13)', () => {
  it('maps logins to profiles; rebuilt at most once a second, and only when a profile changed', async () => {
    const clock = fakeClock();
    const s = store(clock);
    ok(await s.upsertOnLogin({ id: 1, login: 'skmp' }));
    ok(await s.upsertPasswordLogin('anna'));
    const a = await s.loginIndex();
    expect([...a.byLogin.keys()].sort()).toEqual(['anna', 'skmp']);
    expect(a.byLogin.get('skmp')!.id).toBe(1);
    expect(a.maybeDamaged.has('skmp')).toBe(false);
    expect(a.maybeDamaged.size).toBe(0);
    // a change made elsewhere (the host CLI writes the file): within the second, the same index
    fs.writeFileSync(profileFile(1), JSON.stringify({ ...a.byLogin.get('skmp')!, login: 'skmp-elsewhere' }));
    expect(await s.loginIndex()).toBe(a);
    clock.advance(1000);
    const b = await s.loginIndex();
    expect([...b.byLogin.keys()].sort()).toEqual(['anna', 'skmp-elsewhere']);
    // nothing changed: not rebuilt (the same object)
    clock.advance(5000);
    expect(await s.loginIndex()).toBe(b);
  });

  it("this store's own writes show at once (a dashboard rename: the old address 404s at once, spec §13.13), without a rescan", async () => {
    const clock = fakeClock();
    const s = store(clock);
    ok(await s.upsertOnLogin({ id: 1, login: 'skmp' }));
    const a = await s.loginIndex();
    expect(a.byLogin.get('skmp')!.projects).toEqual({});
    // a project added and a login renamed by this gateway, in the same second
    await s.update(1, (p) => ({ ...p, projects: { aaaaaaaaaaaa: { id: 'aaaaaaaaaaaa', slug: 'synth', previewId: 'abcdefghijklmnop', createdAt: '2026-10-01T00:00:00.000Z' } } }));
    const b = await s.loginIndex();
    expect(b).not.toBe(a);
    expect(b.byLogin.get('skmp')!.projects.aaaaaaaaaaaa.slug).toBe('synth');
    expect(a.byLogin.get('skmp')!.projects).toEqual({}); // an index already handed out never changes
    ok(await s.upsertOnLogin({ id: 1, login: 'skmp2' }));
    const c = await s.loginIndex();
    expect([...c.byLogin.keys()]).toEqual(['skmp2']);
  });

  it('a profile that cannot be read: the login its JSON or text names may be held by it (maybeDamaged), never another user\'s site', async () => {
    const clock = fakeClock();
    const s = store(clock);
    const bob = ok(await s.upsertOnLogin({ id: 2, login: 'bob' })).profile;
    ok(await s.upsertOnLogin({ id: 3, login: 'carol' }));
    fs.writeFileSync(profileFile(2), JSON.stringify({ ...bob, schema: 9 }));
    clock.advance(1000);
    const i = await s.loginIndex();
    expect([...i.byLogin.keys()]).toEqual(['carol']);
    expect(i.maybeDamaged.has('bob')).toBe(true);
    expect(i.maybeDamaged.has('carol')).toBe(false);
    expect(i.maybeDamaged.has('dave')).toBe(false);
    // garbage that still names a login as a JSON string
    fs.writeFileSync(profileFile(2), '{"login": "bob", "id": ');
    clock.advance(1000);
    expect((await s.loginIndex()).maybeDamaged.has('bob')).toBe(true);
    expect((await s.loginIndex()).maybeDamaged.has('dave')).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('an unreadable profile may hold any login that no good profile holds (not run as root: root reads 0000 files)', async () => {
    const clock = fakeClock();
    const s = store(clock);
    ok(await s.upsertOnLogin({ id: 2, login: 'bob' }));
    ok(await s.upsertOnLogin({ id: 3, login: 'carol' }));
    fs.chmodSync(profileFile(2), 0o000);
    try {
      clock.advance(1000);
      const i = await s.loginIndex();
      expect(i.byLogin.has('carol')).toBe(true);
      expect(i.maybeDamaged.has('bob')).toBe(true);
      expect(i.maybeDamaged.has('anyone')).toBe(true);
    } finally {
      fs.chmodSync(profileFile(2), 0o600);
    }
  });

  it('concurrent callers share one rebuild', async () => {
    const clock = fakeClock();
    const s = store(clock);
    ok(await s.upsertOnLogin({ id: 1, login: 'skmp' }));
    const [a, b, c] = await Promise.all([s.loginIndex(), s.loginIndex(), s.loginIndex()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
  });
});
