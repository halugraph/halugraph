import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { BodyError, fieldsOf, readBody } from './http';
import { createPendingStore, MAX_REQUESTS } from './pending';
import { requestedScopes, validScopes } from './scopes';

const request = { client: 'claude', redirect: 'x', challenge: 'c', scopes: ['projects:read' as const], resource: 'r', state: null };
const code = (userId: number) => ({ userId, client: 'claude', redirect: 'x', challenge: 'c', scopes: ['projects:read' as const], resource: 'r', sessionId: 's', browser: undefined, password: null, access: 0 });

describe('requests and codes under way', () => {
  it('a flood from one network throws out its own requests, not somebody else’s', () => {
    const p = createPendingStore({ clock: { now: () => 1 } });
    const mine = p.addRequest(request, '198.51.100.1', null);
    for (let i = 0; i < 2000; i++) p.addRequest(request, `2001:db8:1:${(i % 60000).toString(16)}::1`, null);
    expect(p.size().requests).toBe(MAX_REQUESTS);
    expect(p.request(mine.id, mine.browser, 1)).not.toBeNull();
    for (let i = 0; i < 100; i++) p.addRequest(request, '203.0.113.9', null);
    expect(p.request(mine.id, mine.browser, 1)).not.toBeNull();
  });

  it('forgets a user’s requests and codes, and a used code only after a while', () => {
    let now = 0;
    const p = createPendingStore({ clock: { now: () => now } });
    const r = p.addRequest(request, '198.51.100.1', 'not a cookie of ours');
    expect(r.browser).toMatch(/^[A-Za-z0-9_-]{43}$/);
    p.request(r.id, r.browser, 1);
    const [a, b] = [p.addCode(code(1)), p.addCode(code(2))];
    expect([...p.users()].sort()).toEqual([1, 2]);
    p.dropUser(1);
    expect(p.takeCode(a)).toBeNull();
    expect(p.request(r.id, r.browser, 1)).toBeNull();
    expect(p.takeCode(b)?.code?.userId).toBe(2);
    expect(p.takeCode(b)).toMatchObject({ code: null, used: { replayed: true } });
    now = 11 * 60_000;
    p.addCode(code(3)); // clears up
    expect(p.takeCode(b)).toBeNull();
    expect(p.takeCode('x')).toBeNull();
  });
});

describe('scopes', () => {
  it('reading is always part of it; offline_access is accepted and not granted', () => {
    expect([undefined, '', 'offline_access', 'projects:work', 'projects:read', 'projects:read  projects:work', 'x', 'projects:read x'].map((s) => requestedScopes(s)?.length ?? null)).toEqual([2, 2, 2, 2, 1, 2, null, null]);
  });
  it('a scope whose meaning grew no longer counts for an older consent', () => {
    expect(validScopes({ scopes: ['projects:read', 'projects:work'], consent: { 'projects:read': 1, 'projects:work': 0 } })).toEqual(['projects:read']);
  });
});

describe('bodies', () => {
  const req = (parts: (string | Buffer)[], headers: Record<string, string> = {}) => Object.assign(Readable.from(parts.map((p) => Buffer.from(p))), { headers: { 'content-type': 'application/json', ...headers } }) as unknown as IncomingMessage;
  const status = (p: Promise<unknown>) => p.then(() => 200, (e: BodyError) => e.status);
  it('one type, a limit, UTF-8 and a time', async () => {
    expect(await readBody(req(['{"a":', '1}']), 'application/json', 10)).toBe('{"a":1}');
    expect(await status(readBody(req(['x'.repeat(11)]), 'application/json', 10))).toBe(413);
    expect(await status(readBody(req(['x'], { 'content-length': '11' }), 'application/json', 10))).toBe(413);
    expect(await status(readBody(req(['x'], { 'content-type': 'text/plain' }), 'application/json', 10))).toBe(415);
    expect(await status(readBody(req([Buffer.from([0xff])]), 'application/json', 10))).toBe(400);
    const silent = Object.assign(new Readable({ read() {} }), { headers: { 'content-type': 'application/json' } }) as unknown as IncomingMessage;
    expect(await status(readBody(silent, 'application/json', 10, 20))).toBe(408);
  });
  it('names repeated fields; an empty one counts as not sent', () => {
    const { fields, repeated } = fieldsOf(new URLSearchParams('a=1&a=2&b=3&c=&d=&d=1'));
    expect([fields.get('a'), fields.get('b'), fields.has('c'), [...repeated]]).toEqual(['1', '3', false, ['a', 'd']]);
  });
});
