import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeRng } from '../../shared/testHelpers';
import type { UserProfile } from '../contracts';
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
    // a login check never skips a damaged profile (it might hold the login)
    await expect(s.upsertOnLogin({ id: 9, login: 'b' })).rejects.toThrow(ProfileError);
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
