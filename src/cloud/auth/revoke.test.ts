import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudWorkspace, WorkspaceStatus } from '../../shared/cloudApi';
import type { AclEntry, AclLoad, AclSource, AssistantAccess, AuditLog, CloudConfig, GithubIdentity, SessionEndReason, UserProfile, WorkspaceManager } from '../contracts';
import { createWorkspaceManager } from '../gateway/workspaces';
import { fakeSupervisor, fakeWsd } from '../testing/serviceFakes';
import { aclEntryFingerprint, createAclSource } from './acl';
import { createAuditLog } from './audit';
import { beginHostAudit, hostAuditDir } from './hostAudit';
import { readRevocation, requestRevocation, REVOCATION_STOP_WAIT_MS, revocationBlocksLogin, revocationsDir, startRevocation } from './revoke';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
import { hashPasswordSync } from './passwords';
import { manualTimers } from './testTimers';
import { createUserStore } from './users';

const LINUX_ONLY = process.platform === 'win32';
const KEY = new Uint8Array(32).fill(3);

let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-revoke-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

function fakeWorkspaces(running: number[]) {
  const state = new Map<number, CloudWorkspace['status']>(running.map((id) => [id, 'running']));
  const stops: { id: number; reason: string }[] = [];
  const ws = {
    status: (id: number): CloudWorkspace => ({ status: state.get(id) ?? 'stopped', since: '2026-10-01T00:00:00.000Z' }),
    async stop(id: number, reason: string) {
      stops.push({ id, reason });
      state.set(id, 'stopped');
    },
  } as unknown as WorkspaceManager;
  return { ws, stops, state };
}

/**
 * A workspace manager with the real one's stop / restart race (gateway/workspaces.ts): `stop` joins a stop in flight;
 * a wsd failure resolves with `failed` / `stop-failed`; `restart` stops, then starts only when the ACL allows.
 */
