/**
 * What both routes of the broker use (requestParts.ts): a body read whole and at little cost whatever its pieces, and the refusal log (spec
 * §13.17 Audit and the journal). What Gemini's says is in broker.test.ts.
 */
import type http from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { makeRng } from '../../shared/testHelpers';
import { retainedArrayBuffers } from '../testing/harness';
import { manualClock } from '../testing/serviceFakes';
import { createRefusalLog, readBody } from './requestParts';

const who = (userId: number) => ({ userId, login: `u${userId}`, seq: userId });
const BUSY = { status: 503, code: 'busy' as const };

describe('readBody', () => {
  const request = () => new PassThrough() as PassThrough & http.IncomingMessage;
  const read = (req: http.IncomingMessage, cap: number) => readBody(req, null, cap, 60_000, () => true);

  it('pieces of every size come out in order', async () => {
    const seed = 4711;
    const rng = makeRng(seed);
    const sizes = [1, 4095, 4096, 4097, 65_535, 1, 65_536, 65_537, 2, ...Array.from({ length: 400 }, () => 1 + rng.int(9000))];
    const pieces = sizes.map((n, i) => Buffer.alloc(n, i % 251));
    const req = request();
    const got = read(req, 64 * 1024 * 1024);
    for (const p of pieces) if (!req.write(p)) await new Promise((ok) => req.once('drain', ok));
    req.end();
    const r = await got;
    expect(r.ok && r.raw.equals(Buffer.concat(pieces)), `seed ${seed}`).toBe(true);
  });

  it('an empty body', async () => {
    const req = request();
    const got = read(req, 10);
    req.end();
    expect(await got).toEqual({ ok: true, raw: Buffer.alloc(0) });
  });

  it('a body in pieces of one byte costs about its size, not an object for each piece', async () => {
    const req = request();
    const bytes = 400_000;
    const got = read(req, bytes);
    await retainedArrayBuffers();
    const before = process.memoryUsage();
    for (let i = 0; i < bytes; i++) req.emit('data', Buffer.from([i % 251]));
    await retainedArrayBuffers();
    const after = process.memoryUsage();
    // one object per piece would be more than 40 MiB
    expect((after.heapUsed + after.arrayBuffers - before.heapUsed - before.arrayBuffers) / 1024 / 1024).toBeLessThan(8);
    req.end();
    const r = await got;
    expect(r.ok && r.raw.length === bytes && r.raw.every((b, i) => b === i % 251)).toBe(true);
  });
});

describe('createRefusalLog', () => {
  it('two logs count apart: a flood on the local route leaves every line of the other', () => {
    const clock = manualClock(Date.parse('2026-12-31T10:00:00Z'));
    const lines: string[] = [];
    const log = (l: string) => void lines.push(l);
    const local = createRefusalLog({ clock, log, route: 'local' });
    const other = createRefusalLog({ clock, log });
    for (let i = 1; i <= 100; i++) local.record(who(i), BUSY, 'x');
    expect(lines).toHaveLength(60);
    expect(lines[0]).toBe('ai: u1 #1 local refused busy (503)');
    other.record(who(1), BUSY, 'x');
    expect(lines[60]).toBe('ai: u1 #1 refused busy (503)');
    clock.advance(60_000);
    local.flush(clock.now());
    expect(lines).toContain('ai: 40 local refusal line(s) left out in the last minute (at most 60 a minute)');
  });

  it('lastErrorOf: a stopping refusal at once, a retried one after six in a row; a success ends the row; 24 h', () => {
    const clock = manualClock(Date.parse('2026-12-31T10:00:00Z'));
    const r = createRefusalLog({ clock, log: () => undefined });
    for (let i = 0; i < 5; i++) r.record(who(1), BUSY, 'busy');
    r.succeeded(1);
    for (let i = 0; i < 5; i++) r.record(who(1), BUSY, 'busy');
    expect(r.lastErrorOf(1)).toBeNull();
    r.record(who(1), BUSY, 'busy');
    expect(r.lastErrorOf(1)).toEqual({ code: 'busy', text: 'busy', at: '2026-12-31T10:00:00.000Z' });
    r.record(who(1), { status: 403, code: 'off' }, 'off');
    expect(r.lastErrorOf(1)?.code).toBe('off');
    expect(r.lastErrorOf(2)).toBeNull();
    clock.advance(24 * 3_600_000 + 1);
    expect(r.lastErrorOf(1)).toBeNull();
  });
});
