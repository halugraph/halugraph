import { TERMINAL_TOKEN_META } from '../../shared/api';
import { readTerminalToken, terminalSocketUrl } from './token';

function setMeta(content: string | null, name = TERMINAL_TOKEN_META): HTMLMetaElement | null {
  for (const m of document.head.querySelectorAll('meta[data-test-token]')) m.remove();
  if (content === null) return null;
  const meta = document.createElement('meta');
  meta.setAttribute('name', name);
  meta.setAttribute('content', content);
  meta.setAttribute('data-test-token', '');
  document.head.appendChild(meta);
  return meta;
}

afterEach(() => setMeta(null));

describe('readTerminalToken', () => {
  it('reads the <meta name="halugraph-terminal-token"> content', () => {
    setMeta('s3cr3t-Token_value');
    expect(readTerminalToken()).toBe('s3cr3t-Token_value');
  });

  it('is null without the meta tag, with an empty or blank one, or with another name', () => {
    expect(readTerminalToken()).toBeNull();
    setMeta('');
    expect(readTerminalToken()).toBeNull();
    setMeta('   ');
    expect(readTerminalToken()).toBeNull();
    setMeta('x', 'halugraph-terminal-token-2');
    expect(readTerminalToken()).toBeNull();
  });

  it('trims surrounding whitespace', () => {
    setMeta('  abc \n');
    expect(readTerminalToken()).toBe('abc');
  });

  it('reads it again every time (a new page load can rotate it)', () => {
    const meta = setMeta('one')!;
    expect(readTerminalToken()).toBe('one');
    meta.setAttribute('content', 'two');
    expect(readTerminalToken()).toBe('two');
  });

  it('takes an explicit document (no global lookup)', () => {
    const doc = document.implementation.createHTMLDocument('x');
    const meta = doc.createElement('meta');
    meta.name = TERMINAL_TOKEN_META;
    meta.content = 'other-doc';
    doc.head.appendChild(meta);
    expect(readTerminalToken(doc)).toBe('other-doc');
    expect(readTerminalToken()).toBeNull();
  });
});

describe('terminalSocketUrl', () => {
  it('builds ws://host/ws/terminal/<id>?token=… for http pages and wss for https', () => {
    expect(terminalSocketUrl('t3', 'abc', { protocol: 'http:', host: '127.0.0.1:4747' })).toBe('ws://127.0.0.1:4747/ws/terminal/t3?token=abc');
    expect(terminalSocketUrl('t3', 'abc', { protocol: 'https:', host: 'example.test' })).toBe('wss://example.test/ws/terminal/t3?token=abc');
  });

  it('(M7) lives under the page base path in the cloud: /<login>/<slug>/ws/terminal/<id>', () => {
    expect(terminalSocketUrl('t3', 'abc', { protocol: 'https:', host: 'halugraph.com', pathname: '/skmp/my-synth/' })).toBe(
      'wss://halugraph.com/skmp/my-synth/ws/terminal/t3?token=abc',
    );
    expect(terminalSocketUrl('t3', null, { protocol: 'http:', host: 'hlg.localhost:4000', pathname: '/u/p/' })).toBe('ws://hlg.localhost:4000/u/p/ws/terminal/t3');
  });

  it('percent-encodes the id and the token', () => {
    expect(terminalSocketUrl('a/b c', 'x+y&z=1', { protocol: 'http:', host: 'h' })).toBe('ws://h/ws/terminal/a%2Fb%20c?token=x%2By%26z%3D1');
  });

  it('omits the token query without a token (the server answers 403 — never a guessed token)', () => {
    expect(terminalSocketUrl('t1', null, { protocol: 'http:', host: 'h' })).toBe('ws://h/ws/terminal/t1');
  });

  it('defaults to window.location', () => {
    const url = terminalSocketUrl('t1', 'k');
    expect(url).toBe(`${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/ws/terminal/t1?token=k`);
  });
});
