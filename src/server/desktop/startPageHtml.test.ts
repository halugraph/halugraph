/**
 * The start page's HTML (spec §14.6): one inline script and one style element whose hashes are the CSP, nothing a
 * hash cannot cover (no event-handler or style attributes, no external resources), the UI's colours in both schemes,
 * the favicon of the UI, the texts of §14.5. The page's behaviour runs in startPageHtml.dom.test.ts (jsdom) and in a
 * real browser in e2e/desktop-start.spec.ts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_TEXT } from '../../shared/desktop';
import { START_PAGE_CSP, START_PAGE_HTML, START_PAGE_SCRIPT, START_PAGE_STYLE, START_PAGE_WORDS, sourceHash } from './startPageHtml';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const hash = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;

describe('the start page HTML', () => {
  it('has exactly one inline script and one style element, and they are the exported sources', () => {
    const scripts = [...START_PAGE_HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toBe('');
    expect(scripts[0][2]).toBe(START_PAGE_SCRIPT);
    const styles = [...START_PAGE_HTML.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi)];
    expect(styles).toHaveLength(1);
    expect(styles[0][2]).toBe(START_PAGE_STYLE);
  });

  it('the CSP names exactly their SHA-256 hashes and nothing loads from elsewhere', () => {
    expect(sourceHash(START_PAGE_SCRIPT)).toBe(hash(START_PAGE_SCRIPT));
    expect(START_PAGE_CSP).toBe(
      `default-src 'none'; script-src ${hash(START_PAGE_SCRIPT)}; style-src ${hash(START_PAGE_STYLE)}; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    // nothing a hash cannot cover, and nothing from another origin
    expect(START_PAGE_HTML).not.toMatch(/\son[a-z]+\s*=/i);
    expect(START_PAGE_HTML).not.toMatch(/\sstyle\s*=/i);
    expect(START_PAGE_HTML).not.toMatch(/javascript:/i);
    const withoutDataUris = START_PAGE_HTML.replace(/"data:[^"]*"/g, '"data:"');
    expect(withoutDataUris).not.toMatch(/https?:\/\//i);
    expect(withoutDataUris).not.toMatch(/@import|url\((?!"data:")/i);
    const refs = [...START_PAGE_HTML.matchAll(/<(link|img|script|source|video|audio)\b[^>]*\s(href|src)="([^"]*)"/gi)].map((m) => m[3]);
    expect(refs.length).toBeGreaterThan(0);
    for (const r of refs) expect(r.startsWith('data:image/svg+xml,'), r).toBe(true);
    expect(START_PAGE_HTML).not.toMatch(/<(iframe|object|embed|form|base)\b/i);
  });

  it('the script parses, is closed only by its own end tag, and puts server data into the page as text only', () => {
    expect(() => new Function(START_PAGE_SCRIPT)).not.toThrow();
    expect(START_PAGE_SCRIPT.toLowerCase()).not.toContain('</script');
    expect(START_PAGE_SCRIPT).not.toContain('<!--');
    expect(START_PAGE_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
    expect(START_PAGE_SCRIPT).not.toContain('`');
  });

  it('is a complete, accessible document: language, viewport, both colour schemes, no referrer', () => {
    expect(START_PAGE_HTML.startsWith('<!doctype html>\n<html lang="en">')).toBe(true);
    expect(START_PAGE_HTML).toContain('<meta charset="utf-8">');
    expect(START_PAGE_HTML).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(START_PAGE_HTML).toContain('<meta name="color-scheme" content="dark light">');
    expect(START_PAGE_HTML).toContain('<meta name="referrer" content="no-referrer">');
    expect(START_PAGE_HTML).toContain(`<title>${START_PAGE_WORDS.title}</title>`);
    expect(START_PAGE_HTML).toMatch(/<input id="path"[^>]*aria-label="Folder"/);
    expect(START_PAGE_HTML).toMatch(/<section id="ask"[^>]*role="alertdialog"/);
    expect(START_PAGE_HTML).toMatch(/<div id="error"[^>]*role="alert"/);
  });

  it('uses the UI colours: dark by default, light by prefers-color-scheme', () => {
    // src/ui/theme.ts: editor / sidebar / border / text / accent of each mode
    const dark = ['#1f1f1f', '#181818', '#2b2b2b', '#cccccc', '#0078d4', '#313131', '#3c3c3c', '#f85149'];
    const light = ['#ffffff', '#f8f8f8', '#e5e5e5', '#3b3b3b', '#005fb8', '#cecece', '#d1242f'];
    const [before, after] = START_PAGE_STYLE.split('@media (prefers-color-scheme: light)');
    expect(after).toBeDefined();
    for (const c of dark) expect(before, c).toContain(c);
    for (const c of light) expect(after, c).toContain(c);
  });

  it('carries the UI favicon (src/ui/index.html) as its icon and mark', () => {
    const ui = fs.readFileSync(path.join(REPO, 'src', 'ui', 'index.html'), 'utf8');
    const icon = /rel="icon"\s+type="image\/svg\+xml"\s+href="([^"]+)"/.exec(ui)![1];
    expect(START_PAGE_HTML).toContain(`<link rel="icon" type="image/svg+xml" href="${icon}">`);
    expect(START_PAGE_HTML).toContain(`src="${icon}"`);
  });

  it('shows the texts of spec §14.5 and the words of §14.6 (HTML-escaped)', () => {
    expect(START_PAGE_WORDS.heading).toBe(DESKTOP_TEXT.pickerTitle);
    expect(START_PAGE_WORDS.confirmTitle).toBe(DESKTOP_TEXT.confirmTitle);
    expect(START_PAGE_WORDS.confirmYes).toBe(DESKTOP_TEXT.confirmYes);
    expect(START_PAGE_WORDS.confirmNo).toBe(DESKTOP_TEXT.confirmNo);
    expect(START_PAGE_WORDS.up).toBe('Up');
    expect(START_PAGE_WORDS.newFolder).toBe('New folder…');
    expect(START_PAGE_WORDS.open).toBe('Open');
    for (const w of [START_PAGE_WORDS.heading, START_PAGE_WORDS.up, START_PAGE_WORDS.newFolder, START_PAGE_WORDS.open, START_PAGE_WORDS.confirmTitle, START_PAGE_WORDS.confirmYes, START_PAGE_WORDS.confirmNo, START_PAGE_WORDS.recent, START_PAGE_WORDS.create, START_PAGE_WORDS.cancel]) {
      expect(START_PAGE_HTML, w).toContain(`>${w}<`);
    }
    // the words the script shows later travel inside it, < escaped
    expect(START_PAGE_SCRIPT).toContain(JSON.stringify(START_PAGE_WORDS.stopped));
    expect(START_PAGE_WORDS.opening).toContain('<url>');
    expect(START_PAGE_SCRIPT).toContain('\\u003curl>');
  });

  it('stays small (one request, no build step)', () => {
    expect(Buffer.byteLength(START_PAGE_HTML)).toBeLessThan(24 * 1024);
  });
});
