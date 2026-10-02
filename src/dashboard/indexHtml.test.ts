/**
 * Spec §13.14 The sign-in page, "No theme flash" (and §13.6 The dashboard page): `src/dashboard/index.html` has exactly
 * one inline script — allowed by its hash in the gateway's CSP — that paints a **stored** `halugraph.theme` before the
 * app mounts, and nothing else: without a stored choice (or without storage) the stylesheet's `prefers-color-scheme`
 * stays in charge. Run here as the browser runs it, with each stored value and with storage that throws.
 */
import fs from 'node:fs';
import path from 'node:path';
import { inlineScriptHashes } from '../cloud/gateway/csp';

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
const inline = scripts.filter((m) => !/\ssrc\s*=/i.test(m[1]));
const body = inline[0]?.[2] ?? '';

/** Run the inline script with this `localStorage` and a recording `document`; → the background it painted, if any. */
function paint(storage: unknown): string | undefined {
  const style: { background?: string } = {};
  const scope = {
    get localStorage() {
      if (storage instanceof Error) throw storage;
      return storage;
    },
    document: { documentElement: { style } },
  };
  // the script's free names resolve to the scope (a sloppy-mode `with`, as the page's global object would)
  new Function('scope', `with (scope) {\n${body}\n}`)(scope);
  return style.background;
}

const stored = (v: string | null) => ({ getItem: (k: string) => (k === 'halugraph.theme' ? v : null) });

describe('src/dashboard/index.html: the theme painter (spec §13.14 No theme flash)', () => {
  it('has exactly one inline script (the gateway hashes exactly that one) besides the module entry', () => {
    expect(inline).toHaveLength(1);
    expect(inlineScriptHashes(html)).toHaveLength(1);
    expect(scripts).toHaveLength(2);
    expect(scripts.filter((m) => /\ssrc\s*=/i.test(m[1])).map((m) => m[1].trim())).toEqual(['type="module" src="./main.tsx"']);
    // one line, in the head, before the stylesheet's colours could be replaced by anything else
    expect(body.trim().split('\n')).toHaveLength(1);
    expect(html.indexOf(inline[0][0])).toBeLessThan(html.indexOf('</head>'));
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('a stored light → #ffffff, a stored dark → #1f1f1f (the dashboard\'s own backgrounds)', () => {
    expect(paint(stored('light'))).toBe('#ffffff');
    expect(paint(stored('dark'))).toBe('#1f1f1f');
  });

  it('nothing stored, another value, or storage that throws → no inline background: the CSS decides', () => {
    for (const v of [null, '', 'Light', 'system', 'auto', '"dark"', 'light ']) expect(paint(stored(v)), String(v)).toBeUndefined();
    expect(paint(new DOMException('The operation is insecure.', 'SecurityError'))).toBeUndefined();
    expect(paint({ getItem: () => { throw new Error('blocked'); } })).toBeUndefined();
    expect(paint(null)).toBeUndefined();
    expect(paint(undefined)).toBeUndefined();
  });

  it('the stylesheet still paints both schemes before any script (the same colours)', () => {
    expect(html).toMatch(/<style>[\s\S]*html \{ background: #1f1f1f; \}[\s\S]*prefers-color-scheme: light[\s\S]*background: #ffffff;[\s\S]*<\/style>/);
  });

  it('in this document (jsdom), a stored light paints the root element', () => {
    try {
      localStorage.setItem('halugraph.theme', 'light');
      document.documentElement.style.background = '';
      new Function(body)();
      expect(document.documentElement.style.background).toMatch(/rgb\(255, 255, 255\)|#ffffff/);
    } finally {
      localStorage.removeItem('halugraph.theme');
      document.documentElement.style.background = '';
    }
  });
});
