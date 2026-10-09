import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AuditLog } from '../contracts';
import { createAuditLog } from './audit';
import { beginHostAudit, drainHostAudit, HOST_AUDIT_EVENTS, HOST_AUDIT_PENDING_MAX_MS, hostAuditDir } from './hostAudit';
import { fakeClock } from './testTimers';

const LINUX_ONLY = process.platform === 'win32';
const KEY = new Uint8Array(32).fill(4);
let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg host audit-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const records = () => (fs.existsSync(hostAuditDir(dataDir)) ? fs.readdirSync(hostAuditDir(dataDir)).sort() : []);

describe.skipIf(LINUX_ONLY)('host CLI audit records (spec §13.10) — cloud mode is Linux-only (spec §13)', () => {
  function world() {
    const clock = fakeClock();
    const audit = createAuditLog({ dataDir, key: KEY, clock });
    const logs: string[] = [];
    return { clock, audit, logs, log: (l: string) => logs.push(l) };
  }

  it('a record is written before the action (0600 in a 0700 folder) and audited by the gateway once it is finished', async () => {
    const w = world();
    const t = await beginHostAudit(dataDir, { event: 'volume-retired', target: 'artist (2)' }, w.clock);
    expect(records()).toHaveLength(1);
    expect(fs.statSync(hostAuditDir(dataDir)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(t.file).mode & 0o777).toBe(0o600);
    // still running: the gateway leaves it alone
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
    expect((await w.audit.read()).entries).toEqual([]);
    await t.finish({ result: 'ok', reason: 'image moved to /var/lib/halugraph-store/images/retired/2-20261001T120000Z.img' });
    expect(await drainHostAudit({ dataDir, ...w })).toBe(1);
    const { entries } = await w.audit.read();
    expect(entries).toEqual([
      expect.objectContaining({
        event: 'volume-retired',
        actor: null,
        target: 'artist (2)',
        result: 'ok',
        reason: expect.stringMatching(/^halugraph-cloud at 2026-10-01T\d\d:\d\d:\d\d\.\d{3}Z: image moved to \/var\/lib\/halugraph-store\/images\/retired\/2-20261001T120000Z\.img$/),
      }),
    ]);
    expect(records()).toEqual([]);
    // nothing is audited twice
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
    expect((await w.audit.read()).entries).toHaveLength(1);
    expect((await w.audit.verify()).ok).toBe(true);
  });

  it('the host CLI’s workspace stops (workspaces stop / stop-all) are audited as workspace-stopped (spec §13.10)', async () => {
    const w = world();
    const t = await beginHostAudit(dataDir, { event: 'workspace-stopped', target: 'bob (2)' }, w.clock);
    await t.finish({ result: 'ok', reason: 'admin' });
    expect(await drainHostAudit({ dataDir, ...w })).toBe(1);
    expect((await w.audit.read()).entries).toEqual([
      expect.objectContaining({ event: 'workspace-stopped', actor: null, target: 'bob (2)', result: 'ok', reason: expect.stringMatching(/: admin$/) }),
    ]);
    expect(records()).toEqual([]);
  });

  it('the host CLI’s site takedowns (sites unpublish, block, unblock; users retire) are audited as site-unpublished / site-blocked / site-unblocked (spec §13.13)', async () => {
    const w = world();
    expect(HOST_AUDIT_EVENTS).toEqual(expect.arrayContaining(['site-unpublished', 'site-blocked', 'site-unblocked']));
    for (const [event, target] of [
      ['site-unpublished', 'skmp/neon-synth'],
      ['site-blocked', 'skmp'],
      ['site-unblocked', 'skmp'],
    ] as const) {
      const t = await beginHostAudit(dataDir, { event, target }, w.clock);
      await t.finish({ result: 'ok', reason: 'cli: phishing' });
      w.clock.advance(1);
    }
    expect(await drainHostAudit({ dataDir, ...w })).toBe(3);
    expect((await w.audit.read()).entries.map((e) => [e.event, e.target, e.result])).toEqual(
      expect.arrayContaining([
        ['site-unpublished', 'skmp/neon-synth', 'ok'],
        ['site-blocked', 'skmp', 'ok'],
        ['site-unblocked', 'skmp', 'ok'],
      ]),
    );
    expect(records()).toEqual([]);
  });

  it('*(featured)* the host CLI’s pins (sites pin, unpin; the unpins of unpublish, block and users retire) are audited as featured-pin / featured-move / featured-unpin (spec §13.16 Audit)', async () => {
    const w = world();
    expect(HOST_AUDIT_EVENTS).toEqual(expect.arrayContaining(['featured-pin', 'featured-move', 'featured-unpin']));
    for (const [event, target, reason] of [
      ['featured-pin', 'skmp/neon-synth', 'at 1, build 20261001-120000'],
      ['featured-move', 'skmp/neon-synth', '1 → 2'],
      ['featured-unpin', 'skmp/neon-synth', 'cli'],
    ] as const) {
      const t = await beginHostAudit(dataDir, { event, target }, w.clock);
      await t.finish({ result: 'ok', reason });
      w.clock.advance(1);
    }
    expect(await drainHostAudit({ dataDir, ...w })).toBe(3);
    expect((await w.audit.read()).entries.map((e) => [e.event, e.target, e.result, e.reason?.replace(/^.*?: /, '')])).toEqual(
      expect.arrayContaining([
        ['featured-pin', 'skmp/neon-synth', 'ok', 'at 1, build 20261001-120000'],
        ['featured-move', 'skmp/neon-synth', 'ok', '1 → 2'],
        ['featured-unpin', 'skmp/neon-synth', 'ok', 'cli'],
      ]),
    );
    expect(records()).toEqual([]);
  });

  it('*(featured)* a record whose action turned out to change nothing is cancelled: removed, never audited', async () => {
    const w = world();
    const t = await beginHostAudit(dataDir, { event: 'featured-pin', target: 'skmp/neon-synth' }, w.clock);
    expect(records()).toHaveLength(1);
    await t.cancel();
    expect(records()).toEqual([]);
    // twice, or after the file is gone: no error
    await t.cancel();
    w.clock.advance(HOST_AUDIT_PENDING_MAX_MS);
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
    expect((await w.audit.read()).entries).toEqual([]);
  });

  it('a record the CLI never finished is audited as failed (outcome unknown) after 30 minutes', async () => {
    const w = world();
    await beginHostAudit(dataDir, { event: 'volume-retired', target: 'artist (2)' }, w.clock);
    w.clock.set(w.clock.now() + HOST_AUDIT_PENDING_MAX_MS - 1);
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
    w.clock.set(w.clock.now() + 1);
    expect(await drainHostAudit({ dataDir, ...w })).toBe(1);
    expect((await w.audit.read()).entries[0]).toMatchObject({ event: 'volume-retired', result: 'failed', reason: expect.stringContaining('outcome unknown') });
    expect(records()).toEqual([]);
  });

  it('keeps a record while the audit log fails and writes it exactly once when it works again', async () => {
    const w = world();
    const t = await beginHostAudit(dataDir, { event: 'volume-retired', target: 'artist (2)' }, w.clock);
    await t.finish({ result: 'failed', reason: 'wsd: no volume' });
    const failing: AuditLog = { ...w.audit, write: async () => Promise.reject(new Error('EIO')) };
    expect(await drainHostAudit({ dataDir, ...w, audit: failing })).toBe(0);
    expect(records()).toHaveLength(1);
    expect(w.logs.some((l) => /host audit: .*EIO/.test(l))).toBe(true);
    expect(await drainHostAudit({ dataDir, ...w })).toBe(1);
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
    expect((await w.audit.read()).entries.map((e) => `${e.event}:${e.result}`)).toEqual(['volume-retired:failed']);
  });

  it('writes records in the order they were made', async () => {
    const w = world();
    for (const who of ['a (1)', 'b (2)', 'c (3)']) {
      w.clock.advance(1); // names sort by time (to the millisecond)
      const t = await beginHostAudit(dataDir, { event: 'volume-retired', target: who }, w.clock);
      await t.finish({ result: 'ok', reason: who });
    }
    expect(await drainHostAudit({ dataDir, ...w })).toBe(3);
    expect((await w.audit.read()).entries.map((e) => e.target).reverse()).toEqual(['a (1)', 'b (2)', 'c (3)']);
  });

  it('sets a damaged or foreign record aside (.invalid) without auditing it, and goes on with the others', async () => {
    const w = world();
    fs.mkdirSync(hostAuditDir(dataDir), { recursive: true, mode: 0o700 });
    const bad = [
      'not json',
      JSON.stringify({ schema: 1, event: 'login-succeeded', target: 'x', requestedAt: new Date(w.clock.now()).toISOString(), state: 'done', result: 'ok' }),
      JSON.stringify({ schema: 2, event: 'volume-retired', target: 'x', requestedAt: new Date(w.clock.now()).toISOString(), state: 'done', result: 'ok' }),
      JSON.stringify({ schema: 1, event: 'volume-retired', target: 'x', requestedAt: 'yesterday', state: 'done', result: 'ok' }),
      JSON.stringify({ schema: 1, event: 'volume-retired', target: 'x', requestedAt: new Date(w.clock.now()).toISOString(), state: 'done', result: 'maybe' }),
    ];
    bad.forEach((b, i) => fs.writeFileSync(path.join(hostAuditDir(dataDir), `20261001T000000000Z-0000000${i}.json`), b, { mode: 0o600 }));
    const t = await beginHostAudit(dataDir, { event: 'volume-retired', target: 'good (9)' }, w.clock);
    await t.finish({ result: 'ok', reason: 'fine' });
    expect(await drainHostAudit({ dataDir, ...w })).toBe(1);
    expect((await w.audit.read()).entries.map((e) => e.target)).toEqual(['good (9)']);
    expect(records().filter((f) => f.endsWith('.invalid'))).toHaveLength(bad.length);
    expect(records().filter((f) => f.endsWith('.json'))).toEqual([]);
    expect(w.logs.filter((l) => /host audit: .*set aside/.test(l))).toHaveLength(bad.length);
    // set aside once, not logged again
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
    expect(w.logs.filter((l) => /set aside/.test(l))).toHaveLength(bad.length);
  });

  it('refuses to begin when the record cannot be written (the action is then refused)', async () => {
    fs.writeFileSync(path.join(dataDir, 'gateway'), 'a file where the folder should be');
    await expect(beginHostAudit(dataDir, { event: 'volume-retired', target: 'artist (2)' }, fakeClock())).rejects.toThrow();
  });

  it('no folder yet: nothing to drain', async () => {
    const w = world();
    expect(await drainHostAudit({ dataDir, ...w })).toBe(0);
  });
});
