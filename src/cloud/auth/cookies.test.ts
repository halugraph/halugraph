import type { IncomingMessage } from 'node:http';
import { assistantCookieName, clearCookie, cookieAttrs, loginCookieName, previewCookieAttrs, previewCookieName, previewStateCookieName, readCookie, readCookies, serializeCookie, sessionCookieName } from './cookies';

const https = { publicUrl: 'https://halugraph.com' };
const http = { publicUrl: 'http://hlg.localhost:4100' };
const req = (cookie?: string | string[]) => ({ headers: cookie === undefined ? {} : { cookie } }) as unknown as IncomingMessage;

describe('cookie names (spec §13.3)', () => {
  it('uses __Host- names over https and plain names over http', () => {
    expect(sessionCookieName(https)).toBe('__Host-halugraph');
    expect(loginCookieName(https)).toBe('__Host-halugraph-login');
    expect(sessionCookieName(http)).toBe('hlg_session');
    expect(loginCookieName(http)).toBe('hlg_login');
    // (assistants, spec §13.19)
    expect([assistantCookieName(https), assistantCookieName(http)]).toEqual(['__Host-halugraph-assistant', 'hlg_assistant']);
    expect(sessionCookieName({ publicUrl: 'HTTPS://halugraph.com' })).toBe('__Host-halugraph');
  });
  it('preview access (spec §13.7): __Host-halugraph-preview / -preview-state over https, hlg_preview / hlg_preview_state over http', () => {
    expect(previewCookieName(https)).toBe('__Host-halugraph-preview');
    expect(previewStateCookieName(https)).toBe('__Host-halugraph-preview-state');
    expect(previewCookieName(http)).toBe('hlg_preview');
    expect(previewStateCookieName(http)).toBe('hlg_preview_state');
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

describe('the preview cookies (spec §13.7 Preview access)', () => {
  it('SameSite=None and Partitioned serialize after the others; each needs Secure', () => {
    expect(serializeCookie('a', 'v', { path: '/', secure: true, httpOnly: true, sameSite: 'None', partitioned: true })).toBe('a=v; Path=/; Secure; HttpOnly; SameSite=None; Partitioned');
    expect(() => serializeCookie('a', 'v', { secure: false, sameSite: 'None' })).toThrow(/SameSite=None needs Secure/);
    expect(() => serializeCookie('a', 'v', { sameSite: 'None' })).toThrow(/Secure/);
    expect(() => serializeCookie('a', 'v', { secure: false, partitioned: true })).toThrow(/Partitioned needs Secure/);
    expect(() => serializeCookie('a', 'v', { partitioned: true, sameSite: 'Lax' })).toThrow(/Secure/);
    expect(serializeCookie('a', 'v', { secure: true, partitioned: true })).toBe('a=v; Secure; Partitioned');
  });
  it('the __Host- rules still hold for them', () => {
    expect(() => serializeCookie('__Host-halugraph-preview', 'v', { path: '/x', secure: true, sameSite: 'None', partitioned: true })).toThrow(/Path/);
    expect(() => serializeCookie('__Host-halugraph-preview', 'v', { path: '/', secure: false, partitioned: true })).toThrow(/Secure/);
  });
  it('exact Set-Cookie strings over https and — variant A, measured by the spike — over http: the https attributes, plain names', () => {
    expect(serializeCookie(previewCookieName(https), '1.abc.def', previewCookieAttrs(43200))).toBe('__Host-halugraph-preview=1.abc.def; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=None; Partitioned');
    expect(serializeCookie(previewStateCookieName(https), '1.s.m', previewCookieAttrs(600))).toBe('__Host-halugraph-preview-state=1.s.m; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None; Partitioned');
    expect(serializeCookie(previewCookieName(http), '1.abc.def', previewCookieAttrs(43200))).toBe('hlg_preview=1.abc.def; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=None; Partitioned');
    expect(serializeCookie(previewStateCookieName(http), '1.s.m', previewCookieAttrs(30))).toBe('hlg_preview_state=1.s.m; Path=/; Max-Age=30; Secure; HttpOnly; SameSite=None; Partitioned');
    // deleting one: the same attributes, Max-Age=0 (a partitioned cookie is only removed by a partitioned Set-Cookie)
    expect(serializeCookie(previewCookieName(https), '', previewCookieAttrs(0))).toBe('__Host-halugraph-preview=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None; Partitioned');
  });
});

describe('readCookies', () => {
  it('returns every value of a name, in order (a partitioned and an unpartitioned one, a junk value a script wrote)', () => {
    expect(readCookies(req('p=1; q=x; p=2; p="3"; pp=4; p=5'), 'p')).toEqual(['1', '2', '3', '5']);
    expect(readCookies(req(['p=1', 'p=2; p=3']), 'p')).toEqual(['1', '2', '3']);
    expect(readCookies(req('p=; p=x'), 'p')).toEqual(['', 'x']);
    expect(readCookies(req(), 'p')).toEqual([]);
    expect(readCookies(req(''), 'p')).toEqual([]);
    expect(readCookies(req('P=1; xp=2; p x=3'), 'p')).toEqual([]);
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