function raceWorkspaces(acl: Pick<AclSource, 'decide'>, who: GithubIdentity, initial: WorkspaceStatus = 'running') {
  let status: WorkspaceStatus = initial;
  let reason: string | undefined;
  let gate: Promise<void> | null = null;
  let open: () => void = () => undefined;
  let inFlight: Promise<void> | null = null;
  let failStops = 0;
  const stops: string[] = [];
  const set = (s: WorkspaceStatus, r?: string) => {
    status = s;
    reason = r;
  };
  const stopNow = (r: string): Promise<void> => {
    if (inFlight) return inFlight;
    stops.push(r);
    set('stopping', r);
    inFlight = (async () => {
      if (gate) await gate;
      if (failStops > 0) {
        failStops--;
        set('failed', 'stop-failed');
      } else set('stopped', r);
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  const ws = {
    status: (): CloudWorkspace => ({ status, since: '2026-10-01T00:00:00.000Z', ...(reason !== undefined && status !== 'running' ? { reason } : {}) }),
    stop: (_id: number, r: string) => stopNow(r),
  } as unknown as WorkspaceManager;
  return {
    ws,
    stops,
    status: () => status,
    hold() {
      gate = new Promise<void>((r) => (open = r));
    },
    release() {
      gate = null;
      open();
    },
    failNextStops(n: number) {
      failStops = n;
    },
    /** "Restart workspace": stop, then start — refused when the ACL no longer allows the user. */
    async restart() {
      await stopNow('restart');
      if (acl.decide(who).allowed) set('running');
      else set('failed', 'acl');
    },
    /** Something brought it back (a start that passed its checks before the revocation). */
    cameBack() {
      set('running');
    },
  };
}

/** A valid load of `users` (GitHub entries by default). */
const loadOf = (users: AclEntry[], sha = 'sha-a'): AclLoad => ({ ok: true, acl: { version: 1, users }, sha256: sha, loadedAt: 0 });
const BOB = { id: 7, login: 'bob' };

describe.skipIf(LINUX_ONLY)('revocation markers (users revoke / rebind) — cloud mode is Linux-only (spec §13)', () => {
  it('a pending revoke blocks logins; once handled it blocks until the user’s own entry changes', async () => {
    const timers = manualTimers();
    await requestRevocation(dataDir, { id: 7, login: 'bob', kind: 'revoke' }, timers.clock);
    expect(await readRevocation(dataDir, 7)).toMatchObject({ id: 7, login: 'bob', kind: 'revoke', requestedAt: expect.any(String) });
    const bobEntry: AclEntry = { github: 'bob', role: 'user', overrides: {} };
    const load = loadOf([bobEntry]);
    expect(await revocationBlocksLogin(dataDir, BOB, load)).toBe(true);
    expect(await revocationBlocksLogin(dataDir, { id: 8, login: 'carol' }, load)).toBe(false);
    // handled against bob's entry: another user's entry, a new file — still blocked; bob's own entry changed — free
    const marker = (await readRevocation(dataDir, 7))!;
    const handled = { ...marker, handledAt: marker.requestedAt, aclSha256: 'sha-a', aclEntry: aclEntryFingerprint(load.ok ? load.acl : { version: 1, users: [] }, BOB) };
    fs.writeFileSync(path.join(revocationsDir(dataDir), '7.json'), JSON.stringify(handled));
    expect(await revocationBlocksLogin(dataDir, BOB, loadOf([bobEntry, { github: 'carol', role: 'admin', id: 8, overrides: {} }], 'sha-b'))).toBe(true);
    expect(await revocationBlocksLogin(dataDir, BOB, { ok: false, error: 'invalid', sha256: 'sha-c', loadedAt: 0 })).toBe(true);
    expect(await readRevocation(dataDir, 7)).not.toBeNull();
    expect(await revocationBlocksLogin(dataDir, BOB, loadOf([{ ...bobEntry, overrides: { quotaGb: 5 } }], 'sha-a'))).toBe(false);
    // a marker that no longer stands is removed
    expect(await readRevocation(dataDir, 7)).toBeNull();
  });

  it('a rebind never blocks a login', async () => {
    await requestRevocation(dataDir, { id: 7, login: 'bob', kind: 'rebind' }, manualTimers().clock);
    expect(await revocationBlocksLogin(dataDir, BOB, loadOf([]))).toBe(false);
  });

  it('refuses ids that are not GitHub ids', async () => {
    await expect(requestRevocation(dataDir, { id: 0, login: 'x', kind: 'revoke' }, manualTimers().clock)).rejects.toThrow();
    expect(await readRevocation(dataDir, -1)).toBeNull();
  });

  it('a rebind of the same id never replaces its revoke marker (finding #32)', async () => {
    const clock = manualTimers().clock;
    await requestRevocation(dataDir, { id: 7, login: 'carol', kind: 'revoke' }, clock);
    await requestRevocation(dataDir, { id: 7, login: 'carol', kind: 'rebind' }, clock);
    expect(await readRevocation(dataDir, 7)).toMatchObject({ kind: 'revoke' });
    expect(await readRevocation(dataDir, 7, 'rebind')).toMatchObject({ kind: 'rebind' });
    expect(await revocationBlocksLogin(dataDir, { id: 7, login: 'carol' }, loadOf([]))).toBe(true);
  });
});

describe.skipIf(LINUX_ONLY)('startRevocation — cloud mode is Linux-only (spec §13)', () => {
  async function world(aclText: string, over: Partial<CloudConfig> = {}) {
    const timers = manualTimers();
    const clock = timers.clock;
    const aclPath = path.join(dataDir, 'acl.yaml');
    fs.writeFileSync(aclPath, aclText, { mode: 0o640 });
    const config = testConfig({ dataDir, aclPath, ...over });
    const acl = createAclSource({ path: aclPath, config, clock, log: () => undefined, timers });
    await acl.reload();
    const users = createUserStore({ dataDir, clock, log: () => undefined });
    const sessions = createSessionStore({ dataDir, clock, config });
    const ended: { userId: number; why: SessionEndReason }[] = [];
    sessions.onEnded((r, why) => ended.push({ userId: r.userId, why }));
    const audit = createAuditLog({ dataDir, key: KEY, clock });
    const logs: string[] = [];
    const log = (l: string) => logs.push(l);
    const editAcl = (text: string) => {
      fs.writeFileSync(aclPath + '.new', text, { mode: 0o640 });
      fs.renameSync(aclPath + '.new', aclPath);
    };
    return { timers, clock, config, acl, users, sessions, ended, audit, log, logs, editAcl };
  }

  const ACL = 'version: 1\nusers:\n  - github: alice\n  - github: bob\n    id: 8\n';

  it('a user removed from the ACL loses sessions and workspace within 15 s, without a login', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await w.users.upsertOnLogin({ id: 8, login: 'bob' });
    const a = await w.sessions.create(7, {});
    const b = await w.sessions.create(8, {});
    const { ws, stops } = fakeWorkspaces([7, 8]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await stop.idle();
    expect(stops).toEqual([]);
    const t0 = w.clock.now();
    w.editAcl('version: 1\nusers:\n  - github: bob\n    id: 8\n');
    while (stops.length === 0 && w.clock.now() - t0 < 15_000) {
      await w.timers.advance(1000);
      await stop.idle();
    }
    expect(w.clock.now() - t0).toBeLessThanOrEqual(15_000);
    expect(stops).toEqual([{ id: 7, reason: 'acl' }]);
    expect(w.ended).toEqual([{ userId: 7, why: 'revoked' }]);
    expect(await w.sessions.get(a.cookieValue)).toBeNull();
    expect(await w.sessions.get(b.cookieValue)).not.toBeNull();
    const { entries } = await w.audit.read();
    expect(entries.map((e) => e.event)).toEqual(expect.arrayContaining(['acl-loaded', 'revoked']));
    expect(entries.find((e) => e.event === 'revoked')).toMatchObject({ target: 'alice (7)', reason: expect.stringContaining('cloud-acl-denied') });
    expect((await w.audit.verify()).ok).toBe(true);
    stop();
  });

  it('an ACL change is applied as soon as the ACL source notices it, not only by the periodic sweep', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await w.sessions.create(7, {});
    const { ws, stops } = fakeWorkspaces([7]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers, intervalMs: 3_600_000 });
    await stop.idle();
    w.editAcl('version: 1\nusers: []\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(stops).toEqual([{ id: 7, reason: 'acl' }]);
    stop();
  });

  it('an invalid ACL revokes nobody (existing sessions keep the last valid ACL)', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await w.sessions.create(7, {});
    const { ws, stops } = fakeWorkspaces([7]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    w.editAcl('version: 1\nusers: [\n');
    await w.timers.advance(15_000);
    await stop.idle();
    expect(stops).toEqual([]);
    expect(w.ended).toEqual([]);
    const { entries } = await w.audit.read();
    expect(entries.find((e) => e.event === 'acl-invalid')).toMatchObject({ result: 'failed', reason: expect.stringContaining('acl.yaml') });
    stop();
  });

  it('users revoke works even while the ACL is invalid: sessions end, the workspace stops, logins stay blocked', async () => {
    const w = await world('not: valid\n');
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const s = await w.sessions.create(7, {});
    const { ws, stops } = fakeWorkspaces([7]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await stop.idle();
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(stops).toEqual([{ id: 7, reason: 'acl' }]);
    expect(await w.sessions.get(s.cookieValue)).toBeNull();
    expect(w.ended).toEqual([{ userId: 7, why: 'revoked' }]);
    const marker = await readRevocation(dataDir, 7);
    expect(marker?.handledAt).toBeTruthy();
    // no valid ACL yet: the entry is not recorded, and the marker stands
    expect(marker?.aclEntry).toBeUndefined();
    const alice = { id: 7, login: 'alice' };
    expect(await revocationBlocksLogin(dataDir, alice, w.acl.current())).toBe(true);
    // the operator fixes the ACL: the sweep records alice's entry, and she stays blocked …
    w.editAcl('version: 1\nusers:\n  - github: alice\n  - github: bob\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect((await readRevocation(dataDir, 7))?.aclEntry).toMatch(/^[0-9a-f]{64}$/);
    expect(await revocationBlocksLogin(dataDir, alice, w.acl.current())).toBe(true);
    expect(w.acl.decide(alice).allowed).toBe(false);
    // … through edits of other entries, until her own entry changes
    w.editAcl('version: 1\nusers:\n  - github: alice\n  - github: bob\n    quota_gb: 5\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(await revocationBlocksLogin(dataDir, alice, w.acl.current())).toBe(true);
    w.editAcl('version: 1\nusers:\n  - github: alice\n    quota_gb: 5\n  - github: bob\n    quota_gb: 5\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(await readRevocation(dataDir, 7)).toBeNull();
    expect(await revocationBlocksLogin(dataDir, alice, w.acl.current())).toBe(false);
    expect(w.acl.decide(alice).allowed).toBe(true);
    const { entries } = await w.audit.read();
    expect(entries.find((e) => e.event === 'revoked')).toMatchObject({ target: 'alice (7)', reason: expect.stringContaining('users revoke') });
    stop();
  });

  it('users rebind ends the old owner’s sessions and does not stop the workspace', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const s = await w.sessions.create(7, {});
    const { ws, stops } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'rebind' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(await w.sessions.get(s.cookieValue)).toBeNull();
    expect(stops).toEqual([]);
    expect(await readRevocation(dataDir, 7)).toBeNull();
    const { entries } = await w.audit.read();
    expect(entries.find((e) => e.event === 'session-ended')).toMatchObject({ actor: null, target: 'alice (7)', result: 'ok', reason: expect.stringMatching(/^rebind: .*1 session\(s\) ended/) });
    expect(entries.some((e) => e.event === 'revoked')).toBe(false);
    stop();
  });

  it('(assistants, spec §13.19) a rebind and a removal end the user’s assistants, also without a session', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const { ws } = fakeWorkspaces([]);
    const calls: string[] = [];
    const assistants: AssistantAccess = {
      enabled: false, // the feature is off: connections made before still end
      endAllFor: async (id, reason) => (calls.push(`${id} ${reason}`), 1),
      endApprovedBy: async () => 0,
      count: () => 0,
      sweep: async () => void calls.push('sweep'),
    };
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers, assistants });
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'rebind' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(calls).toContain('7 rebind');
    expect(calls).toContain('sweep');
    expect(calls).not.toContain('7 access-removed');
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(calls).toContain('7 access-removed');
    stop();
  });

  it('audits the ACL loads as acl-loaded (SHA-256, entry count) and acl-invalid', async () => {
    const w = await world(ACL);
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await stop.idle();
    w.editAcl('version: 1\nusers: [\n');
    await w.timers.advance(10_000);
    await stop.idle();
    const { entries } = await w.audit.read();
    expect(entries.map((e) => e.event).reverse()).toEqual(['acl-loaded', 'acl-invalid']);
    expect(entries[1]).toMatchObject({ actor: null, target: w.config.aclPath, result: 'ok', reason: expect.stringMatching(/^at start: sha256 [0-9a-f]{64}, 2 entries$/) });
    expect(entries[0]).toMatchObject({ result: 'failed', reason: expect.stringMatching(/^changed: sha256 [0-9a-f]{64}: /) });
    stop();
  });

  it('a users revoke goes ahead while the audit log fails: sessions end, the workspace stops, logins stay blocked', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const s = await w.sessions.create(7, {});
    const failing: AuditLog = { ...w.audit, write: async () => Promise.reject(new Error('EIO')) };
    const { ws, stops } = fakeWorkspaces([7]);
    const log: string[] = [];
    const stop = startRevocation({ ...w, audit: failing, workspaces: ws, log: (l) => log.push(l), timers: w.timers });
    await stop.idle();
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(await w.sessions.get(s.cookieValue)).toBeNull();
    expect(stops).toEqual([{ id: 7, reason: 'acl' }]);
    expect((await readRevocation(dataDir, 7))?.handledAt).toBeTruthy();
    expect(await revocationBlocksLogin(dataDir, { id: 7, login: 'alice' }, w.acl.current())).toBe(true);
    expect(log.some((l) => /audit failed \(EIO\); the action went ahead/.test(l))).toBe(true);
    stop();
  });

  it('keeps sweeping when the audit log fails (ending access is never refused)', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await w.sessions.create(7, {});
    const failing: AuditLog = { ...w.audit, write: async () => Promise.reject(new Error('disk full')) };
    const { ws, stops } = fakeWorkspaces([7]);
    const log: string[] = [];
    const stop = startRevocation({ ...w, audit: failing, workspaces: ws, log: (l) => log.push(l), timers: w.timers });
    w.editAcl('version: 1\nusers: []\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(stops).toEqual([{ id: 7, reason: 'acl' }]);
    expect(log.some((l) => /audit.*disk full/.test(l))).toBe(true);
    stop();
  });

  it('retries a workspace stop that failed on the next sweep', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const { ws, stops, state } = fakeWorkspaces([7]);
    let fail = true;
    const flaky = {
      ...ws,
      status: ws.status,
      stop: async (id: number, reason: string) => {
        if (fail) {
          fail = false;
          throw new Error('wsd busy');
        }
        return ws.stop(id, reason);
      },
    } as unknown as WorkspaceManager;
    const stop = startRevocation({ ...w, workspaces: flaky, timers: w.timers });
    w.editAcl('version: 1\nusers: []\n');
    await w.timers.advance(10_000);
    await stop.idle();
    await w.timers.advance(5_000);
    await stop.idle();
    expect(fail).toBe(false);
    expect(w.logs.some((l) => /alice \(7\) failed, retrying: wsd busy/.test(l))).toBe(true);
    expect(stops).toEqual([{ id: 7, reason: 'acl' }]);
    expect(state.get(7)).toBe('stopped');
    stop();
  });

  it('a users revoke stands: a restart in flight cannot bring the workspace back, and the ACL denies the id everywhere (D5, finding #12)', async () => {
    const w = await world(ACL);
    const alice = { id: 7, login: 'alice' };
    await w.users.upsertOnLogin(alice);
    await w.sessions.create(7, {});
    const race = raceWorkspaces(w.acl, alice);
    const stop = startRevocation({ ...w, workspaces: race.ws, timers: w.timers });
    await stop.idle();
    // "Restart workspace" is in its stop phase when the operator revokes alice (she is still in the ACL)
    race.hold();
    const restarting = race.restart();
    expect(race.status()).toBe('stopping');
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    const sweep = w.timers.advance(5_000);
    await new Promise((r) => setTimeout(r, 50));
    race.release();
    await restarting;
    await sweep;
    await stop.idle();
    expect(race.status()).not.toBe('running');
    // every decision of the gateway (requests, WebSockets, the workspace manager's limits) denies alice now
    expect(w.acl.decide(alice)).toMatchObject({ allowed: false, code: 'cloud-acl-denied' });
    for (let i = 0; i < 6; i++) await w.timers.advance(5_000);
    await stop.idle();
    expect(race.status()).not.toBe('running');
    stop();
  });

  it('a revoked user whose workspace or session comes back is revoked again by the next sweep (D5, finding #12)', async () => {
    const w = await world(ACL);
    const alice = { id: 7, login: 'alice' };
    await w.users.upsertOnLogin(alice);
    const race = raceWorkspaces(w.acl, alice);
    const stop = startRevocation({ ...w, workspaces: race.ws, timers: w.timers });
    await stop.idle();
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(race.status()).toBe('stopped');
    // a start and a login that passed their checks just before the marker was applied
    race.cameBack();
    const late = await w.sessions.create(7, {});
    await w.timers.advance(5_000);
    await stop.idle();
    expect(race.status()).toBe('stopped');
    expect(await w.sessions.get(late.cookieValue)).toBeNull();
    expect(race.stops).toEqual(['acl', 'acl']);
    const revoked = (await w.audit.read()).entries.filter((e) => e.event === 'revoked');
    expect(revoked).toHaveLength(2);
    expect(revoked[0]).toMatchObject({ target: 'alice (7)', reason: expect.stringMatching(/1 session\(s\) ended, workspace stopped/) });
    // nothing to do: nothing more is audited
    await w.timers.advance(15_000);
    await stop.idle();
    expect((await w.audit.read()).entries.filter((e) => e.event === 'revoked')).toHaveLength(2);
    stop();
  });

  it('a stop that wsd failed is audited as failed and retried every sweep until wsd confirms it (D5, finding #13)', async () => {
    const w = await world(ACL);
    const alice = { id: 7, login: 'alice' };
    await w.users.upsertOnLogin(alice);
    const race = raceWorkspaces(w.acl, alice);
    race.failNextStops(2);
    const stop = startRevocation({ ...w, workspaces: race.ws, timers: w.timers });
    await stop.idle();
    w.editAcl('version: 1\nusers:\n  - github: bob\n    id: 8\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(race.status()).toBe('failed');
    let revoked = (await w.audit.read()).entries.filter((e) => e.event === 'revoked');
    expect(revoked.map((e) => e.reason)).toEqual([expect.stringMatching(/workspace stop failed, retrying$/)]);
    expect(revoked[0].reason).not.toMatch(/workspace stopped/);
    await w.timers.advance(10_000);
    await stop.idle();
    expect(race.status()).toBe('stopped');
    expect(race.stops).toEqual(['acl', 'acl', 'acl']);
    revoked = (await w.audit.read()).entries.filter((e) => e.event === 'revoked').reverse();
    // one "failed, retrying" (not one per failed attempt), then the confirmed stop
    expect(revoked.map((e) => e.reason)).toEqual([expect.stringMatching(/stop failed, retrying$/), expect.stringMatching(/workspace stopped$/)]);
    stop();
  });

  it('a users revoke whose stop fails is retried too, and audited as failed until wsd confirms (D5, finding #13)', async () => {
    const w = await world(ACL);
    const alice = { id: 7, login: 'alice' };
    await w.users.upsertOnLogin(alice);
    const race = raceWorkspaces(w.acl, alice);
    race.failNextStops(1);
    const stop = startRevocation({ ...w, workspaces: race.ws, timers: w.timers });
    await stop.idle();
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(race.status()).toBe('failed');
    await w.timers.advance(5_000);
    await stop.idle();
    expect(race.status()).toBe('stopped');
    const reasons = (await w.audit.read()).entries
      .filter((e) => e.event === 'revoked')
      .map((e) => e.reason)
      .reverse();
    expect(reasons).toEqual([expect.stringMatching(/^halugraph-cloud users revoke: 0 session\(s\) ended, workspace stop failed, retrying$/), expect.stringMatching(/workspace stopped$/)]);
    stop();
  });

  /** Workspaces whose stop of `hung` never ends until `release()`; everyone else's stop works. */
  function hungWorkspaces(running: number[], hung: number) {
    const state = new Map<number, CloudWorkspace['status']>(running.map((id) => [id, 'running']));
    const calls: number[] = [];
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const ws = {
      status: (id: number): CloudWorkspace => ({ status: state.get(id) ?? 'stopped', since: '2026-10-01T00:00:00.000Z' }),
      async stop(id: number) {
        calls.push(id);
        state.set(id, 'stopping');
        if (id === hung) await gate;
        state.set(id, 'stopped');
      },
    } as unknown as WorkspaceManager;
    return { ws, calls, state, release: () => open() };
  }

  it('one hung stop delays nobody: every removed user’s sessions end first and the stops run side by side (round 4, decision b)', async () => {
    const w = await world('version: 1\nusers:\n  - github: alice\n  - github: bob\n    id: 8\n  - github: carol\n');
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await w.users.upsertOnLogin({ id: 8, login: 'bob' });
    const a = await w.sessions.create(7, {});
    const b = await w.sessions.create(8, {});
    const h = hungWorkspaces([7, 8], 7);
    const stop = startRevocation({ ...w, workspaces: h.ws, timers: w.timers, stopWaitMs: 20 });
    await stop.idle();
    // both removed at once: alice's stop hangs (a stuck container), bob's works
    const t0 = w.clock.now();
    w.editAcl('version: 1\nusers:\n  - github: carol\n');
    while (h.state.get(8) !== 'stopped' && w.clock.now() - t0 < 15_000) {
      await w.timers.advance(1000);
      await stop.idle();
    }
    expect(w.clock.now() - t0).toBeLessThanOrEqual(15_000);
    expect(h.state.get(8)).toBe('stopped');
    expect(await w.sessions.get(a.cookieValue)).toBeNull();
    expect(await w.sessions.get(b.cookieValue)).toBeNull();
    // alice's stop is in flight: later sweeps neither start another nor wait for it
    for (let i = 0; i < 6; i++) {
      await w.timers.advance(5_000);
      await stop.idle();
    }
    expect(h.calls.filter((id) => id === 7)).toEqual([7]);
    let revoked = (await w.audit.read()).entries.filter((e) => e.event === 'revoked').reverse();
    expect(revoked.find((e) => e.target === 'bob (8)')?.reason).toMatch(/1 session\(s\) ended, workspace stopped$/);
    expect(revoked.filter((e) => e.target === 'alice (7)').map((e) => e.reason)).toEqual([expect.stringMatching(/1 session\(s\) ended$/)]);
    // once wsd answers, the next sweep reports it
    h.release();
    await w.timers.advance(5_000);
    await stop.idle();
    revoked = (await w.audit.read()).entries.filter((e) => e.event === 'revoked').reverse();
    expect(revoked.filter((e) => e.target === 'alice (7)').map((e) => e.reason)).toEqual([expect.stringMatching(/1 session\(s\) ended$/), expect.stringMatching(/0 session\(s\) ended, workspace stopped$/)]);
    stop();
  });

  it('a user removed while another user’s stop hangs is cut off within 15 s (round 4, decision b)', async () => {
    const w = await world('version: 1\nusers:\n  - github: alice\n  - github: bob\n    id: 8\n  - github: carol\n');
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await w.users.upsertOnLogin({ id: 8, login: 'bob' });
    const b = await w.sessions.create(8, {});
    const h = hungWorkspaces([7, 8], 7);
    const stop = startRevocation({ ...w, workspaces: h.ws, timers: w.timers, stopWaitMs: 20 });
    w.editAcl('version: 1\nusers:\n  - github: bob\n    id: 8\n  - github: carol\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(h.calls).toEqual([7]);
    const t0 = w.clock.now();
    w.editAcl('version: 1\nusers:\n  - github: carol\n');
    while ((h.state.get(8) !== 'stopped' || (await w.sessions.get(b.cookieValue)) !== null) && w.clock.now() - t0 < 15_000) {
      await w.timers.advance(1000);
      await stop.idle();
    }
    expect(w.clock.now() - t0).toBeLessThanOrEqual(15_000);
    expect(await w.sessions.get(b.cookieValue)).toBeNull();
    expect(h.state.get(8)).toBe('stopped');
    h.release();
    stop();
  });

  it('a sweep waits for a stop at most stopWaitMs (default a few seconds)', async () => {
    expect(REVOCATION_STOP_WAIT_MS).toBeLessThanOrEqual(5_000);
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const h = hungWorkspaces([7], 7);
    const stop = startRevocation({ ...w, workspaces: h.ws, timers: w.timers, stopWaitMs: 30 });
    await stop.idle();
    w.editAcl('version: 1\nusers:\n  - github: bob\n    id: 8\n');
    const t = performance.now();
    await w.acl.reload();
    await stop.sweepNow();
    await stop.idle();
    expect(performance.now() - t).toBeLessThan(2_000);
    expect(h.calls).toEqual([7]);
    h.release();
    stop();
  });

  it('a failed start whose clean-up stop failed is stopped by the sweep once the user is removed: the container is gone within 15 s (round 4, decision c)', async () => {
    const w = await world(ACL);
    const alice = (await w.users.upsertOnLogin({ id: 7, login: 'alice' })) as { ok: true; profile: UserProfile };
    const wsd = fakeWsd(w.config.version);
    const sup = fakeSupervisor();
    sup.hooks.projects = async () => {
      throw new Error('ECONNREFUSED');
    };
    const m = createWorkspaceManager({
      config: w.config,
      clock: w.clock,
      wsd,
      users: w.users,
      audit: w.audit,
      log: w.log,
      acl: w.acl,
      supervisorClient: () => sup,
      hostProbe: { memAvailableBytes: async () => 64 * 1024 ** 3, diskFreeBytes: async () => 1024 ** 4, loadAvg: () => [0, 0, 0] },
      pollIntervalMs: 0,
      readyTimeoutMs: 50,
      readyPollMs: 5,
    });
    // the start fails after wsd started the container, and wsd cannot stop it right then
    wsd.hooks.stop = async () => {
      throw new Error('wsd is restarting');
    };
    m.start(alice.profile);
    await vi.waitFor(() => expect(m.status(7).status).toBe('failed'), { timeout: 3000 });
    expect(wsd.running.has(7)).toBe(true);
    wsd.hooks.stop = undefined;
    const stop = startRevocation({ ...w, workspaces: m, timers: w.timers });
    await stop.idle();
    const t0 = w.clock.now();
    w.editAcl('version: 1\nusers:\n  - github: bob\n    id: 8\n');
    while (wsd.running.has(7) && w.clock.now() - t0 < 15_000) {
      await w.timers.advance(1000);
      await stop.idle();
    }
    expect(w.clock.now() - t0).toBeLessThanOrEqual(15_000);
    expect(wsd.running.has(7)).toBe(false);
    expect(m.status(7).status).toBe('stopped');
    stop();
    await m.close();
  });

  it('one damaged or newer-schema profile does not stop the sweep; its user is treated as denied by id (D4, finding #14)', async () => {
    const w = await world('version: 1\nusers:\n  - github: alice\n  - github: carol\n');
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const carol = (await w.users.upsertOnLogin({ id: 9, login: 'carol' })) as { ok: true; profile: { schema: number } };
    const a = await w.sessions.create(7, {});
    const c = await w.sessions.create(9, {});
    fs.writeFileSync(path.join(dataDir, 'users', '9', 'profile.json'), JSON.stringify({ ...carol.profile, schema: 2 }));
    const { ws, stops } = fakeWorkspaces([7, 9]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await stop.idle();
    // carol cannot be read: her sessions end and her workspace stops
    expect(stops).toEqual([{ id: 9, reason: 'acl' }]);
    expect(await w.sessions.get(c.cookieValue)).toBeNull();
    expect(w.logs.some((l) => l.includes(path.join('users', '9', 'profile.json')) && /newer/.test(l))).toBe(true);
    // alice, removed from the ACL, is still revoked
    w.editAcl('version: 1\nusers:\n  - github: carol\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(stops).toEqual([
      { id: 9, reason: 'acl' },
      { id: 7, reason: 'acl' },
    ]);
    expect(await w.sessions.get(a.cookieValue)).toBeNull();
    // logged once, not every 5 s
    expect(w.logs.filter((l) => l.includes(path.join('users', '9', 'profile.json'))).length).toBe(1);
    stop();
  });

  it('a rebind applied after a revoke of the same id leaves the login block in place (finding #32)', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'rebind' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(await readRevocation(dataDir, 7, 'rebind')).toBeNull();
    expect(await revocationBlocksLogin(dataDir, { id: 7, login: 'alice' }, w.acl.current())).toBe(true);
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(false);
    stop();
  });

  it('a marker stands through every edit of other entries; once the user’s own entry changed the sweep removes it (spec §13.3)', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(false);
    expect((await readRevocation(dataDir, 7))?.aclEntry).toMatch(/^[0-9a-f]{64}$/);
    for (const edit of [ACL + '  - github: carol\n', ACL.replace('    id: 8\n', '    id: 8\n    quota_gb: 3\n'), '# a comment\n' + ACL]) {
      w.editAcl(edit);
      await w.timers.advance(10_000);
      await stop.idle();
      expect(await readRevocation(dataDir, 7), edit).not.toBeNull();
      expect(w.acl.decide({ id: 7, login: 'alice' }).allowed, edit).toBe(false);
    }
    w.editAcl(ACL.replace('  - github: alice\n', '  - github: alice\n    role: admin\n    id: 7\n'));
    await w.timers.advance(10_000);
    await stop.idle();
    expect(await readRevocation(dataDir, 7)).toBeNull();
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(true);
    stop();
  });

  it('removed and added back: the marker goes with the removal (the ACL denies meanwhile), and access comes back with the entry', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    await w.timers.advance(5_000);
    await stop.idle();
    w.editAcl('version: 1\nusers:\n  - github: bob\n    id: 8\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(await readRevocation(dataDir, 7)).toBeNull();
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(false);
    w.editAcl(ACL);
    await w.timers.advance(10_000);
    await stop.idle();
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(true);
    stop();
  });

  it('a marker handled before the entry was recorded (an older gateway) stands, and the next sweep records the entry', async () => {
    const w = await world(ACL);
    await w.users.upsertOnLogin({ id: 7, login: 'alice' });
    await requestRevocation(dataDir, { id: 7, login: 'alice', kind: 'revoke' }, w.clock);
    const m = (await readRevocation(dataDir, 7))!;
    fs.writeFileSync(path.join(revocationsDir(dataDir), '7.json'), JSON.stringify({ ...m, handledAt: m.requestedAt, aclSha256: 'an older file' }));
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await stop.idle();
    expect((await readRevocation(dataDir, 7))?.aclEntry).toMatch(/^[0-9a-f]{64}$/);
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(false);
    w.editAcl(ACL + '  - github: carol\n');
    await w.timers.advance(10_000);
    await stop.idle();
    expect(w.acl.decide({ id: 7, login: 'alice' }).allowed).toBe(false);
    stop();
  });

  describe('a changed password ends the user’s sessions (auth: password, spec §13.3)', () => {
    const hash = (pw: string) => hashPasswordSync(pw, { n: 16384 });
    const A1 = hash('alice-one-pw');
    const A2 = hash('alice-two-pw');
    const B1 = hash('bob-one-pw');
    const pwAcl = (a: string | null, extra = '') => `version: 1\nusers:\n  - login: alice\n${a ? `    password: ${a}\n` : ''}    role: admin\n  - login: bob\n    password: ${B1}\n${extra}`;
    async function pwWorld(text: string) {
      const w = await world(text, { auth: 'password' });
      const bind = async (login: string) => {
        const r = await w.users.upsertPasswordLogin(login);
        if (!r.ok) throw new Error(r.code);
        return r.profile;
      };
      return { ...w, alice: await bind('alice'), bob: await bind('bob') };
    }
    const sessionEnded = async (w: { audit: AuditLog }) => (await w.audit.read()).entries.filter((e) => e.event === 'session-ended');

    it('within 15 s, without a login: that user’s sessions end (session-ended, reason password-changed), nobody else’s; the workspace keeps running', async () => {
      const w = await pwWorld(pwAcl(A1));
      const a1 = await w.sessions.create(w.alice.id, {});
      const a2 = await w.sessions.create(w.alice.id, {});
      const b1 = await w.sessions.create(w.bob.id, {});
      const { ws, stops } = fakeWorkspaces([w.alice.id]);
      const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
      await stop.idle();
      // edits that leave alice's hash alone end nothing
      w.editAcl(pwAcl(A1, '  - login: carol\n').replace('    role: admin\n', '    role: user\n'));
      await w.timers.advance(10_000);
      await stop.idle();
      expect(w.ended).toEqual([]);
      // a new password for alice
      w.clock.set(w.clock.now() + 1);
      w.editAcl(pwAcl(A2));
      await w.timers.advance(10_000);
      await stop.idle();
      expect(await w.sessions.get(a1.cookieValue)).toBeNull();
      expect(await w.sessions.get(a2.cookieValue)).toBeNull();
      expect(await w.sessions.get(b1.cookieValue)).not.toBeNull();
      expect(w.ended).toEqual([
        { userId: w.alice.id, why: 'revoked' },
        { userId: w.alice.id, why: 'revoked' },
      ]);
      expect(stops).toEqual([]);
      expect(await sessionEnded(w)).toEqual([expect.objectContaining({ actor: null, target: `alice (${w.alice.id})`, result: 'ok', reason: 'password-changed: 2 session(s) ended' })]);
      // her sign-in with the new password stays; later sweeps change nothing
      const fresh = await w.sessions.create(w.alice.id, {});
      for (let i = 0; i < 4; i++) await w.timers.advance(5_000);
      await stop.idle();
      expect(await w.sessions.get(fresh.cookieValue)).not.toBeNull();
      expect(await sessionEnded(w)).toHaveLength(1);
      // a password taken away (the entry left without a hash) ends them too
      w.clock.set(w.clock.now() + 1);
      w.editAcl(pwAcl(null));
      await w.timers.advance(10_000);
      await stop.idle();
      expect(await w.sessions.get(fresh.cookieValue)).toBeNull();
      // the sweep never writes a hash anywhere
      const seen = fs.readFileSync(path.join(dataDir, 'gateway', 'password-seen.json'), 'utf8');
      for (const h of [A1, A2, B1]) for (const part of h.split('$').slice(4)) expect(seen).not.toContain(part);
      stop();
    });

    it('only sessions made before the load that brought the new password end: a sign-in with the new one right after it stays', async () => {
      const w = await pwWorld(pwAcl(A1));
      const old = await w.sessions.create(w.alice.id, {});
      const { ws } = fakeWorkspaces([]);
      const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
      await stop.idle();
      w.clock.set(w.clock.now() + 1);
      w.editAcl(pwAcl(A2));
      // a sign-in reads the ACL (the change is noticed now) and makes its session at once, before any sweep ran
      await w.acl.reload();
      const fresh = await w.sessions.create(w.alice.id, {});
      await stop.idle();
      await w.timers.advance(5_000);
      await stop.idle();
      expect(await w.sessions.get(old.cookieValue)).toBeNull();
      expect(await w.sessions.get(fresh.cookieValue)).not.toBeNull();
      stop();
    });

    it('a login removed and added back with a new password between two sweeps is a password change (both loads 0–5 ms apart, seen by one sweep); the same hash back is not', async () => {
      const w = await pwWorld(pwAcl(A1));
      // hold the sweeps the ACL changes start (they audit the load first), so one sweep sees both loads
      let hold: Promise<void> | null = null;
      let open = () => undefined as void;
      const audit: AuditLog = {
        ...w.audit,
        write: async (e) => {
          if (hold) await hold;
          return w.audit.write(e);
        },
      };
      const { ws, stops } = fakeWorkspaces([w.alice.id]);
      const stop = startRevocation({ ...w, audit, workspaces: ws, timers: w.timers });
      await stop.idle();
      const withoutAlice = `version: 1\nusers:\n  - login: bob\n    password: ${B1}\n`;
      const removedAndBack = async (back: string, gapMs: number) => {
        hold = new Promise<void>((r) => (open = r));
        w.clock.set(w.clock.now() + 1);
        w.editAcl(withoutAlice);
        await w.acl.reload();
        w.clock.set(w.clock.now() + gapMs);
        w.editAcl(back);
        await w.acl.reload();
        hold = null;
        open();
        await stop.idle();
      };
      let current = A1;
      for (const [i, gap] of [0, 1, 5].entries()) {
        const s = await w.sessions.create(w.alice.id, {});
        current = hash(`alice-pw-${i}-again`);
        await removedAndBack(pwAcl(current), gap);
        expect(await w.sessions.get(s.cookieValue), `${gap} ms apart`).toBeNull();
      }
      expect((await sessionEnded(w)).map((e) => e.reason)).toEqual(new Array(3).fill('password-changed: 1 session(s) ended'));
      // the same hash back (commented out and in again) changes no password: the session stays
      const kept = await w.sessions.create(w.alice.id, {});
      await removedAndBack(pwAcl(current), 0);
      expect(await w.sessions.get(kept.cookieValue)).not.toBeNull();
      expect(await sessionEnded(w)).toHaveLength(3);
      expect(stops).toEqual([]);
      // what a sweep saw of a login that went is kept (also across a restart): removed in one sweep, back with a new
      // password in the next — the sessions made before that load end
      w.editAcl(withoutAlice);
      await w.acl.reload();
      await stop.idle();
      expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway', 'password-seen.json'), 'utf8')).logins).toHaveProperty('alice');
      stop();
    });

    it('a password changed while the gateway was down ends the older sessions at its next start; a damaged record of what it saw ends nothing (logged)', async () => {
      const w = await pwWorld(pwAcl(A1));
      const { ws } = fakeWorkspaces([]);
      const first = startRevocation({ ...w, workspaces: ws, timers: w.timers });
      await first.idle();
      first();
      const s1 = await w.sessions.create(w.alice.id, {});
      w.clock.set(w.clock.now() + 1);
      w.editAcl(pwAcl(A2));
      await w.acl.reload();
      const second = startRevocation({ ...w, workspaces: ws, timers: w.timers });
      await second.idle();
      expect(await w.sessions.get(s1.cookieValue)).toBeNull();
      expect(await sessionEnded(w)).toEqual([expect.objectContaining({ reason: 'password-changed: 1 session(s) ended' })]);
      second();
      // damaged: start over from what the ACL says now (nothing ended)
      fs.writeFileSync(path.join(dataDir, 'gateway', 'password-seen.json'), '{not json');
      const s2 = await w.sessions.create(w.alice.id, {});
      const third = startRevocation({ ...w, workspaces: ws, timers: w.timers });
      await third.idle();
      expect(await w.sessions.get(s2.cookieValue)).not.toBeNull();
      expect(w.logs.some((l) => /password-seen\.json.*cannot be used/.test(l))).toBe(true);
      third();
    });

    it('with auth: github nothing is compared (no password entries, no file)', async () => {
      const w = await world(ACL);
      await w.users.upsertOnLogin({ id: 7, login: 'alice' });
      const { ws } = fakeWorkspaces([]);
      const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
      await stop.idle();
      expect(fs.existsSync(path.join(dataDir, 'gateway', 'password-seen.json'))).toBe(false);
      stop();
    });
  });

  it('ends expired sessions of everyone about once an hour, audited through onEnded (finding #36)', async () => {
    const w = await world(ACL, { sessions: { idleHours: 1, absoluteDays: 14, perUser: 20 } });
    await w.users.upsertOnLogin({ id: 8, login: 'bob' });
    await w.sessions.create(8, {});
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers, intervalMs: 600_000 });
    await stop.idle();
    expect(w.ended).toEqual([]);
    await w.timers.advance(2 * 3_600_000);
    await stop.idle();
    expect(w.ended).toEqual([{ userId: 8, why: 'expired' }]);
    expect(fs.readdirSync(path.join(dataDir, 'gateway', 'sessions')).filter((n) => n.endsWith('.json'))).toEqual([]);
    stop();
  });

  it('writes the host CLI’s audit records (users retire) into the audit log within one sweep', async () => {
    const w = await world(ACL);
    const { ws } = fakeWorkspaces([]);
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    await stop.idle();
    const t = await beginHostAudit(dataDir, { event: 'volume-retired', target: 'alice (7)' }, w.clock);
    await t.finish({ result: 'ok', reason: 'image moved to retired/7-20261001T120000Z.img' });
    await w.timers.advance(5_000);
    await stop.idle();
    const { entries } = await w.audit.read();
    expect(entries[0]).toMatchObject({ event: 'volume-retired', actor: null, target: 'alice (7)', result: 'ok', reason: expect.stringContaining('retired/7-') });
    expect(fs.readdirSync(hostAuditDir(dataDir))).toEqual([]);
    expect((await w.audit.verify()).ok).toBe(true);
    stop();
  });

  it('stop() ends the timers', async () => {
    const w = await world(ACL);
    const { ws } = fakeWorkspaces([]);
    const before = w.timers.active();
    const stop = startRevocation({ ...w, workspaces: ws, timers: w.timers });
    expect(w.timers.active()).toBe(before + 1);
    stop();
    expect(w.timers.active()).toBe(before);
    w.acl.close();
  });
});
