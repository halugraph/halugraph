import type { IncomingMessage } from 'node:http';
import { clearCookie, cookieAttrs, loginCookieName, readCookie, serializeCookie, sessionCookieName } from './cookies';

const https = { publicUrl: 'https://halugraph.com' };
const http = { publicUrl: 'http://hlg.localhost:4100' };
const req = (cookie?: string | string[]) => ({ headers: cookie === undefined ? {} : { cookie } }) as unknown as IncomingMessage;

describe('cookie names (spec §13.3)', () => {
  it('uses __Host- names over https and plain names over http', () => {
    expect(sessionCookieName(https)).toBe('__Host-halugraph');
    expect(loginCookieName(https)).toBe('__Host-halugraph-login');
    expect(sessionCookieName(http)).toBe('hlg_session');
    expect(loginCookieName(http)).toBe('hlg_login');
    expect(sessionCookieName({ publicUrl: 'HTTPS://halugraph.com' })).toBe('__Host-halugraph');
  });
});

describe('serializeCookie', () => {
  it('writes the session cookie of the spec over https', () => {
    expect(serializeCookie('__Host-halugraph', 'abc', cookieAttrs(https))).toBe('__Host-halugraph=abc; Path=/; Secure; HttpOnly; SameSite=Lax');
    expect(serializeCookie('__Host-halugraph-login', 'x', cookieAttrs(https, 600))).toBe('__Host-halugraph-login=x; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax');
  });
  it('drops Secure over http (development only)', () => {
    expect(serializeCookie('hlg_session', 'abc', cookieAttrs(http))).toBe('hlg_session=abc; Path=/; HttpOnly; SameSite=Lax');
  });
  it('clears a cookie with Max-Age=0 and the same attributes', () => {
    expect(clearCookie(https, '__Host-halugraph')).toBe('__Host-halugraph=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax');
  });
  it('refuses names and values that could inject attributes', () => {
    expect(() => serializeCookie('a b', 'x', {})).toThrow();
    expect(() => serializeCookie('a;b', 'x', {})).toThrow();
    expect(() => serializeCookie('', 'x', {})).toThrow();
    expect(() => serializeCookie('a', 'x; Domain=evil.com', {})).toThrow();
    expect(() => serializeCookie('a', 'x\r\nSet-Cookie: y=1', {})).toThrow();
    expect(() => serializeCookie('a', 'ü', {})).toThrow();
    expect(() => serializeCookie('a', 'x', { maxAge: -1 })).toThrow();
    expect(() => serializeCookie('a', 'x', { maxAge: 1.5 })).toThrow();
  });
  it('enforces the prefix rules: __Host- needs Secure and Path=/, __Secure- needs Secure', () => {
    expect(() => serializeCookie('__Host-x', 'v', { path: '/', secure: false })).toThrow(/Secure/);
    expect(() => serializeCookie('__Host-x', 'v', { path: '/a', secure: true })).toThrow(/Path/);
    expect(() => serializeCookie('__Secure-x', 'v', { secure: false })).toThrow(/Secure/);
    expect(serializeCookie('__Secure-x', 'v', { secure: true })).toBe('__Secure-x=v; Secure');
  });
});

describe('readCookie', () => {
  it('finds a cookie by its exact name', () => {
    expect(readCookie(req('a=1; __Host-halugraph=abc; b=2'), '__Host-halugraph')).toBe('abc');
    expect(readCookie(req('hlg_session=dev'), '__Host-halugraph')).toBeNull();
    expect(readCookie(req('__host-halugraph=abc'), '__Host-halugraph')).toBeNull();
    expect(readCookie(req(), 'a')).toBeNull();
    expect(readCookie(req(''), 'a')).toBeNull();
  });
  it('takes the first of duplicates, strips quotes, and tolerates junk', () => {
    expect(readCookie(req('a=1; a=2'), 'a')).toBe('1');
    expect(readCookie(req('a="q"'), 'a')).toBe('q');
    expect(readCookie(req(';;; =x; novalue; a=ok'), 'a')).toBe('ok');
    expect(readCookie(req(['a=1', 'b=2']), 'b')).toBe('2');
    expect(readCookie(req('a=x=y'), 'a')).toBe('x=y');
  });
  it('does not match a name that is a prefix or suffix of another', () => {
    expect(readCookie(req('xa=1; ax=2'), 'a')).toBeNull();
    expect(readCookie(req('__Host-halugraph-login=L; __Host-halugraph=S'), '__Host-halugraph')).toBe('S');
  });
});
