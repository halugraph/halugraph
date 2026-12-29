import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRng } from '../../shared/testHelpers';
import { formatCdKey } from '../../shared/cdKey';
import { HOST_AUDIT_EVENTS } from './hostAudit';
import { newCdKey } from './signupStore';
import { auditBacklog, auditFileName, auditIdle, createAuditLog, IDENTITY_AUDIT_EVENTS, redactSecrets } from './audit';
import { fakeClock } from './testTimers';

const WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = new Uint8Array(32).fill(7);
let dataDir: string;
beforeEach(async () => {
  dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-audit-'));
});
afterEach(async () => {
  await fsp.rm(dataDir, { recursive: true, force: true });
});

const auditDir = () => path.join(dataDir, 'gateway', 'audit');
const hmac = (s: string) => createHmac('sha256', KEY).update(s).digest('hex');
const lines = (file: string) => fs.readFileSync(path.join(auditDir(), file), 'utf8').split('\n').filter(Boolean);

describe.skipIf(WIN)('audit log (spec §13.10) — cloud mode is Linux-only (spec §13)', () => {
  it('names files by UTC month', () => {
    expect(auditFileName(Date.UTC(2026, 0, 31, 23, 59))).toBe('audit-2026-01.jsonl');
    expect(auditFileName(Date.UTC(2026, 11, 1))).toBe('audit-2026-12.jsonl');
  });

  it('writes one JSON line per event, chained by HMAC-SHA-256 of the previous line', async () => {
    const clock = fakeClock(Date.UTC(2026, 9, 1, 8, 0, 0));
    const log = createAuditLog({ dataDir, key: KEY, clock });
    await log.write({ event: 'login-started', actor: null, ip: '203.0.113.9', requestId: 'r1', result: 'ok' });
    clock.advance(1000);
    await log.write({ event: 'login-succeeded', actor: { id: 1, login: 'skmp' }, ip: '203.0.113.9', target: 'session abc', result: 'ok' });
    const ls = lines('audit-2026-10.jsonl');
    expect(ls).toHaveLength(2);
    const [a, b] = ls.map((l) => JSON.parse(l));
    expect(a).toEqual({ ts: '2026-10-01T08:00:00.000Z', event: 'login-started', actor: null, ip: '203.0.113.9', requestId: 'r1', result: 'ok', prev: hmac('') });
    expect(Object.keys(a)).toEqual(['ts', 'event', 'actor', 'ip', 'requestId', 'result', 'prev']);
    expect(b.prev).toBe(hmac(ls[0]));
    expect(b.actor).toEqual({ id: 1, login: 'skmp' });
    expect(await log.verify()).toEqual({ ok: true, lines: 2 });
  });

  it('keeps files 0600 in a 0700 folder', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.write({ event: 'x', actor: null, result: 'ok' });
    expect(fs.statSync(auditDir()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(auditDir(), 'audit-2026-10.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('chains across months and across restarts', async () => {
    const clock = fakeClock(Date.UTC(2026, 8, 30, 23, 59, 59));
    const first = createAuditLog({ dataDir, key: KEY, clock });
    await first.write({ event: 'a', actor: null, result: 'ok' });
    clock.advance(2000);
    const second = createAuditLog({ dataDir, key: KEY, clock }); // a restarted gateway
    await second.write({ event: 'b', actor: null, result: 'ok' });
    const sep = lines('audit-2026-09.jsonl');
    const oct = lines('audit-2026-10.jsonl');
    expect(JSON.parse(oct[0]).prev).toBe(hmac(sep[0]));
    expect(await second.verify()).toEqual({ ok: true, lines: 2 });
  });

  it('serializes concurrent writes into one unbroken chain', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await Promise.all(Array.from({ length: 40 }, (_, i) => log.write({ event: `e${i}`, actor: null, result: 'ok' })));
    expect(await log.verify()).toEqual({ ok: true, lines: 40 });
  });

  it('verify finds an edited, removed, inserted or reordered line (seeded)', async () => {
    const seed = 1310;
    const rng = makeRng(seed);
    const clock = fakeClock();
    const log = createAuditLog({ dataDir, key: KEY, clock });
    for (let i = 0; i < 12; i++) await log.write({ event: `e${i}`, actor: { id: i + 1, login: `u${i}` }, result: 'ok', target: `t${i}` });
    const file = path.join(auditDir(), 'audit-2026-10.jsonl');
    const orig = fs.readFileSync(file, 'utf8');
    const ls = orig.split('\n').filter(Boolean);
    const at = 1 + rng.int(ls.length - 2);
    const variants: [string, string[]][] = [
      ['edit', ls.map((l, i) => (i === at ? l.replace(`"e${at}"`, '"forged"') : l))],
      ['remove', ls.filter((_, i) => i !== at)],
      ['insert', [...ls.slice(0, at), ls[at], ...ls.slice(at)]],
      ['swap', ls.map((l, i) => (i === at ? ls[at + 1] : i === at + 1 ? ls[at] : l))],
      ['not json', ls.map((l, i) => (i === at ? '{oops' : l))],
    ];
    for (const [name, v] of variants) {
      fs.writeFileSync(file, v.join('\n') + '\n');
      const r = await log.verify();
      expect(r.ok, `${name}, seed ${seed}`).toBe(false);
      if (!r.ok) {
        expect(r.file).toBe('audit-2026-10.jsonl');
        expect(r.line, `${name}, seed ${seed}`).toBeGreaterThanOrEqual(at);
        expect(r.line, `${name}, seed ${seed}`).toBeLessThanOrEqual(at + 2);
      }
    }
    fs.writeFileSync(file, orig);
    expect((await log.verify()).ok).toBe(true);
    // a line forged without the key cannot be appended
    const forged = JSON.stringify({ ts: 'x', event: 'forged', actor: null, result: 'ok', prev: hmac('wrong') });
    fs.appendFileSync(file, forged + '\n');
    expect(await log.verify()).toEqual({ ok: false, file: 'audit-2026-10.jsonl', line: 13 });
  });

  it('verify finds the newest lines cut off, or the newest month file removed (finding #33)', async () => {
    const clock = fakeClock(Date.UTC(2026, 8, 30, 23, 59, 0));
    const log = createAuditLog({ dataDir, key: KEY, clock });
    for (let i = 0; i < 6; i++) {
      await log.write({ event: `e${i}`, actor: null, result: 'ok' });
      clock.advance(20_000); // e3.. land in October
    }
    expect(await log.verify()).toEqual({ ok: true, lines: 6 });
    const oct = path.join(auditDir(), 'audit-2026-10.jsonl');
    const orig = fs.readFileSync(oct, 'utf8');
    // the two newest lines cut
    fs.writeFileSync(oct, orig.split('\n').slice(0, 1).join('\n') + '\n');
    expect(await log.verify()).toMatchObject({ ok: false, file: 'audit-2026-10.jsonl', line: 3 });
    // the whole newest month file removed
    fs.rmSync(oct);
    expect(await log.verify()).toMatchObject({ ok: false, file: 'audit-2026-10.jsonl', line: 3 });
    fs.writeFileSync(oct, orig);
    expect(await log.verify()).toEqual({ ok: true, lines: 6 });
  });

  it('the head record cannot be moved back, forged or removed without the key (finding #33)', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    for (let i = 0; i < 4; i++) await log.write({ event: `e${i}`, actor: null, result: 'ok' });
    const headFile = path.join(auditDir(), 'audit-head.json');
    const head = JSON.parse(fs.readFileSync(headFile, 'utf8'));
    expect(head).toMatchObject({ file: 'audit-2026-10.jsonl', line: 4 });
    expect(fs.statSync(headFile).mode & 0o777).toBe(0o600);
    const file = path.join(auditDir(), 'audit-2026-10.jsonl');
    const ls = lines('audit-2026-10.jsonl');
    // cut a line and point the head at the new last one (without the key)
    fs.writeFileSync(file, ls.slice(0, 3).join('\n') + '\n');
    fs.writeFileSync(headFile, JSON.stringify({ ...head, line: 3, last: hmac(ls[2]) }));
    expect((await log.verify()).ok).toBe(false);
    // removing the head while lines exist is noticed too
    fs.rmSync(headFile);
    expect((await log.verify()).ok).toBe(false);
  });

  it('lines written after the head (a crash between the line and the head) still verify', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    const headFile = path.join(auditDir(), 'audit-head.json');
    const before = fs.readFileSync(headFile);
    await log.write({ event: 'b', actor: null, result: 'ok' });
    fs.writeFileSync(headFile, before); // the head of the line before
    expect(await log.verify()).toEqual({ ok: true, lines: 2 });
    // a head that cannot be written does not refuse the action (the line is in the log)
    fs.rmSync(headFile);
    fs.mkdirSync(headFile);
    const out: string[] = [];
    const again = createAuditLog({ dataDir, key: KEY, clock: fakeClock(), log: (l) => out.push(l) });
    await again.write({ event: 'c', actor: null, result: 'ok' });
    expect(out.some((l) => /head/.test(l))).toBe(true);
  });

  it('verify fails on another key', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    const other = createAuditLog({ dataDir, key: new Uint8Array(32).fill(8), clock: fakeClock() });
    expect(await other.verify()).toEqual({ ok: false, file: 'audit-2026-10.jsonl', line: 1 });
  });

  it('verify of an empty log is ok', async () => {
    expect(await createAuditLog({ dataDir, key: KEY, clock: fakeClock() }).verify()).toEqual({ ok: true, lines: 0 });
  });

  it('never writes secrets: tokens, cookie values and long random strings are redacted', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    const cookie = 'q3Zx8K_1mPa9-LrTt0vYbWc2NdEe4FgHh5IiJj6KkLl';
    await log.write({
      event: 'push',
      actor: { id: 1, login: 'skmp' },
      result: 'failed',
      target: 'skmp/synth main',
      reason: `remote said ghu_abcdefghijklmnop0123 and ghs_ZZZZZZZZZZZZZZZZZZZZ and github_pat_11ABCDEFG0123456789_x cookie=${cookie}`,
    });
    const text = fs.readFileSync(path.join(auditDir(), 'audit-2026-10.jsonl'), 'utf8');
    expect(text).not.toMatch(/ghu_|ghs_|github_pat_/);
    expect(text).not.toContain(cookie);
    expect(text).toContain('[redacted]');
  });

  it('keeps hashes and git shas (lower-case hex) readable', () => {
    const sha = 'a'.repeat(40);
    const sha256 = '0123456789abcdef'.repeat(4);
    expect(redactSecrets(`old ${sha} → new ${sha256}`)).toBe(`old ${sha} → new ${sha256}`);
  });

  it('a CD-Key never reaches a line, however it was typed; a batch and its number do', () => {
    const key = newCdKey();
    for (const typed of [key, formatCdKey(key), formatCdKey(key).toLowerCase()]) expect(redactSecrets(`tried ${typed} here`), typed).not.toContain(typed);
    expect(redactSecrets('CD-Key friends-1 #17')).toBe('CD-Key friends-1 #17');
  });

  it('strips control characters and caps field lengths (a line break cannot forge a line)', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.write({ event: 'x\n{"forged":1}', actor: null, result: 'ok', target: 't'.repeat(5000), reason: 'r\u0000\r\n' });
    const ls = lines('audit-2026-10.jsonl');
    expect(ls).toHaveLength(1);
    const e = JSON.parse(ls[0]);
    expect(e.event).toBe('x{"forged":1}');
    expect(e.target.length).toBe(512);
    expect(e.reason).toBe('r');
  });

  it('refuses an invalid result and an empty key', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await expect(log.write({ event: 'x', actor: null, result: 'maybe' as 'ok' })).rejects.toThrow();
    expect(() => createAuditLog({ dataDir, key: new Uint8Array(0), clock: fakeClock() })).toThrow();
  });

  it('a write failure throws, so the caller refuses the action (a read-only file)', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    const file = path.join(auditDir(), 'audit-2026-10.jsonl');
    fs.chmodSync(file, 0o400);
    if (process.getuid?.() === 0) return; // root ignores modes
    await expect(log.write({ event: 'b', actor: null, result: 'ok' })).rejects.toThrow();
    fs.chmodSync(file, 0o600);
    await log.write({ event: 'c', actor: null, result: 'ok' });
    expect(await log.verify()).toEqual({ ok: true, lines: 2 });
  });

  it('a write that fails after its bytes reached the file takes them back (the chain stays whole)', async () => {
    let fail = false;
    const log = createAuditLog({
      dataDir,
      key: KEY,
      clock: fakeClock(),
      afterWriteForTests: () => {
        if (fail) throw new Error('EIO');
      },
    });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    fail = true;
    await expect(log.write({ event: 'b', actor: null, result: 'ok' })).rejects.toThrow('EIO');
    fail = false;
    await log.write({ event: 'c', actor: null, result: 'ok' });
    expect(lines('audit-2026-10.jsonl').map((l) => JSON.parse(l).event)).toEqual(['a', 'c']);
    expect(await log.verify()).toEqual({ ok: true, lines: 2 });
  });

  it('bounds its queue: past maxQueued a write fails at once (its action is refused), and nothing is lost below it (round 5)', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock(), maxQueued: 50 });
    expect(log.pending()).toBe(0);
    // 3000 writes issued at once (a flood): the first 50 wait their turn, every other one is refused right away
    const results = Array.from({ length: 3000 }, (_, i) => log.write({ event: 'request-refused', actor: null, target: `t${i}`, result: 'refused' }).then(
      () => 'written',
      (e: Error) => e,
    ));
    expect(log.pending()).toBe(50);
    const settled = await Promise.all(results);
    const refused = settled.filter((r): r is Error => r instanceof Error);
    expect(settled.filter((r) => r === 'written')).toHaveLength(50);
    expect(refused).toHaveLength(2950);
    expect(refused[0].name).toBe('AuditBusyError');
    expect(refused[0].message).toMatch(/waiting to be written/);
    expect(log.pending()).toBe(0);
    expect(lines('audit-2026-10.jsonl')).toHaveLength(50);
    // drained: a write is accepted again, and the chain is whole
    await log.write({ event: 'login-started', actor: null, result: 'ok' });
    expect(await log.verify()).toEqual({ ok: true, lines: 51 });
    expect(auditBacklog(log)).toBe(0);
    expect(auditBacklog({ write: async () => {}, read: async () => ({ entries: [] }), verify: async () => ({ ok: true, lines: 0 }) })).toBe(0);
  });

  it('idle() settles once every line accepted so far, and every line accepted while it waits, is written with its head (the gateway\'s close() waits for it)', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.idle(); // nothing waiting: at once
    const writes = Array.from({ length: 20 }, (_, i) => log.write({ event: 'request-refused', actor: null, target: `t${i}`, result: 'refused' }));
    // a refused line does not hold it up
    const refused = log.write({ event: 'x', actor: null, result: 'maybe' as 'ok' }).then(
      () => null,
      (e: Error) => e,
    );
    const idle = log.idle();
    const late = log.write({ event: 'late', actor: null, result: 'ok' });
    await idle;
    expect(log.pending()).toBe(0);
    const [file] = fs.readdirSync(auditDir()).filter((f) => f.endsWith('.jsonl'));
    expect(lines(file).map((l) => JSON.parse(l).event)).toEqual([...Array.from({ length: 20 }, () => 'request-refused'), 'late']);
    expect(JSON.parse(fs.readFileSync(path.join(auditDir(), 'audit-head.json'), 'utf8'))).toMatchObject({ file, line: 21 });
    await Promise.all([...writes, late]);
    expect(await refused).toBeInstanceOf(Error);
    expect(await log.verify()).toEqual({ ok: true, lines: 21 });
    // auditIdle: the same for a log that says, at once for one that does not
    let asked = 0;
    const saying = { ...log, idle: async () => void asked++ };
    await auditIdle(saying);
    expect(asked).toBe(1);
    await auditIdle({ write: async () => {}, read: async () => ({ entries: [] }), verify: async () => ({ ok: true, lines: 0 }) });
  });

  it('a torn last line (a crash mid-write) is cut before the next write', async () => {
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    await log.write({ event: 'a', actor: null, result: 'ok' });
    const file = path.join(auditDir(), 'audit-2026-10.jsonl');
    fs.appendFileSync(file, '{"ts":"2026');
    const restarted = createAuditLog({ dataDir, key: KEY, clock: fakeClock() });
    expect((await restarted.verify()).ok).toBe(false);
    await restarted.write({ event: 'b', actor: null, result: 'ok' });
    expect(await restarted.verify()).toEqual({ ok: true, lines: 2 });
  });

  it('reads newest first with a cursor', async () => {
    const clock = fakeClock(Date.UTC(2026, 8, 30, 23, 59, 0));
    const log = createAuditLog({ dataDir, key: KEY, clock });
    for (let i = 0; i < 5; i++) {
      await log.write({ event: `e${i}`, actor: null, result: 'ok' });
      clock.advance(30_000); // e2.. land in October
    }
    const p1 = await log.read(undefined, 2);
    expect(p1.entries.map((e) => e.event)).toEqual(['e4', 'e3']);
    expect(p1.next).toBeTruthy();
    const p2 = await log.read(p1.next, 2);
    expect(p2.entries.map((e) => e.event)).toEqual(['e2', 'e1']);
    const p3 = await log.read(p2.next, 2);
    expect(p3.entries.map((e) => e.event)).toEqual(['e0']);
    expect(p3.next).toBeUndefined();
    expect((await log.read('garbage', 2)).entries.map((e) => e.event)).toEqual(['e4', 'e3']);
  });

  it('keeps 12 months; the chain stays verifiable after old files are removed', async () => {
    const clock = fakeClock(Date.UTC(2025, 0, 15));
    const log = createAuditLog({ dataDir, key: KEY, clock });
    for (let m = 0; m < 16; m++) {
      await log.write({ event: `m${m}`, actor: null, result: 'ok' });
      clock.set(Date.UTC(2025, m + 1, 15));
    }
    const files = fs.readdirSync(auditDir()).filter((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
    expect(files[0]).toBe('audit-2025-04.jsonl');
    expect(files[files.length - 1]).toBe('audit-2026-04.jsonl');
    expect(files).toHaveLength(13);
    expect(await log.verify()).toEqual({ ok: true, lines: 13 });
    // removing the oldest remaining file by hand is detected …
    fs.rmSync(path.join(auditDir(), 'audit-2025-04.jsonl'));
    expect((await log.verify()).ok).toBe(false);
    // … also when the anchor is rewritten without the key
    const first = JSON.parse(lines('audit-2025-05.jsonl')[0]).prev;
    fs.writeFileSync(path.join(auditDir(), 'audit-anchor.json'), JSON.stringify({ file: 'audit-2025-05.jsonl', prev: first, mac: 'f'.repeat(64) }));
    expect(await log.verify()).toEqual({ ok: false, file: 'audit-2025-05.jsonl', line: 1 });
  });

  it('copies each line to the journal', async () => {
    const out: string[] = [];
    const log = createAuditLog({ dataDir, key: KEY, clock: fakeClock(), log: (l) => out.push(l) });
    await log.write({ event: 'login-started', actor: null, result: 'ok' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^audit: \{"ts"/);
  });
});

/** The event names spec §13.10 lists (its "Events (kebab-case names)" bullet). */
function specAuditEvents(): Set<string> {
  const spec = fs.readFileSync(path.join(HERE, '..', '..', '..', 'docs', 'spec.md'), 'utf8');
  const section = spec.slice(spec.indexOf('### 13.10 Audit log'), spec.indexOf('### 13.11'));
  const start = section.indexOf('* Events (kebab-case names):');
  expect(start, 'spec §13.10 lists the events in a bullet "* Events (kebab-case names):"').toBeGreaterThan(-1);
  const bullet = section.slice(start, section.indexOf('\n* ', start + 1));
  return new Set([...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
}

describe('audit event names (spec §13.10)', () => {
  it('every event the identity area writes is kebab-case and listed in spec §13.10', () => {
    const listed = specAuditEvents();
    for (const e of ['login-started', 'login-succeeded', 'login-refused', 'logout', 'session-ended', 'acl-loaded', 'acl-invalid', 'revoked']) expect(listed.has(e), e).toBe(true);
    for (const e of IDENTITY_AUDIT_EVENTS) {
      expect(e, e).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
      expect(listed.has(e), `${e} is not in spec §13.10`).toBe(true);
    }
  });

  it('the identity area writes events only through IDENTITY_AUDIT_EVENTS and the HOST_AUDIT_EVENTS of the host CLI (no string literal elsewhere)', () => {
    const dir = HERE;
    const known = new Set<string>([...IDENTITY_AUDIT_EVENTS, ...HOST_AUDIT_EVENTS]);
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const m of src.matchAll(/\bevent:\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/g)) {
        const name = m[1] ?? m[2] ?? m[3];
        expect(known.has(name), `${f}: event ${JSON.stringify(name)}`).toBe(true);
      }
    }
  });
});
