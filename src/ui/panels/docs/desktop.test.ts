/**
 * *(installers)* The desktop packages in the user documentation (spec §14) are written from the code, and stay so: the
 * words the installers, the launchers, the CLI and the editor show (`DESKTOP_TEXT`), the words of the downloads on
 * halugraph.com (`DOWNLOADS_TEXT`, the dashboard's `DOWNLOAD_LINK_TEXT`, the sign-in page's `SIGN_IN_TEXT`), the
 * official links of what halugraph needs (`DESKTOP_DEPENDENCIES`, spec §14.2: every OS's link) and the update and
 * uninstall sentences appear in docs/user word for word. A change to one of them fails here until the docs follow.
 *
 * The repository is private (spec §14.11): the docs say that no check of a download outside halugraph.com exists yet,
 * and carry no key fingerprint or verification recipe that could not be followed.
 *
 * This file is a test only (it reads the repository with node:fs); UI code never imports `node:*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_DEPENDENCIES,
  DESKTOP_TEXT,
  DOWNLOAD_ORIGIN,
  DOWNLOADS_TEXT,
  dependencyLink,
  fillText,
  MACOS_PREVIEW,
  type DesktopOs,
  type DesktopTextKey,
} from '../../../shared/desktop';
import { DOWNLOAD_LINK_TEXT } from '../../../dashboard/Downloads';
import { SIGN_IN_TEXT } from '../../../dashboard/SignInPage';
import { DOC_PAGES } from './content';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const md = (id: string) => {
  const p = DOC_PAGES.find((x) => x.id === id);
  if (!p) throw new Error(`missing page ${id}`);
  return p;
};

/** Markdown as a reader sees the words: no code ticks or emphasis marks, every run of white space one space. */
const plain = (text: string) => text.replace(/`/g, '').replace(/\*\*?/g, '').replace(/\s+/g, ' ');
/** A product text as `plain` leaves it in the docs: every run of white space one space. */
const words = (text: string) => text.replace(/\s+/g, ' ');

/** The markdown under a heading (up to the next heading of the same or a higher level). */
function section(text: string, heading: RegExp): string {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^#{1,6} /.test(l) && heading.test(l.replace(/^#+ /, '')));
  if (start === -1) return '';
  const depth = /^#+/.exec(lines[start])![0].length;
  const end = lines.findIndex((l, i) => i > start && /^#{1,6} /.test(l) && /^#+/.exec(l)![0].length <= depth);
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

/** The targets of the markdown links of `text`. */
const linkTargets = (text: string) => [...text.matchAll(/\]\((https?:[^)\s]+)\)/g)].map((m) => m[1]);

/** The example values the docs fill in (the Linux install of a user "you", the project of getting-started). */
const EXAMPLE = {
  B: '/home/you/.local/share/halugraph',
  P: DOWNLOAD_ORIGIN,
  R: '0.2.0-1a4dd61',
  root: '/home/you/art/my-first-app',
  project: 'my-first-app',
};

/** `DESKTOP_TEXT[key]` with the docs' example values, white space as `plain` leaves it. */
const text = (key: DesktopTextKey, values: Record<string, string> = {}) => words(fillText(DESKTOP_TEXT[key], { ...EXAMPLE, ...values }));

const PAGES = ['getting-started', 'troubleshooting', 'cloud'] as const;
const OSES: DesktopOs[] = ['windows', 'macos', 'linux'];

describe('docs/user on the desktop packages (spec §14)', () => {
  it('getting-started: Install halugraph starts with Download (the Windows installer, the one-liner, macOS as a preview), then From a checkout', () => {
    const install = section(md('getting-started').markdown, /^Install halugraph$/);
    expect(install).not.toBe('');
    const sub = [...install.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
    expect(sub[0]).toBe('Download');
    expect(sub).toContain('From a checkout');
    const download = plain(section(install, /^Download$/));
    expect(download).toContain(`${DOWNLOAD_ORIGIN}/_/download`);
    expect(download).toContain(DOWNLOADS_TEXT.windowsButton);
    expect(download).toContain('curl -fsSL https://halugraph.com/install.sh | sh');
    expect(download).toContain(DESKTOP_TEXT.installDesktopIcon);
    expect(download).toContain(DESKTOP_TEXT.installOpenNow);
    // macOS is offered as a preview while the constant says so (spec §14.10)
    if (MACOS_PREVIEW) expect(download).toContain(DESKTOP_TEXT.installMacosPreview);
    // halugraph installs nothing else: the needs line of the downloads, word for word
    expect(download).toContain(DOWNLOADS_TEXT.needs);
  });

  it('getting-started: What you need links every official page of spec §14.2, for every OS', () => {
    const need = section(md('getting-started').markdown, /^What you need$/);
    const links = linkTargets(need);
    for (const dep of DESKTOP_DEPENDENCIES) for (const os of OSES) expect(links, `${dep.id} on ${os}`).toContain(dependencyLink(dep, os));
  });

  it('getting-started: Start a project opens the folder picker from the icon, with its question and refusals as the app shows them', () => {
    const start = plain(section(md('getting-started').markdown, /^Start a project$/));
    for (const key of ['pickerTitle', 'confirmTitle', 'confirmYes', 'confirmNo', 'refusedHome'] as const) expect(start, key).toContain(DESKTOP_TEXT[key]);
    // the no-path rule (spec §5.1): inside a project it starts that project, elsewhere it asks for a folder
    expect(start).toContain(text('noProjectHere'));
  });

  it('getting-started: the Windows section covers the installer and the icon', () => {
    const win = plain(section(md('getting-started').markdown, /^Windows$/));
    expect(win).toContain(DOWNLOADS_TEXT.windowsButton);
    expect(win).toContain(DESKTOP_TEXT.installPathNote);
    expect(win).toContain('%LOCALAPPDATA%\\Programs\\halugraph');
  });

  it('troubleshooting: the browser warning, SmartScreen and Smart App Control', () => {
    const t = md('troubleshooting');
    const headings = t.headings.map((h) => h.text);
    for (const h of ["The browser says the file isn't commonly downloaded", 'Windows protected your PC', 'Smart App Control blocked halugraph']) expect(headings, h).toContain(h);
    const smart = plain(section(t.markdown, /^Smart App Control blocked halugraph$/));
    expect(smart).toMatch(/From a checkout|from a checkout/);
    const browser = plain(section(t.markdown, /^The browser says the file isn't commonly downloaded$/));
    for (const b of ['Edge', 'Chrome', 'Firefox', 'Keep anyway']) expect(browser, b).toContain(b);
    expect(plain(section(t.markdown, /^Windows protected your PC$/))).toMatch(/More info.*Run anyway/);
  });

  it('troubleshooting: the folder window, a start from the icon, Python, the no-path rule and the idle stop', () => {
    const t = md('troubleshooting');
    const window = plain(section(t.markdown, /^The folder window does not appear$/));
    for (const s of ['zenity', 'kdialog', 'start page', 'Wayland']) expect(window, s).toContain(s);
    const icon = plain(section(t.markdown, /^halugraph does not start from the icon$/));
    expect(icon).toContain(DESKTOP_TEXT.nodeMissingText);
    expect(icon).toContain('~/.halugraph/desktop/logs');
    expect(icon).toContain('%USERPROFILE%\\.halugraph\\desktop\\logs');
    expect(icon).toContain('halugraph check');
    expect(plain(section(t.markdown, /^The agent says Python is missing$/))).toMatch(/Python install manager/);
    const folder = plain(section(t.markdown, /^halugraph asks for a folder$/));
    expect(folder).toContain(text('noProjectHere'));
    expect(folder).toContain(text('stopNoProject'));
    const idle = plain(section(t.markdown, /^halugraph stopped by itself$/));
    expect(idle).toContain(DESKTOP_TEXT.idleStop);
    expect(idle).toContain(text('stoppedStatus'));
  });

  it('troubleshooting: Updates — the downloads page\'s sentence word for word, the commands and what they print', () => {
    const updates = plain(section(md('troubleshooting').markdown, /^Updates$/));
    expect(updates).toContain(DOWNLOADS_TEXT.updatesText);
    for (const key of ['updateOff', 'updateOn', 'updateRunning', 'notInstalledUpdate'] as const) expect(updates, key).toContain(text(key));
    expect(updates).toContain(text('updateUpToDate'));
    expect(updates).toContain(text('updateInstalled', { R: '0.2.1-9c0ffee' }));
    expect(updates).toContain(text('updateReady', { R: '0.2.1-9c0ffee' }));
    for (const c of ['halugraph update', 'halugraph update --off', 'halugraph update --on', 'HALUGRAPH_NO_UPDATE']) expect(updates, c).toContain(c);
    // a server rollback does not move an installed copy back (spec §14.7 seq)
    expect(updates).toMatch(/does not move (you|your copy|it) back/);
  });

  it('troubleshooting: Uninstall — the downloads page\'s sentences word for word, what each uninstaller asks and says', () => {
    const un = plain(section(md('troubleshooting').markdown, /^Uninstall$/));
    for (const key of ['uninstallWindows', 'uninstallPosix', 'uninstallKeep'] as const) expect(un, key).toContain(DOWNLOADS_TEXT[key]);
    for (const key of ['uninstallConfirmWindows', 'uninstallInTerminal', 'uninstallLeftovers', 'uninstallDone', 'notInstalledUninstall'] as const) expect(un, key).toContain(text(key));
    expect(un).toContain(text('uninstallConfirmPosix'));
    expect(un).toContain(text('uninstallKeptProject'));
    expect(un).toContain('halugraph uninstall --yes');
  });

  it('troubleshooting: What the checks protect and Check a download yourself — no check outside halugraph.com yet, and no recipe that cannot be followed', () => {
    const t = md('troubleshooting');
    const checks = plain(section(t.markdown, /^What the checks protect$/));
    expect(checks).toContain(DOWNLOADS_TEXT.checksText);
    expect(checks).toMatch(/signed/);
    expect(checks).toMatch(/first install/i);
    const yourself = plain(section(t.markdown, /^Check a download yourself$/));
    expect(yourself).not.toBe('');
    expect(yourself).toMatch(/no (such )?check .*outside halugraph\.com|outside halugraph\.com .*not (yet )?exist/i);
    for (const p of PAGES) {
      expect(md(p).markdown, p).not.toMatch(/openssl pkeyutl|fingerprint/i);
    }
    expect(fs.readFileSync(path.join(REPO, 'README.md'), 'utf8')).not.toMatch(/openssl pkeyutl|fingerprint/i);
  });

  it('cloud: the landing page\'s downloads and the dashboard\'s link, in their own words; the sign-in page shows only the sign-in', () => {
    const cloud = plain(md('cloud').markdown);
    expect(plain(section(md('cloud').markdown, /^Password sign-in \(demos\)$/))).not.toContain(DOWNLOADS_TEXT.heading);
    expect(cloud).toContain(DOWNLOADS_TEXT.heading);
    expect(cloud).toContain(DOWNLOAD_LINK_TEXT);
    expect(cloud).toContain(SIGN_IN_TEXT.title);
    expect(cloud).toContain('/_/download');
    expect(cloud).toContain(DOWNLOADS_TEXT.or);
  });

  it('README: Download is the first way in, before a checkout; no key fingerprint while the repository is private', () => {
    const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
    const quick = readme.indexOf('\n## Quick start');
    expect(quick).toBeGreaterThan(0);
    const dl = readme.indexOf(`${DOWNLOAD_ORIGIN}/_/download`);
    expect(dl, 'the download page').toBeGreaterThan(0);
    expect(dl).toBeLessThan(readme.indexOf('npm install && npm run build', quick));
    expect(readme).toContain('curl -fsSL https://halugraph.com/install.sh | sh');
    expect(plain(readme)).toMatch(/no check of a download outside halugraph\.com/i);
  });

  it('every page that names the packages links to the others it relies on (the anchors exist: content.test.ts)', () => {
    const gs = md('getting-started').markdown;
    expect(gs).toMatch(/\(troubleshooting\.md#updates\)/);
    expect(gs).toMatch(/\(troubleshooting\.md#uninstall\)/);
    expect(md('troubleshooting').markdown).toMatch(/\(getting-started\.md#download\)/);
  });
});
