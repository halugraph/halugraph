import { API_PREFIX, PREVIEW_PATH, WS_PATH, appBase, appUrl, fallbackPreviewBase, wsOrigin } from './base';

const loc = (pathname: string, protocol = 'https:', host = 'halugraph.com') => ({ pathname, protocol, host });

describe('appBase (spec §13.6 item 1)', () => {
  it('is empty for a page served at the root (local mode)', () => {
    expect(appBase(loc('/'))).toBe('');
    expect(appBase(loc('/index.html'))).toBe('');
    expect(appBase(loc(''))).toBe('');
  });

  it("is the page's directory without its trailing slash", () => {
    expect(appBase(loc('/skmp/my-synth/'))).toBe('/skmp/my-synth');
    expect(appBase(loc('/skmp/my-synth/index.html'))).toBe('/skmp/my-synth');
    expect(appBase(loc('/u/p/'))).toBe('/u/p');
  });

  it('takes the directory of a path without a trailing slash (the page directory, like relative URLs do)', () => {
    expect(appBase(loc('/skmp/my-synth'))).toBe('/skmp');
    expect(appBase(loc('/x'))).toBe('');
  });

  it('keeps percent-encoding as the browser gives it (unicode, spaces)', () => {
    expect(appBase(loc('/%C3%A4da/my%20synth/'))).toBe('/%C3%A4da/my%20synth');
  });

  it('collapses repeated trailing slashes and ignores a missing location', () => {
    expect(appBase(loc('/skmp/my-synth//'))).toBe('/skmp/my-synth');
    expect(appBase(loc('//'))).toBe('');
    expect(appBase(undefined)).toBe('');
    expect(appBase({ pathname: undefined as unknown as string })).toBe('');
  });

  it('reads window.location by default (jsdom serves the page at the root)', () => {
    expect(appBase()).toBe('');
  });
});

describe('URLs under the base', () => {
  it('appUrl prefixes a root-relative path', () => {
    expect(appUrl(`${API_PREFIX}/project`, loc('/u/p/'))).toBe('/u/p/api/project');
    expect(appUrl(`${API_PREFIX}/project`, loc('/'))).toBe('/api/project');
  });

  it('wsOrigin follows the page scheme', () => {
    expect(wsOrigin(loc('/', 'https:', 'halugraph.com'))).toBe('wss://halugraph.com');
    expect(wsOrigin(loc('/', 'http:', 'hlg.localhost:4000'))).toBe('ws://hlg.localhost:4000');
  });

  it('the preview fallback lives under the base too', () => {
    expect(fallbackPreviewBase(loc('/u/p/'))).toBe('/u/p/preview/');
    expect(fallbackPreviewBase(loc('/'))).toBe('/preview/');
    expect(PREVIEW_PATH).toBe('/preview/');
    expect(WS_PATH).toBe('/ws');
    expect(API_PREFIX).toBe('/api');
  });
});
