/**
 * A new project's built app is installable on phones and desktops, and its page does not zoom on phones (spec §3.4, §8):
 * the vite-app starter's manifest, icon, iOS tags and viewport; what `nodes/output.yaml`, `process/compile.md` and the
 * starter's README tell the agent; the style's safe areas and 16 px text fields; and the documentation for users.
 * The browser's own verdict (`Page.getAppManifest`, `Page.getInstallabilityErrors`, a real pinch) is checked by
 * `e2e/installable-app.spec.ts` (preview) and `e2e/cloud/cloud-installable.spec.ts` (halugraph.com's hosts); the PNG
 * icons by `halugraph-picture.test.ts`; the runtime's part of the zoom by `runtime-dom.test.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNodeTypeYaml } from '../src/shared/yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (...p: string[]) => fs.readFileSync(path.join(HERE, ...p), 'utf8');
const APP = ['project', 'process', 'templates', 'vite-app'];
const INDEX = read(...APP, 'index.html');
const MANIFEST = JSON.parse(read(...APP, 'public', 'manifest.webmanifest')) as Record<string, unknown>;
const CSS = read(...APP, 'src', 'style.css');
const README = read(...APP, 'README.md');
const flat = (s: string) => s.replace(/\s+/g, ' ');
const APP_NODE = parseNodeTypeYaml(read('project', 'nodes', 'output.yaml'), 'output').value!;
const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]*)"`).exec(INDEX)?.[1];

describe('the starter is installable', () => {
  it('the manifest works under any path: start_url and scope are relative, and there is no id', () => {
    expect(MANIFEST).toMatchObject({ start_url: './', scope: './', display: 'standalone' });
    // a relative id resolves against the ORIGIN: every project of one published host would be the same app
    expect(MANIFEST).not.toHaveProperty('id');
    expect(MANIFEST).not.toHaveProperty('orientation');
    for (const k of ['name', 'short_name', 'background_color', 'theme_color']) expect(MANIFEST[k], k).toBeTruthy();
    expect(String(MANIFEST.short_name).length).toBeLessThanOrEqual(12);
  });

  it('lists only icons that exist: icon.svg, until the picture helper adds the PNGs', () => {
    expect(MANIFEST.icons).toEqual([{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }]);
    const svg = read(...APP, 'public', 'icon.svg');
    expect(svg).toContain('viewBox=');
    expect(svg).toContain('<rect width="512" height="512"'); // its own background, to the edges
  });

  it('index.html links it with the credentials a private preview needs, and has the iOS tags', () => {
    expect(INDEX).toContain('<link rel="manifest" href="./manifest.webmanifest" crossorigin="use-credentials" />');
    expect(meta('apple-mobile-web-app-capable')).toBe('yes');
    expect(meta('mobile-web-app-capable')).toBe('yes');
    expect(meta('apple-mobile-web-app-title')).toBe(MANIFEST.name);
    expect(meta('apple-mobile-web-app-status-bar-style')).toBe('default');
    // one colour per look, the page's own background in each; the manifest can hold one
    const theme = (look: string) => new RegExp(`<meta name="theme-color" media="\\(prefers-color-scheme: ${look}\\)" content="([^"]*)"`).exec(INDEX)?.[1];
    const [dark, light] = [...CSS.matchAll(/--hlg-bg: (#\w+);/g)].map((m) => m[1]);
    expect([theme('dark'), theme('light')]).toEqual([dark, light]);
    expect(INDEX.match(/name="theme-color"/g)).toHaveLength(2);
    expect([MANIFEST.theme_color, MANIFEST.background_color]).toEqual([dark, dark]);
    expect(INDEX).not.toContain('apple-touch-icon'); // only when its file is there
  });

  it('no part of the starter registers a service worker', () => {
    for (const f of ['main.ts', 'hlg-runtime.ts']) expect(read(...APP, 'src', f)).not.toMatch(/serviceWorker/);
    expect(INDEX).not.toMatch(/serviceWorker/);
  });
});

describe('the starter does not zoom on phones, and leaves room for the notch', () => {
  it('the viewport is the one switch', () => {
    expect(meta('viewport')).toBe('width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover');
  });

  it('text fields have at least 16 px on touch screens (iOS zooms into smaller ones)', () => {
    // plain element and class selectors: a rule the app adds after them wins (e2e/installable-app.spec.ts)
    expect(flat(CSS)).toContain('@media (pointer: coarse) { input, select, textarea, .hlg-input, .hlg-select { font-size: max(16px, 1em); } }');
    expect(CSS.indexOf('@media (pointer: coarse)')).toBeGreaterThan(CSS.indexOf('.hlg-select {'));
  });

  it('safe areas: variables, used by the page, the error banner and the start overlay', () => {
    for (const side of ['top', 'right', 'bottom', 'left']) {
      expect(CSS).toContain(`--hlg-safe-${side}: env(safe-area-inset-${side}, 0px);`);
      expect(CSS.split(`var(--hlg-safe-${side})`).length, side).toBeGreaterThan(2);
    }
  });
});

describe('the App node tells the agent', () => {
  const approach = flat(APP_NODE.approach!);
  const part = approach.slice(approach.indexOf('Installable —'), approach.indexOf('Search engines —'));

  it('what to fill in, what to keep, and what a game gets', () => {
    for (const s of ['manifest.webmanifest', 'short_name', 'background_color', 'theme_color', 'apple-mobile-web-app-title', '`fullscreen`', 'black-translucent', '`orientation`', '--hlg-safe-top']) expect(part, s).toContain(s);
    expect(part).toMatch(/Keep `start_url` and `scope` as `\.\/` and add no `id`/);
    expect(part).toMatch(/no service worker/i);
  });

  it('the icons come from icon.svg through the picture helper, with a fallback', () => {
    for (const s of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) expect(part, s).toContain(s);
    // a changed icon never leaves the old one on phones: all four files go, with the touch icon's link
    expect(part).toMatch(/When icon\.svg changed and the helper cannot run: delete those three and `apple-touch-icon\.png` with its link, and list `icon\.svg` alone/);
    expect(approach).toMatch(/no new picture, a seeded `og-image\.png` stays/);
    // an app that got its manifest later has icon.svg and a touch icon, but not the manifest's icons
    expect(approach).toMatch(/or one of its files is missing \(`icon`: the touch icon and, with a manifest, the three PNGs below\)/);
    // the background may be a gradient: the maskable icon is the whole picture
    expect(part).toMatch(/background \(flat or a gradient\) to the edges/);
  });

  it('one theme colour per look, and which one the manifest gets', () => {
    expect(approach).toMatch(/two `<meta name="theme-color">`/);
    expect(part).toMatch(/one look only/);
  });

  it('the user turns it off or changes it in plain words; an older app stays as it is until asked', () => {
    expect(part).toMatch(/"not installable"/);
    expect(part).toMatch(/A seeded app without a manifest stays as it is until the user asks/);
  });

  it('zoom: off by default, on when asked and for apps mainly for reading; own gestures keep working', () => {
    expect(part).toContain('`, maximum-scale=1, user-scalable=no`');
    expect(part).toMatch(/mainly for reading/);
    expect(part).toMatch(/16 px/);
    expect(part).toMatch(/`touch-action: none`/);
    expect(part).toMatch(/desktop/);
  });

  it('the README has the parts an older app lacks', () => {
    const s = README.slice(README.indexOf('## Installable, and no page zoom on phones'), README.indexOf('## Runtime API'));
    for (const t of ['public/manifest.webmanifest', 'crossorigin="use-credentials"', 'user-scalable=no', '--hlg-safe-top', 'font-size: max(16px, 1em)', 'node tools/cmd/halugraph-picture.mjs icon <id>', 'apple-touch-icon', 'build again']) expect(s, t).toContain(t);
  });
});

describe('the documentation says what works where', () => {
  const doc = read('..', 'docs', 'user', 'compiling-and-preview.md');
  const part = flat(doc.slice(doc.indexOf('## Installing your app')));

  it('published, preview, .zip; offline; zoom; older projects; what was not checked on devices', () => {
    for (const s of ['Add to Home Screen', 'https://', '.zip', 'preview', 'offline', 'zoom', 'Firefox', 'process/templates/vite-app/']) expect(part, s).toContain(s);
    expect(part).toMatch(/not been checked on real (phones|devices)/);
  });

  it('the spec and the changelog have it', () => {
    const spec = read('..', 'docs', 'spec.md');
    const row = spec.split('\n').find((l) => l.startsWith('| `output` | The application.'))!;
    expect(row).toContain('manifest.webmanifest');
    expect(row).toContain('user-scalable=no');
    expect(read('..', 'CHANGELOG.md')).toMatch(/### Installable apps/);
  });
});
