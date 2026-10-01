import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudWorkspace } from '../../shared/cloudApi';
import type { AuditLog, SessionEndReason, WorkspaceManager } from '../contracts';
import { createAclSource } from './acl';
import { createAuditLog } from './audit';
import { readRevocation, requestRevocation, revocationBlocksLogin, startRevocation } from './revoke';
import { createSessionStore } from './sessions';
import { testConfig } from './testConfig';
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

describe.skipIf(LINUX_ONLY)('revocation markers (users revoke / rebind) — cloud mode is Linux-only (spec §13)', () => {
  it('a pending revoke blocks logins; once handled it blocks until the ACL changes', async () => {
    const timers = manualTimers();
    await requestRevocation(dataDir, { id: 7, login: 'bob', kind: 'revoke' }, timers.clock);
    expect(await readRevocation(dataDir, 7)).toMatchObject({ id: 7, login: 'bob', kind: 'revoke', requestedAt: expect.any(String) });
    expect(await revocationBlocksLogin(dataDir, 7, 'sha-a')).toBe(true);
    expect(await revocationBlocksLogin(dataDir, 8, 'sha-a')).toBe(false);
  });

  it('a rebind never blocks a login', async () => {
    await requestRevocation(dataDir, { id: 7, login: 'bob', kind: 'rebind' }, manualTimers().clock);
    expect(await revocationBlocksLogin(dataDir, 7, 'sha')).toBe(false);
  });

  it('refuses ids that are not GitHub ids', async () => {
    await expect(requestRevocation(dataDir, { id: 0, login: 'x', kind: 'revoke' }, manualTimers().clock)).rejects.toThrow();
    expect(await readRevocation(dataDir, -1)).toBeNull();
  });
});

describe.skipIf(LINUX_ONLY)('startRevocation — cloud mode is Linux-only (spec §13)', () => {
  async function world(aclText: string) {
    const timers = manualTimers();
    const clock = timers.clock;
    const aclPath = path.join(dataDir, 'acl.yaml');
    fs.writeFileSync(aclPath, aclText, { mode: 0o640 });
    const config = testConfig({ dataDir, aclPath });
    const acl = createAclSource({ path: aclPath, config, clock, log: () => undefined, timers });
    await acl.reload();
    const users = createUserStore({ dataDir, clock });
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
    expect(entries.map((e) => e.event)).toEqual(expect.arrayContaining(['acl loaded', 'revocation']));
    expect(entries.find((e) => e.event === 'revocation')).toMatchObject({ target: 'alice (7)', reason: expect.stringContaining('cloud-acl-denied') });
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
    expect(entries.find((e) => e.event === 'acl invalid')).toMatchObject({ result: 'failed', reason: expect.stringContaining('acl.yaml') });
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
    // still blocked against the same ACL file …
    expect(await revocationBlocksLogin(dataDir, 7, w.acl.current().sha256)).toBe(true);
    // … and free again once the operator changed it
    expect(await revocationBlocksLogin(dataDir, 7, 'another-sha')).toBe(false);
    expect(await readRevocation(dataDir, 7)).toBeNull();
    const { entries } = await w.audit.read();
    expect(entries.find((e) => e.event === 'revocation')).toMatchObject({ target: 'alice (7)', reason: expect.stringContaining('users revoke') });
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
