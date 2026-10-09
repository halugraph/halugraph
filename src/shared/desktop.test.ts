/**
 * Desktop packages (spec §14, installers): the shared tables, texts and rules. The §14.2 table and every
 * `| key | where | text |` table of §14 and §13.14 Downloads are parsed from docs/spec.md (§9.1).
 */
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addRecentFolder,
  cmdEchoText,
  DESKTOP_DEPENDENCIES,
  DESKTOP_TEXT,
  DOWNLOADS_BLOCK_ID,
  DOWNLOADS_TEXT,
  DOWNLOAD_ORIGIN,
  DL_PATH_RE,
  INSTALL_TIME_PLACEHOLDERS,
  IDLE_STOP_MS,
  MACOS_PREVIEW,
  MANIFEST_MAX_BYTES,
  NODE_MIN_MAJOR,
  NO_PATH_INSIDE_PROJECT,
  PACKAGE_BUDGETS,
  PACKAGE_KINDS,
  PACKAGE_MAX_BYTES,
  RECENT_MAX,
  RELEASE_NAME_RE,
  STOP_NO_PATH,
  UPDATE_INTERVAL_MS,
  dependencyLabel,
  dependencyLink,
  dependencyNote,
  dependencyRow,
  desktopEntryExec,
  desktopLogName,
  desktopEntryString,
  ed25519PublicKeyJwk,
  envFlagOn,
  fillText,
  formatMb,
  formatSignatureLine,
  formatSize,
  idleStep,
  installPaths,
  installTimeValues,
  isIgnorableEntry,
  isLoopbackHttpUrl,
  itemsText,
  keyIdOf,
  manifestFilePath,
  manifestFileUrl,
  needsSegments,
  oneLinerPieces,
  nsisString,
  osOf,
  packageFileName,
  parseDownloadsBlock,
  parseInstallJson,
  parseManifest,
  parseRecentJson,
  parseReleaseJson,
  parseSignatureLine,
  parseUpdateKeys,
  parseUpdateState,
  renderTemplate,
  reportDetail,
  reportLine,
  sha256Hex,
  shQuote,
  updateDue,
  type DesktopOs,
  type ManifestFile,
  type PackageKind,
} from './desktop';
import { RELEASE_KEYS } from './releaseKeys';
import { makeRng } from './testHelpers';

const SPEC = readFileSync(join(__dirname, '..', '..', 'docs', 'spec.md'), 'utf8');

/** The text between `from` (inclusive) and the first `to` after it. */
function between(text: string, from: string, to: string): string {
  const at = text.indexOf(from);
  expect(at, `docs/spec.md has "${from}"`).toBeGreaterThan(-1);
  const end = text.indexOf(to, at + from.length);
  expect(end, `docs/spec.md has "${to}" after "${from}"`).toBeGreaterThan(-1);
  return text.slice(at, end);
}

const S14 = between(SPEC, '\n## 14. Desktop packages', '\n## Appendix A');
const DOWNLOADS = between(SPEC, '\n#### Downloads *(installers)*', '\n#### doctor');

/** Every row of every `| key | where | text |` table in `section`, in order. */
function keyTextRows(section: string): [string, string][] {
  const rows: [string, string][] = [];
  const lines = section.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '| key | where | text |') continue;
    expect(lines[i + 1]).toBe('|---|---|---|');
    for (let j = i + 2; j < lines.length && lines[j].startsWith('|'); j++) {
      const m = /^\| `(\w+)` \| (.+?) \| `([^`]*)` \|$/.exec(lines[j]);
      expect(m, `a texts row: ${lines[j]}`).not.toBeNull();
      rows.push([m![1], m![3]]);
    }
  }
  return rows;
}

const flat = (text: string): string => text.replace(/\s+/g, ' ');
const cells = (line: string): string[] => line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const plain = (cell: string): string => cell.replace(/`/g, '');

// ---------------------------------------------------------------------------------------------------
// The spec's tables (§9.1)
// ---------------------------------------------------------------------------------------------------

describe('spec §14.2: the dependency table equals DESKTOP_DEPENDENCIES', () => {
  const header = '| id | needs | required | minimum | why | get it | Windows | macOS | Linux |';
  const table = between(S14, header, '\n\n').split('\n');

  it('row for row: ids, names, required, minimum, why, the link and the per-OS notes', () => {
    expect(table[1]).toBe('|---|---|---|---|---|---|---|---|---|');
    const rows = table.slice(2).map(cells);
    expect(rows.length).toBe(DESKTOP_DEPENDENCIES.length);
    rows.forEach((row, i) => {
      const dep = DESKTOP_DEPENDENCIES[i];
      expect(row.length).toBe(9);
      const [id, name, required, minimum, why, url, ...osCells] = row;
      expect(plain(id)).toBe(dep.id);
      expect(name).toBe(dep.name);
      expect(required).toBe(dep.required ? 'yes' : 'one agent');
      expect(minimum === '—' ? null : minimum).toBe(dep.minimum);
      expect(why).toBe(dep.why);
      expect(url).toBe(dep.url);
      (['windows', 'macos', 'linux'] as const).forEach((os, k) => {
        const cell = plain(osCells[k]);
        if (cell === '—') {
          expect(dep.os[os], `${dep.id} ${os}`).toBeUndefined();
          return;
        }
        const m = /^(https:\/\/\S+) — (.+)$/.exec(cell);
        expect(dep.os[os], `${dep.id} ${os}`).toEqual(m ? { url: m[1], note: m[2] } : { note: cell });
      });
    });
  });

  it('the ids are the three required tools and the three agents', () => {
    expect(DESKTOP_DEPENDENCIES.map((d) => d.id)).toEqual(['node', 'git', 'python', 'claude', 'codex', 'opencode']);
    expect(DESKTOP_DEPENDENCIES.filter((d) => d.required).map((d) => d.id)).toEqual(['node', 'git', 'python']);
    expect(DESKTOP_DEPENDENCIES.find((d) => d.id === 'node')!.minimum).toBe(String(NODE_MIN_MAJOR));
  });

  it('every link is an official https page', () => {
    for (const d of DESKTOP_DEPENDENCIES) {
      for (const url of [d.url, ...Object.values(d.os).flatMap((o) => (o.url ? [o.url] : []))]) {
        expect(new URL(url).protocol, url).toBe('https:');
      }
    }
  });
});

describe('spec §14 Texts tables equal DESKTOP_TEXT; §13.14 Downloads equals DOWNLOADS_TEXT', () => {
  it('DESKTOP_TEXT: the tables of §14.4, §14.5 and §14.7, key for key, word for word', () => {
    const rows = keyTextRows(S14);
    const keys = rows.map(([k]) => k);
    expect(new Set(keys).size, 'no key twice').toBe(keys.length);
    expect(Object.fromEntries(rows)).toEqual(DESKTOP_TEXT);
    expect(keys).toEqual(Object.keys(DESKTOP_TEXT)); // and in the spec's order
  });

  it('DOWNLOADS_TEXT: the Downloads table, key for key, word for word', () => {
    const rows = keyTextRows(DOWNLOADS);
    expect(Object.fromEntries(rows)).toEqual(DOWNLOADS_TEXT);
    expect(rows.map(([k]) => k)).toEqual(Object.keys(DOWNLOADS_TEXT));
  });

  it('every text is one plain line: no markup, no line break, no outer space', () => {
    for (const [key, text] of [...Object.entries(DESKTOP_TEXT), ...Object.entries(DOWNLOADS_TEXT)]) {
      expect(text.trim(), key).toBe(text);
      expect(text, key).not.toMatch(/[\n\r`|&]/);
      expect(text, key).not.toBe('');
    }
  });

  /** The placeholders each text takes (fillText fills them); `literal` ones are printed as they stand. */
  const PLACEHOLDERS: Record<string, string[]> = {
    installForeign: ['B'],
    installBaseRefused: ['B'],
    installDamaged: ['P'],
    installWindowsOs: ['P'],
    installWsl: ['P'],
    installOtherCommand: ['B'],
    installSummary: ['R', 'B'],
    installOpen: ['folder'], // literal
    uninstallConfirmPosix: ['B'],
    uninstallDetached: ['log'],
    uninstallNotInstall: ['B'],
    uninstallKeptProject: ['path'],
    uninstallInUse: ['path'],
    confirmText: ['name', 'items'],
    confirmTextRepo: ['name', 'items', 'repo'],
    refusedUserFolder: ['path'],
    refusedOther: ['path'],
    refusedNotFolder: ['path'],
    refusedUnreadable: ['path'],
    errorTitle: ['name'],
    errorDetails: ['log'],
    nodeTooOldText: ['v'],
    nodeTooOldCli: ['v'],
    noProjectHere: ['folder'], // literal
    stopNoProject: ['folder'], // literal
    stopAllLeft: ['root', 'pid', 'dir'],
    notInstalledUpdate: ['P'],
    reportInstalled: ['R', 'B'],
    reportInstalledOff: ['R', 'B'],
    reportNotInstalled: ['R', 'app'],
    getLink: ['name'],
    stopConfirm: ['project'],
    stoppedStatus: ['root'],
    updateUpToDate: ['R'],
    updateInstalled: ['R'],
    updateFailed: ['reason'],
    updateNotNewer: ['served', 'current', 'current'],
    updateNeedsNode: ['n'],
    updateUnknownKey: ['id'],
    updateTooNew: ['P'],
    updateReady: ['R'],
    footerAuto: ['R'],
    footerOff: ['R'],
    footerFailed: ['error'],
    windowsNote: ['size'],
    filesHeading: ['R'],
  };

  it('each text has exactly its placeholders', () => {
    const found = (t: string) => [...t.matchAll(/<([A-Za-z]+)>/g)].map((m) => m[1]);
    for (const [key, text] of [...Object.entries(DESKTOP_TEXT), ...Object.entries(DOWNLOADS_TEXT)]) {
      expect(found(text), key).toEqual(PLACEHOLDERS[key] ?? []);
    }
    for (const key of Object.keys(PLACEHOLDERS)) expect(key in DESKTOP_TEXT || key in DOWNLOADS_TEXT, key).toBe(true);
  });

  it('the texts the spec quotes elsewhere are the constants (the init refusal, the confirm button labels)', () => {
    expect(flat(SPEC)).toContain(`with \`refusedOther\` of §14.5 (\`${DESKTOP_TEXT.refusedOther}\`;`);
    expect(DESKTOP_TEXT.idleStop).toContain('30 minutes');
    expect(IDLE_STOP_MS).toBe(30 * 60 * 1000);
  });

  it('no downloads text says "halugraph" in a heading but the page title, and none is named "Sign in"', () => {
    expect(DOWNLOADS_TEXT.heading).not.toMatch(/halugraph/i);
    for (const t of Object.values(DOWNLOADS_TEXT)) expect(t).not.toMatch(/^sign in/i);
  });
});

describe('fillText / itemsText', () => {
  it('fills the given placeholders, every occurrence, and leaves the others', () => {
    expect(fillText(DESKTOP_TEXT.updateNotNewer, { served: 'A', current: 'B' })).toBe(
      'halugraph.com serves A, which is not newer than B; keeping B',
    );
    expect(fillText(DESKTOP_TEXT.noProjectHere, {})).toBe(DESKTOP_TEXT.noProjectHere);
    expect(fillText('<a> <b>', { a: 1 })).toBe('1 <b>');
  });

  it('takes values literally: $&, regex characters and placeholders inside values stay as they are', () => {
    expect(fillText('<path>!', { path: "C:\\$&$1 <name> (x)*" , name: 'N' })).toBe("C:\\$&$1 <name> (x)*!");
  });

  it('itemsText: 1 item, n items', () => {
    expect(itemsText(1)).toBe('1 item');
    expect(itemsText(0)).toBe('0 items');
    expect(itemsText(12)).toBe('12 items');
    expect(fillText(DESKTOP_TEXT.confirmText, { name: 'synth ✨', items: itemsText(3) })).toMatch(/^“synth ✨” is not a halugraph project and is not empty \(3 items\)\./);
  });
});

describe('dependency helpers', () => {
  const byId = (id: string) => DESKTOP_DEPENDENCIES.find((d) => d.id === id)!;

  it('labels: name plus "<minimum> or newer"', () => {
    expect(dependencyLabel(byId('node'))).toBe('Node.js 22 or newer');
    expect(dependencyLabel(byId('git'))).toBe('Git');
    expect(dependencyLabel(byId('python'))).toBe('Python 3.8 or newer');
    expect(dependencyLabel(byId('claude'))).toBe('Claude Code');
  });

  it('links: the OS link when the table names one, else "get it"', () => {
    expect(dependencyLink(byId('git'), 'windows')).toBe('https://git-scm.com/downloads/win');
    expect(dependencyLink(byId('git'), 'linux')).toBe('https://git-scm.com/downloads');
    expect(dependencyLink(byId('git'), 'macos')).toBe('https://git-scm.com/downloads');
    expect(dependencyLink(byId('python'), 'windows')).toBe('https://www.python.org/downloads/windows/');
    expect(dependencyLink(byId('node'), 'linux')).toBe('https://nodejs.org/en/download');
    expect(dependencyNote(byId('node'), 'linux')).toMatch(/older than 22/);
    expect(dependencyNote(byId('node'), 'windows')).toBeNull();
  });

  it('osOf: Node platform → package OS', () => {
    expect(osOf('win32')).toBe('windows');
    expect(osOf('darwin')).toBe('macos');
    expect(osOf('linux')).toBe('linux');
    expect(osOf('freebsd')).toBe('linux');
  });

  it('reportLine: the status padded to 9, the label to 25 (§14.2 example, byte for byte)', () => {
    const example = between(S14, '**`halugraph check [--json]`** prints the report:\n\n```\n', '\n```').split('\n').slice(3);
    expect(reportLine('ok', 'Node.js 22 or newer', '22.20.0')).toBe(example[1]);
    expect(reportLine('ok', 'Git', '2.44.0')).toBe(example[2]);
    expect(reportLine('missing', 'Python 3.8 or newer', "the agent's command-line tool for halugraph — https://www.python.org/downloads/")).toBe(example[3]);
    expect(reportLine('ok', DESKTOP_TEXT.agentRowLabel, 'Claude Code 2.1.76')).toBe(example[4]);
    expect(example[5]).toBe(DESKTOP_TEXT.reportFooter);
    expect(reportLine('old', 'Node.js 22 or newer', '20.11.1 is too old')).toBe('  TOO OLD  Node.js 22 or newer      20.11.1 is too old');
    expect(reportLine('ok', 'a label that is longer than twenty-five', 'x')).toBe('  ok       a label that is longer than twenty-five x');
  });
});

describe('dependencyRow / reportDetail: one composition of the report rows (spec §14.2 A row)', () => {
  it('the §14.2 example, byte for byte, from rows (Linux links)', () => {
    const example = between(S14, '**`halugraph check [--json]`** prints the report:\n\n```\n', '\n```').split('\n').slice(3);
    const rows = [
      dependencyRow('node', 'linux', { status: 'ok', found: '22.20.0' }),
      dependencyRow('git', 'linux', { status: 'ok', found: '2.44.0' }),
      dependencyRow('python', 'linux', { status: 'missing' }),
      dependencyRow('agent', 'linux', { status: 'ok', found: 'Claude Code 2.1.76' }),
    ];
    rows.forEach((row, i) => expect(reportLine(row.status, row.label, reportDetail(row))).toBe(example[i + 1]));
  });

  it("install.sh's example rows (§14.4) come out the same way", () => {
    const block = between(S14, '```\nhalugraph 0.1.0-1a4dd61 is installed in', '\n```').split('\n');
    const git = dependencyRow('git', 'linux', { status: 'missing' });
    expect(block).toContain(reportLine(git.status, git.label, reportDetail(git)));
  });

  it('old, missing agent, and a problem (Git Bash): the detail forms of §14.2, with this OS\'s links', () => {
    const old = dependencyRow('node', 'windows', { status: 'old', found: '20.11.1' });
    expect(reportDetail(old)).toBe('20.11.1 is too old — https://nodejs.org/en/download');
    const agent = dependencyRow('agent', 'macos', { status: 'missing' });
    expect(agent).toMatchObject({ id: 'agent', label: DESKTOP_TEXT.agentRowLabel, required: false });
    expect(reportDetail(agent)).toBe(
      'none found — Claude Code https://code.claude.com/docs/en/setup, Codex https://developers.openai.com/codex/cli or OpenCode https://opencode.ai/docs/',
    );
    const bash = dependencyRow('git', 'windows', { status: 'missing', problem: DESKTOP_TEXT.gitBashMissing, found: '2.44.0' });
    expect(reportDetail(bash)).toBe('Git Bash not found — install Git for Windows: https://git-scm.com/downloads/win');
    expect(dependencyRow('python', 'windows', { status: 'missing' })).toEqual({
      id: 'python',
      label: 'Python 3.8 or newer',
      required: true,
      status: 'missing',
      why: "the agent's command-line tool for halugraph",
      links: [{ label: 'Get Python', url: 'https://www.python.org/downloads/windows/' }],
    });
  });
});

describe('oneLinerPieces (the one-liner shown on the pages; a line breaks only between its pieces)', () => {
  it('splits after the scheme and before the script name; joined it is the command', () => {
    const url = 'https://halugraph.com/install.sh';
    expect(oneLinerPieces(url)).toEqual(['curl -fsSL https://', 'halugraph.com', '/install.sh | sh']);
    expect(oneLinerPieces(url).join('')).toBe(`curl -fsSL ${url} | sh`);
    expect(oneLinerPieces('http://hlg.localhost:33571/install.sh')).toEqual(['curl -fsSL http://', 'hlg.localhost:33571', '/install.sh | sh']);
  });

  it('a URL of another shape stays one piece (nothing is lost)', () => {
    for (const url of ['install.sh', 'https://halugraph.com', '', 'ftp://x/y']) expect(oneLinerPieces(url)).toEqual([`curl -fsSL ${url} | sh`]);
  });
});

describe('needsSegments (spec §13.14: the needs sentence, each dependency name a link)', () => {
  it('splits DOWNLOADS_TEXT.needs into text and the six names linked to their official pages', () => {
    const segs = needsSegments();
    expect(segs.map((x) => x.text).join('')).toBe(DOWNLOADS_TEXT.needs);
    expect(segs.filter((x) => x.href)).toEqual(DESKTOP_DEPENDENCIES.map((d) => ({ text: d.name, href: d.url })));
  });

  it('a sentence that lost a name is a build error, not a silently unlinked word', () => {
    expect(() => needsSegments('It needs Node.js and Git.')).toThrow(/Python/);
  });
});

describe('the minimums written into texts equal the tables (D11: generated, never retyped)', () => {
  const all = [...Object.values(DESKTOP_TEXT), ...Object.values(DOWNLOADS_TEXT), ...DESKTOP_DEPENDENCIES.flatMap((d) => Object.values(d.os).map((o) => o.note))];
  const python = DESKTOP_DEPENDENCIES.find((d) => d.id === 'python')!.minimum;

  it('every "Node.js <n>" is NODE_MIN_MAJOR, every "Python <x.y>" the python row; "older than <n>" too', () => {
    let seen = 0;
    for (const text of all) {
      for (const m of text.matchAll(/Node\.js (\d+)/g)) {
        expect(m[1], text).toBe(String(NODE_MIN_MAJOR));
        seen++;
      }
      for (const m of text.matchAll(/Python (\d+(?:\.\d+)+)/g)) {
        expect(m[1], text).toBe(python);
        seen++;
      }
      for (const m of text.matchAll(/older than (\d+)/g)) expect(m[1], text).toBe(String(NODE_MIN_MAJOR));
    }
    expect(seen).toBeGreaterThanOrEqual(6);
  });

  it('the idle stop says 30 minutes: IDLE_STOP_MS', () => {
    expect(DESKTOP_TEXT.idleStop).toContain(`${IDLE_STOP_MS / 60_000} minutes`);
  });
});

// ---------------------------------------------------------------------------------------------------
// Install paths
// ---------------------------------------------------------------------------------------------------

describe('installPaths (spec §14 notation)', () => {
  it('linux: XDG_DATA_HOME unset → ~/.local/share', () => {
    const p = installPaths('linux', { HOME: '/home/ada' })!;
    expect(p).toEqual({
      base: '/home/ada/.local/share/halugraph',
      home: '/home/ada/.halugraph',
      userHome: '/home/ada',
      desktopDir: '/home/ada/.halugraph/desktop',
      logsDir: '/home/ada/.halugraph/desktop/logs',
      recentFile: '/home/ada/.halugraph/desktop/recent.json',
      binDir: '/home/ada/.local/bin',
      command: '/home/ada/.local/bin/halugraph',
      applicationsDir: '/home/ada/.local/share/applications',
      desktopEntry: '/home/ada/.local/share/applications/halugraph.desktop',
      iconsDir: '/home/ada/.local/share/icons/hicolor',
    });
  });

  it('linux: XDG_DATA_HOME set (absolute, a trailing slash) → used; relative or empty → ignored (XDG rule)', () => {
    expect(installPaths('linux', { HOME: '/home/ada', XDG_DATA_HOME: '/data/x/' })!.base).toBe('/data/x/halugraph');
    expect(installPaths('linux', { HOME: '/home/ada', XDG_DATA_HOME: 'rel/x' })!.base).toBe('/home/ada/.local/share/halugraph');
    expect(installPaths('linux', { HOME: '/home/ada', XDG_DATA_HOME: '' })!.base).toBe('/home/ada/.local/share/halugraph');
  });

  it('HALUGRAPH_HOME set → <H>; empty → the default', () => {
    expect(installPaths('linux', { HOME: '/home/ada', HALUGRAPH_HOME: '/tmp/w orld/h' })!.logsDir).toBe('/tmp/w orld/h/desktop/logs');
    expect(installPaths('linux', { HOME: '/home/ada', HALUGRAPH_HOME: '' })!.home).toBe('/home/ada/.halugraph');
  });

  it('darwin: ~/Library/Application Support, ~/Applications/halugraph.app, no XDG paths', () => {
    const p = installPaths('darwin', { HOME: '/Users/ada', XDG_DATA_HOME: '/ignored' })!;
    expect(p.base).toBe('/Users/ada/Library/Application Support/halugraph');
    expect(p.appBundle).toBe('/Users/ada/Applications/halugraph.app');
    expect(p.command).toBe('/Users/ada/.local/bin/halugraph');
    expect(p.applicationsDir).toBeUndefined();
  });

  it('win32: %LOCALAPPDATA%\\Programs\\halugraph (spaces, unicode), USERPROFILE fallback', () => {
    const env = { USERPROFILE: 'C:\\Users\\Zoë Ada', LOCALAPPDATA: 'C:\\Users\\Zoë Ada\\AppData\\Local\\' };
    const p = installPaths('win32', env)!;
    expect(p.base).toBe('C:\\Users\\Zoë Ada\\AppData\\Local\\Programs\\halugraph');
    expect(p.home).toBe('C:\\Users\\Zoë Ada\\.halugraph');
    expect(p.recentFile).toBe('C:\\Users\\Zoë Ada\\.halugraph\\desktop\\recent.json');
    expect(p.command).toBeUndefined();
    expect(installPaths('win32', { USERPROFILE: 'D:\\u' })!.base).toBe('D:\\u\\AppData\\Local\\Programs\\halugraph');
    expect(installPaths('win32', { USERPROFILE: 'D:\\u', HALUGRAPH_HOME: 'E:\\h' })!.desktopDir).toBe('E:\\h\\desktop');
  });

  it('no home folder → null; a root home keeps one separator', () => {
    expect(installPaths('linux', {})).toBeNull();
    expect(installPaths('win32', { HOME: '/x' })).toBeNull();
    expect(installPaths('linux', { HOME: '/' })!.home).toBe('/.halugraph');
  });

  it('a relative home folder is no home folder (nothing is resolved against the working folder); a relative LOCALAPPDATA falls back', () => {
    expect(installPaths('linux', { HOME: 'home/ada' })).toBeNull();
    expect(installPaths('darwin', { HOME: '~' })).toBeNull();
    expect(installPaths('win32', { USERPROFILE: 'Users\\Ada' })).toBeNull();
    expect(installPaths('win32', { USERPROFILE: 'C:Users\\Ada' })).toBeNull();
    expect(installPaths('win32', { USERPROFILE: 'C:\\Users\\Ada', LOCALAPPDATA: 'AppData\\Local' })!.base).toBe('C:\\Users\\Ada\\AppData\\Local\\Programs\\halugraph');
    expect(installPaths('win32', { USERPROFILE: '\\\\srv\\share\\ada' })!.home).toBe('\\\\srv\\share\\ada\\.halugraph');
  });

  it('desktopLogName: desktop-<yyyymmdd>.log by the local date (as sh date and halugraph.exe write it)', () => {
    const saved = process.env.TZ;
    try {
      process.env.TZ = 'Pacific/Kiritimati'; // UTC+14: the local date is a day ahead of UTC at noon UTC
      expect(desktopLogName(new Date(Date.UTC(2026, 9, 3, 12, 0)))).toBe('desktop-20261004.log');
      process.env.TZ = 'America/Los_Angeles';
      expect(desktopLogName(new Date(Date.UTC(2026, 0, 1, 3, 0)))).toBe('desktop-20251231.log');
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });
});

// ---------------------------------------------------------------------------------------------------
// The manifest (spec §14.8)
// ---------------------------------------------------------------------------------------------------

const HEX = 'a'.repeat(64);
const R = '0.1.0-1a4dd61';
function file(kind: PackageKind, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind, name: packageFileName(R, kind), size: 1000, sha256: HEX, ...extra };
}
function manifest(extra: Record<string, unknown> = {}, files: unknown[] = PACKAGE_KINDS.map((k) => file(k))): Record<string, unknown> {
  return { schema: 1, seq: 1791012345, release: R, version: '0.1.0', commit: '1a4dd61', node: 22, files, ...extra };
}
const parse = (v: unknown, need: readonly PackageKind[] = PACKAGE_KINDS) => parseManifest(typeof v === 'string' ? v : JSON.stringify(v), { need });
const refused = (v: unknown, need?: readonly PackageKind[]) => {
  const r = parse(v, need);
  expect(r.ok, JSON.stringify(v).slice(0, 200)).toBe(false);
  return r.ok ? '' : r.error;
};

describe('parseManifest (spec §14.8)', () => {
  it('accepts the spec example, normalized, and the example names the five kinds', () => {
    const example = between(S14, '**`latest.json`** (`parseManifest`', '```\n\n').split('```json\n')[1];
    const r = parseManifest(example.replace(/<64 hex>/g, HEX), { need: PACKAGE_KINDS });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.files.map((f) => f.kind)).toEqual([...PACKAGE_KINDS]);
    expect(r.manifest).toMatchObject({ schema: 1, seq: 1791012345, release: R, node: 22 });
  });

  it('accepts bytes as well as text', () => {
    const r = parseManifest(new TextEncoder().encode(JSON.stringify(manifest())), { need: ['linux'] });
    expect(r.ok).toBe(true);
  });

  it('ignores unknown keys at every level and entries of unknown kind (D43)', () => {
    const r = parse(
      manifest({ notes: 'hi', extra: { deep: [1] } }, [...PACKAGE_KINDS.map((k) => file(k, { mirror: 'x', sig: null })), { kind: 'windows-arm64', name: 'whatever', size: 'big' }]),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.manifest).sort()).toEqual(['commit', 'files', 'node', 'release', 'schema', 'seq', 'version']);
    expect(r.manifest.files.length).toBe(5);
    expect(Object.keys(r.manifest.files[0]).sort()).toEqual(['kind', 'name', 'sha256', 'size']);
  });

  it('a duplicate known kind is refused; a duplicate unknown kind is not', () => {
    expect(refused(manifest({}, [...PACKAGE_KINDS.map((k) => file(k)), file('linux')]))).toMatch(/twice|duplicate/);
    expect(parse(manifest({}, [...PACKAGE_KINDS.map((k) => file(k)), { kind: 'x' }, { kind: 'x' }])).ok).toBe(true);
  });

  it('each reader names the kinds it needs; one missing is refused', () => {
    const files = [file('linux')];
    expect(parse(manifest({}, files), ['linux']).ok).toBe(true);
    expect(refused(manifest({}, files), ['macos'])).toMatch(/macos/);
    expect(refused(manifest({}, files))).toMatch(/windows-setup/);
  });

  it.each([
    ['0', 0],
    ['negative', -5],
    ['fractional', 1.5],
    ['2^53', 2 ** 53],
    ['a string', '17'],
    ['missing', undefined],
  ])('seq %s is refused', (_label, seq) => {
    expect(refused(manifest({ seq }))).toMatch(/seq/);
  });

  it('seq 1 and 2^53 − 1 are accepted', () => {
    expect(parse(manifest({ seq: 1 })).ok).toBe(true);
    expect(parse(manifest({ seq: Number.MAX_SAFE_INTEGER })).ok).toBe(true);
  });

  it('a larger schema is refused with updateTooNew (the origin given), a smaller or odd one as unknown', () => {
    const r = parseManifest(JSON.stringify(manifest({ schema: 2 })), { need: [], origin: 'http://hlg.localhost:5000' });
    expect(r).toEqual({ ok: false, error: 'this halugraph is too old to read the update — install it again from http://hlg.localhost:5000/_/download', tooNew: true });
    expect(refused(manifest({ schema: 2 }))).toBe(fillText(DESKTOP_TEXT.updateTooNew, { P: DOWNLOAD_ORIGIN }));
    expect(refused(manifest({ schema: 0 }))).toMatch(/schema/);
    expect(refused(manifest({ schema: '1' }))).toMatch(/schema/);
  });

  it('refuses a bad SHA-256, a size of 0 or 16 MiB + 1, a wrong name', () => {
    expect(refused(manifest({}, PACKAGE_KINDS.map((k) => file(k, { sha256: 'A'.repeat(64) }))))).toMatch(/sha256/);
    expect(refused(manifest({}, PACKAGE_KINDS.map((k) => file(k, { sha256: 'a'.repeat(63) }))))).toMatch(/sha256/);
    expect(refused(manifest({}, PACKAGE_KINDS.map((k) => file(k, { size: 0 }))))).toMatch(/size/);
    expect(refused(manifest({}, PACKAGE_KINDS.map((k) => file(k, { size: PACKAGE_MAX_BYTES + 1 }))))).toMatch(/size/);
    expect(parse(manifest({}, PACKAGE_KINDS.map((k) => file(k, { size: PACKAGE_MAX_BYTES })))).ok).toBe(true);
    expect(refused(manifest({}, PACKAGE_KINDS.map((k) => file(k, { name: '../evil.exe' }))))).toMatch(/name/);
    expect(refused(manifest({}, PACKAGE_KINDS.map((k) => file(k, { name: packageFileName('0.1.0-other', k) }))))).toMatch(/name/);
  });

  it('refuses an entry that is not an object with a string kind', () => {
    expect(refused(manifest({}, [...PACKAGE_KINDS.map((k) => file(k)), 5]))).toMatch(/files/);
    expect(refused(manifest({}, [...PACKAGE_KINDS.map((k) => file(k)), { kind: 3 }]))).toMatch(/kind/);
    expect(refused(manifest({ files: {} }))).toMatch(/files/);
  });

  it('refuses a release that does not start with "<version>-", or is not a release name', () => {
    expect(refused(manifest({ version: '0.2.0' }))).toMatch(/release/);
    expect(refused(manifest({ release: '0.1.0-a b', files: [] }), [])).toMatch(/release/);
    expect(refused(manifest({ release: `0.1.0-${'x'.repeat(64)}`, files: [] }), [])).toMatch(/release/);
    expect(refused(manifest({ version: '' }))).toMatch(/version/);
    expect(refused(manifest({ version: '.', release: '..-x', files: [] }), [])).toMatch(/release/);
    expect(refused(manifest({ version: '-', release: '--x', files: [] }), [])).toMatch(/release/);
    // the "-" after the version is required: 0.1.0x-abc does not start with "0.1.0-"
    expect(refused(manifest({ release: '0.1.0x-abc', files: [] }), [])).toMatch(/does not start with its version 0\.1\.0-/);
    expect(refused(manifest({ commit: 7 }))).toMatch(/commit/);
  });

  it('refuses a bad node major', () => {
    for (const node of [0, 22.5, '22', 1000, null]) expect(refused(manifest({ node }))).toMatch(/node/);
  });

  it('refuses more than 64 KiB (counted in UTF-8 bytes), not JSON, not an object, a byte order mark', () => {
    const base = JSON.stringify(manifest());
    const pad = (n: number) => `${base.slice(0, -1)},"pad":"${'é'.repeat(n)}"}`;
    const exact = pad(Math.floor((MANIFEST_MAX_BYTES - base.length - 9) / 2));
    expect(new TextEncoder().encode(exact).length).toBeLessThanOrEqual(MANIFEST_MAX_BYTES);
    expect(parse(exact).ok).toBe(true);
    const over = `${exact.slice(0, -2)}xx"}`;
    expect(new TextEncoder().encode(over).length).toBeGreaterThan(MANIFEST_MAX_BYTES);
    expect(refused(over)).toMatch(/64 KiB/);
    expect(refused('not json')).toMatch(/JSON/);
    expect(refused('[1]')).toMatch(/object/);
    expect(refused('null')).toMatch(/object/);
    expect(refused(`\uFEFF${base}`)).toMatch(/byte order mark/);
    expect(parseManifest(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(base)]), { need: [] }).ok).toBe(false);
    expect(parseManifest(new Uint8Array([0x7b, 0xff, 0x7d]), { need: [] })).toMatchObject({ ok: false });
  });

  it('a __proto__ key is just an unknown key', () => {
    const text = JSON.stringify(manifest()).replace('{"schema"', '{"__proto__":{"seq":1},"schema"');
    const r = parse(text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.manifest.seq).toBe(1791012345);
  });

  it('seeded fuzz: random byte flips never throw', () => {
    const rng = makeRng(20261003);
    const base = new TextEncoder().encode(JSON.stringify(manifest()));
    for (let i = 0; i < 500; i++) {
      const bytes = base.slice();
      for (let k = 0; k <= rng.int(4); k++) bytes[rng.int(bytes.length)] = rng.int(256);
      expect(() => parseManifest(bytes, { need: PACKAGE_KINDS }), `seed 20261003 round ${i}`).not.toThrow();
    }
  });
});

describe('package names and download paths', () => {
  it('packageFileName per kind (§14.1)', () => {
    expect(PACKAGE_KINDS.map((k) => packageFileName(R, k))).toEqual([
      'halugraph-0.1.0-1a4dd61-windows-setup.exe',
      'halugraph-0.1.0-1a4dd61-windows.tar.gz',
      'halugraph-0.1.0-1a4dd61-macos.tar.gz',
      'halugraph-0.1.0-1a4dd61-linux.tar.gz',
      'install.sh',
    ]);
  });

  it('manifestFilePath / manifestFileUrl: /_/dl/<sha256[0:16]>/<name>, the origin without a trailing slash', () => {
    const f: ManifestFile = { kind: 'linux', name: packageFileName(R, 'linux'), size: 1, sha256: '0123456789abcdef'.repeat(4) };
    expect(manifestFilePath(f)).toBe('/_/dl/0123456789abcdef/halugraph-0.1.0-1a4dd61-linux.tar.gz');
    expect(manifestFileUrl('https://halugraph.com/', f)).toBe('https://halugraph.com/_/dl/0123456789abcdef/halugraph-0.1.0-1a4dd61-linux.tar.gz');
    expect(manifestFileUrl('http://hlg.localhost:4000', f)).toBe('http://hlg.localhost:4000/_/dl/0123456789abcdef/halugraph-0.1.0-1a4dd61-linux.tar.gz');
    expect(DL_PATH_RE.exec(manifestFilePath(f))?.slice(1)).toEqual(['0123456789abcdef', 'halugraph-0.1.0-1a4dd61-linux.tar.gz']);
    expect(DL_PATH_RE.test('/_/dl/0123456789ABCDEF/x')).toBe(false);
    expect(DL_PATH_RE.test('/_/dl/0123456789abcdef/a/b')).toBe(false);
    expect(DL_PATH_RE.test('/_/dl/latest.json')).toBe(false);
  });

  it('RELEASE_NAME_RE (§14.8)', () => {
    for (const ok of ['0.1.0-1a4dd61', '0.1.0-nogit', '0.1.0-dev', '1.2.3+meta-x']) expect(RELEASE_NAME_RE.test(ok), ok).toBe(true);
    for (const bad of ['', 'a b', 'x/y', '../x', 'é', 'x'.repeat(65)]) expect(RELEASE_NAME_RE.test(bad), bad).toBe(false);
    // starts with a letter or digit: never `.` / `..` (a path step), never an option, never `.<R>.partial`
    for (const bad of ['.', '..', '.-x', '-x', '--x', '+x', '.0.1.0-a']) expect(RELEASE_NAME_RE.test(bad), bad).toBe(false);
    expect(RELEASE_NAME_RE.test(`a${'x'.repeat(63)}`)).toBe(true);
  });

  it('budgets (§14.1, the bundled ConPTY kept): Windows 3.9 MB, macOS / Linux 2.6 MB, install.sh 32 KiB, launcher 128 KiB', () => {
    expect(PACKAGE_BUDGETS).toEqual({
      'windows-setup': 3_900_000,
      windows: 3_900_000,
      macos: 2_600_000,
      linux: 2_600_000,
      'install-sh': 32 * 1024,
      launcher: 128 * 1024,
    });
    const table = between(S14, '| file | for | holds | budget |', '\n\n');
    expect(table).toContain('| ≤ 3.9 MB |\n| `halugraph-<R>-windows.tar.gz` |');
    expect(table).toMatch(/windows\.tar\.gz` \| the Windows updater \(§14\.7\) \| the Windows payload \| ≤ 3\.9 MB \|/);
    expect(table).toMatch(/macos\.tar\.gz` .* \| ≤ 2\.6 MB \|/);
    expect(table).toMatch(/`install\.sh` .* \| ≤ 32 KiB \|/);
  });

  it('formatMb: one decimal, MB = 10^6 bytes; formatSize picks MB, KB or B', () => {
    expect(formatMb(1_912_345)).toBe('1.9 MB');
    expect(formatMb(3_450_000)).toBe('3.5 MB');
    expect(formatMb(0)).toBe('0.0 MB');
    expect(formatSize(2_098_765)).toBe('2.1 MB');
    expect(formatSize(14_321)).toBe('14 KB');
    expect(formatSize(999)).toBe('999 B');
    expect(fillText(DOWNLOADS_TEXT.windowsNote, { size: formatMb(3_412_345) })).toBe('Windows 10 / 11 · 3.4 MB · installs for your user, no admin rights');
  });
});

// ---------------------------------------------------------------------------------------------------
// Keys and signatures
// ---------------------------------------------------------------------------------------------------

function testKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x!;
  const raw = Buffer.from(x, 'base64url');
  return { privateKey, publicKey, raw, b64: raw.toString('base64') };
}

describe('sha256Hex / keyIdOf / ed25519PublicKeyJwk', () => {
  it('sha256Hex equals node:crypto for seeded random inputs of every length up to 300 bytes', () => {
    const rng = makeRng(14);
    for (let n = 0; n <= 300; n++) {
      const bytes = new Uint8Array(n).map(() => rng.int(256));
      expect(sha256Hex(bytes), `seed 14 length ${n}`).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('keyIdOf: the first 16 hex digits of SHA-256 of the 32 raw bytes, from bytes or base64', () => {
    const k = testKey();
    const id = createHash('sha256').update(k.raw).digest('hex').slice(0, 16);
    expect(keyIdOf(k.raw)).toBe(id);
    expect(keyIdOf(k.b64)).toBe(id);
    expect(() => keyIdOf(new Uint8Array(31))).toThrow();
    expect(() => keyIdOf('not base64!')).toThrow();
  });

  it('ed25519PublicKeyJwk gives node:crypto a key that verifies what the private key signed', () => {
    const k = testKey();
    const data = new TextEncoder().encode('{"schema":1}');
    const sig = sign(null, data, k.privateKey);
    const pub = createPublicKey({ key: ed25519PublicKeyJwk(k.b64), format: 'jwk' });
    expect(verify(null, data, pub, sig)).toBe(true);
    expect(verify(null, new TextEncoder().encode('{"schema":2}'), pub, sig)).toBe(false);
  });

  it('parseUpdateKeys: comma-separated base64 raw keys, ids computed; anything malformed → null', () => {
    const [a, b] = [testKey(), testKey()];
    expect(parseUpdateKeys(`${a.b64}, ${b.b64}`)).toEqual([
      { id: keyIdOf(a.raw), publicKey: a.b64 },
      { id: keyIdOf(b.raw), publicKey: b.b64 },
    ]);
    expect(parseUpdateKeys(undefined)).toEqual([]);
    expect(parseUpdateKeys('')).toEqual([]);
    expect(parseUpdateKeys(`${a.b64},nope`)).toBeNull();
    expect(parseUpdateKeys(Buffer.alloc(33).toString('base64'))).toBeNull();
  });

  it('base64 must be canonical: unused low bits set (which Buffer would accept) → refused', () => {
    const k = testKey();
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const last = k.b64[42];
    const odd = `${k.b64.slice(0, 42)}${B64[B64.indexOf(last) | 1]}=`;
    expect(odd).not.toBe(k.b64);
    expect(Buffer.from(odd, 'base64').equals(Buffer.from(k.raw)), 'Node decodes it to the same key').toBe(true);
    expect(parseUpdateKeys(odd)).toBeNull();
    expect(() => keyIdOf(odd)).toThrow();
  });

  it('RELEASE_KEYS: each id is keyIdOf its key, ids unique (empty until the owner makes the key)', () => {
    const ids = RELEASE_KEYS.map((k) => k.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const k of RELEASE_KEYS) expect(keyIdOf(k.publicKey)).toBe(k.id);
  });
});

describe('parseSignatureLine / formatSignatureLine (spec §14.8)', () => {
  const k = testKey();
  const id = keyIdOf(k.raw);
  const sig = new Uint8Array(sign(null, Buffer.from('x'), k.privateKey));

  it('round trip: one line with LF', () => {
    const line = formatSignatureLine(id, sig);
    expect(line).toBe(`ed25519 ${id} ${Buffer.from(sig).toString('base64')}\n`);
    const r = parseSignatureLine(line);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.keyId).toBe(id);
      expect([...r.signature]).toEqual([...sig]);
    }
    expect(parseSignatureLine(line.trimEnd()).ok).toBe(true);
  });

  it.each([
    ['another algorithm', (l: string) => l.replace('ed25519', 'rsa')],
    ['an upper-case key id', (l: string) => l.replace(id, id.toUpperCase())],
    ['a short key id', (l: string) => l.replace(id, id.slice(1))],
    ['a 63-byte signature', () => `ed25519 ${id} ${Buffer.from(sig.slice(0, 63)).toString('base64')}\n`],
    ['base64url instead of base64', () => `ed25519 ${id} ${Buffer.from(sig).toString('base64url')}\n`],
    ['no padding', (l: string) => l.replace('==\n', '\n')],
    ['CRLF', (l: string) => l.replace('\n', '\r\n')],
    ['two lines', (l: string) => l + l],
    ['extra field', (l: string) => l.replace('\n', ' x\n')],
    ['double space', (l: string) => l.replace(' ', '  ')],
    ['over 1 KiB', (l: string) => l.trimEnd() + ' '.repeat(1100)],
    ['empty', () => ''],
  ])('refuses %s', (_label, mutate) => {
    const r = parseSignatureLine(mutate(formatSignatureLine(id, sig)));
    expect(r.ok).toBe(false);
  });

  it('a file over 1 KiB is refused as such, before it is split (bounded work)', () => {
    expect(parseSignatureLine(`${formatSignatureLine(id, sig).trimEnd()}${' '.repeat(1100)}`)).toEqual({ ok: false, error: 'the signature file is larger than 1 KiB' });
    expect(parseSignatureLine('x'.repeat(1025))).toEqual({ ok: false, error: 'the signature file is larger than 1 KiB' });
  });

  it('a signature in non-canonical base64 is refused', () => {
    const b64 = Buffer.from(sig).toString('base64');
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const odd = `${b64.slice(0, 85)}${B64[B64.indexOf(b64[85]) | 1]}==`;
    expect(odd).not.toBe(b64);
    expect(Buffer.from(odd, 'base64').equals(Buffer.from(sig))).toBe(true);
    expect(parseSignatureLine(`ed25519 ${id} ${odd}\n`).ok).toBe(false);
  });

  it('formatSignatureLine refuses a bad id or length', () => {
    expect(() => formatSignatureLine('xyz', sig)).toThrow();
    expect(() => formatSignatureLine(id, sig.slice(1))).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------
// Updates, files in <B>
// ---------------------------------------------------------------------------------------------------

describe('updateDue / envFlagOn (spec §14.7 When)', () => {
  const now = Date.parse('2026-10-03T12:00:00Z');
  const on = { autoUpdate: true };

  it('due when never checked, 24 h or more ago, or in the future', () => {
    expect(updateDue(null, now, on)).toBe(true);
    expect(updateDue({}, now, on)).toBe(true);
    expect(updateDue({ lastCheck: 'garbage' }, now, on)).toBe(true);
    expect(updateDue({ lastCheck: new Date(now - UPDATE_INTERVAL_MS).toISOString() }, now, on)).toBe(true);
    expect(updateDue({ lastCheck: new Date(now - UPDATE_INTERVAL_MS + 1000).toISOString() }, now, on)).toBe(false);
    expect(updateDue({ lastCheck: new Date(now + 60_000).toISOString() }, now, on)).toBe(true);
    expect(updateDue({ lastCheck: new Date(now).toISOString() }, now, on)).toBe(false);
  });

  it('never with autoUpdate off or HALUGRAPH_NO_UPDATE on', () => {
    expect(updateDue(null, now, { autoUpdate: false })).toBe(false);
    for (const v of ['1', 'true', 'YES', 'On', ' on ']) expect(updateDue(null, now, { autoUpdate: true, noUpdate: v }), v).toBe(false);
    for (const v of ['', '0', 'no', 'off', 'nope', undefined]) expect(updateDue(null, now, { autoUpdate: true, noUpdate: v }), String(v)).toBe(true);
  });

  it('envFlagOn: 1/true/yes/on in any case', () => {
    expect(['1', 'TRUE', 'yes', 'on'].map(envFlagOn)).toEqual([true, true, true, true]);
    expect(['0', 'false', '', '2', 'y'].map(envFlagOn)).toEqual([false, false, false, false, false]);
    expect(envFlagOn(undefined)).toBe(false);
  });
});

describe('idleStep (spec §14.5 the idle stop)', () => {
  const start = Date.parse('2026-10-03T08:00:00Z');
  const MIN = 60_000;
  const quiet = { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 };
  /** Run readings every minute from `from` (exclusive) to `to` (inclusive); the minute at which it stopped, or null. */
  function run(lastUseAt: number, from: number, to: number, reading: (t: number) => typeof quiet): { lastUseAt: number; stoppedAt: number | null } {
    let use = lastUseAt;
    for (let t = from + MIN; t <= to; t += MIN) {
      const r = idleStep(use, reading(t), t);
      use = r.lastUseAt;
      if (r.stop) return { lastUseAt: use, stoppedAt: t };
    }
    return { lastUseAt: use, stoppedAt: null };
  }

  it('a server nobody uses stops 30 minutes after its start, not before', () => {
    expect(IDLE_STOP_MS).toBe(30 * MIN);
    expect(idleStep(start, quiet, start + 30 * MIN - 1)).toEqual({ lastUseAt: start, stop: false });
    expect(run(start, start, start + 2 * 60 * MIN, () => quiet).stoppedAt).toBe(start + 30 * MIN);
  });

  it('a tab closed after two hours of editing (no terminal, no agent): 30 minutes after the tab was last seen', () => {
    const closed = start + 120 * MIN;
    const editing = run(start, start, closed, () => ({ ...quiet, uiClients: 1 }));
    expect(editing).toEqual({ lastUseAt: closed, stoppedAt: null });
    expect(run(editing.lastUseAt, closed, closed + 3 * 60 * MIN, () => quiet).stoppedAt).toBe(closed + 30 * MIN);
  });

  it('a reload that falls on a reading (no tab for that one reading) never stops a server in use', () => {
    const rng = makeRng(20261003);
    const reloads = new Set<number>();
    for (let i = 0; i < 40; i++) reloads.add(rng.int(300));
    const end = start + 300 * MIN;
    const r = run(start, start, end, (t) => ({ ...quiet, uiClients: reloads.has((t - start) / MIN) ? 0 : 1 }));
    expect(r.stoppedAt, 'seed 20261003').toBeNull();
  });

  it('a terminal that still runs keeps it running, silent or not, tab closed or not (C-F12: a dev server, a build, an agent waiting for input); the stop comes 30 minutes after the last one ended', () => {
    const ends = start + 240 * MIN;
    const r = run(start, start, ends + 60 * MIN, (t) => ({ ...quiet, terminalsRunning: t <= ends ? 1 : 0 }));
    expect(r.stoppedAt).toBe(ends + 30 * MIN);
    // an older reading without the field (a server of before) reads as none
    expect(idleStep(start, quiet, start + 30 * MIN).stop).toBe(true);
  });

  it('a compile keeps it running; the stop comes 30 minutes after the compile was last seen', () => {
    const ends = start + 90 * MIN;
    const r = run(start, start, ends + 60 * MIN, (t) => ({ ...quiet, compileActive: t <= ends }));
    expect(r.stoppedAt).toBe(ends + 30 * MIN);
  });

  it('the last terminal I/O and the last agent request count by their own time', () => {
    const io = new Date(start + 50 * MIN).toISOString();
    expect(idleStep(start, { ...quiet, lastIoAt: io }, start + 79 * MIN)).toEqual({ lastUseAt: start + 50 * MIN, stop: false });
    expect(idleStep(start, { ...quiet, lastIoAt: io }, start + 80 * MIN).stop).toBe(true);
    const agent = new Date(start + 70 * MIN).toISOString();
    expect(idleStep(start, { ...quiet, lastIoAt: io, lastAgentActivityAt: agent }, start + 80 * MIN)).toEqual({ lastUseAt: start + 70 * MIN, stop: false });
  });

  it('an older or unreadable time never moves the last use back; a time ahead of the clock keeps it running', () => {
    const later = start + 40 * MIN;
    expect(idleStep(later, { ...quiet, lastIoAt: new Date(start).toISOString(), lastAgentActivityAt: 'garbage' }, later + MIN)).toEqual({ lastUseAt: later, stop: false });
    const ahead = new Date(start + 600 * MIN).toISOString();
    expect(idleStep(start, { ...quiet, lastAgentActivityAt: ahead }, start + 60 * MIN).stop).toBe(false);
  });
});

describe('parseInstallJson / parseReleaseJson / parseUpdateState (spec §14.7 Files in <B>)', () => {
  const install = { schema: 1, source: 'https://halugraph.com', autoUpdate: true, installer: 'install.sh', home: '/home/ada/.halugraph', desktopIcon: true };

  it('install.json: the known keys; unknown ones ignored; optional ones kept when well-formed', () => {
    expect(parseInstallJson({ ...install, future: { x: 1 } })).toEqual(install);
    const win = { ...install, installer: 'setup.exe', created: ['C:\\a'], uninstallKey: 'HKCU\\x', pathKey: 'HKCU\\y', runOnceKey: 'HKCU\\z' };
    expect(parseInstallJson(win)).toEqual(win);
  });

  it.each([
    ['schema 2', { schema: 2 }],
    ['an unknown installer', { installer: 'brew' }],
    ['autoUpdate not boolean', { autoUpdate: 'yes' }],
    ['no home', { home: '' }],
    ['source not http(s)', { source: 'file:///x' }],
    ['created not strings', { created: [1] }],
    ['desktopIcon missing', { desktopIcon: undefined }],
  ])('install.json with %s → null', (_l, patch) => {
    expect(parseInstallJson({ ...install, ...patch })).toBeNull();
  });

  it('install.json: base (S-SEC-4: <B> as install.sh named it, symbolic links and all) is kept when absolute; a relative one → null', () => {
    expect(parseInstallJson({ ...install, base: '/home/ada/.local/share/halugraph' })).toEqual({ ...install, base: '/home/ada/.local/share/halugraph' });
    for (const base of ['rel/halugraph', '', 7]) expect(parseInstallJson({ ...install, base }), String(base)).toBeNull();
  });

  it('install.json: home and created are absolute paths (POSIX, or Windows drive or UNC); a relative one → null', () => {
    expect(parseInstallJson({ ...install, home: 'C:\\Users\\Zoë\\.halugraph' })).not.toBeNull();
    expect(parseInstallJson({ ...install, home: '\\\\srv\\share\\h' })).not.toBeNull();
    expect(parseInstallJson({ ...install, created: ['/home/ada/.local/bin', 'C:\\x'] })).not.toBeNull();
    for (const home of ['.halugraph', '~/.halugraph', 'C:rel', 'h']) expect(parseInstallJson({ ...install, home }), home).toBeNull();
    expect(parseInstallJson({ ...install, created: ['/ok', 'relative/bin'] })).toBeNull();
  });

  it('install.json that is not an object → null', () => {
    for (const v of [null, [], 'x', 1]) expect(parseInstallJson(v)).toBeNull();
  });

  it('release.json: the channel is "test" only when it says so', () => {
    expect(parseReleaseJson({ release: R, seq: 5, channel: 'test', x: 1 })).toEqual({ release: R, seq: 5, channel: 'test' });
    expect(parseReleaseJson({ release: R, seq: 5, channel: 'release' })).toEqual({ release: R, seq: 5, channel: 'release' });
    expect(parseReleaseJson({ release: R, seq: 5, channel: 'TEST' })).toEqual({ release: R, seq: 5, channel: 'release' });
    expect(parseReleaseJson({ release: R, seq: 5 })).toEqual({ release: R, seq: 5, channel: 'release' });
    expect(parseReleaseJson({ release: 'a b', seq: 5 })).toBeNull();
    expect(parseReleaseJson({ release: R, seq: 0 })).toBeNull();
  });

  it('update-state.json: lenient where it can be, null when it cannot be used', () => {
    const st = { lastCheck: '2026-10-03T00:00:00.000Z', result: 'failed', seq: 9, failures: 3, release: R, error: 'x' };
    expect(parseUpdateState({ ...st, more: true })).toEqual(st);
    expect(parseUpdateState({ lastCheck: st.lastCheck, result: 'current', seq: 9 })).toEqual({ lastCheck: st.lastCheck, result: 'current', seq: 9, failures: 0 });
    expect(parseUpdateState({ ...st, result: 'weird' })).toBeNull();
    expect(parseUpdateState({ ...st, seq: -1 })).toBeNull();
    expect(parseUpdateState('x')).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------
// Small rules
// ---------------------------------------------------------------------------------------------------

describe('templates (spec §14.9 Templates): renderTemplate and the value encodings', () => {
  it('renderTemplate fills every @@NAME@@ in one pass; values are literal', () => {
    expect(renderTemplate('a=@@A@@ b=@@b_2@@ a=@@A@@', { A: '1', b_2: '$& @@A@@' })).toBe('a=1 b=$& @@A@@ a=1');
    expect(renderTemplate('no placeholders, @@ or @@@@ alone', {})).toBe('no placeholders, @@ or @@@@ alone');
  });

  it('renderTemplate refuses a placeholder without a value, naming it; `keep` leaves the install-time ones', () => {
    expect(() => renderTemplate('x @@MISSING@@ y', { OTHER: '1' })).toThrow(/@@MISSING@@/);
    expect(renderTemplate('@@TEXT_x@@ @@B@@ @@H@@ @@EXEC@@ @@TRYEXEC@@', { TEXT_x: "'t'" }, INSTALL_TIME_PLACEHOLDERS)).toBe("'t' @@B@@ @@H@@ @@EXEC@@ @@TRYEXEC@@");
    expect(INSTALL_TIME_PLACEHOLDERS).toEqual(['B', 'H', 'EXEC', 'TRYEXEC']);
  });

  it('shQuote: single quotes, a quote inside as \'\\\'\'', () => {
    expect(shQuote('/home/ada/.local/share/halugraph')).toBe("'/home/ada/.local/share/halugraph'");
    expect(shQuote("it's")).toBe("'it'\\''s'");
    expect(shQuote('')).toBe("''");
  });

  const HOSTILE = ["/home/a b/x", "/h/it's", '/h/$(rm -rf ~)/`x`/"q"', '/h/back\\slash/%f/ü 日本', "/h/'", '/h/;&|<>*?[]{}~#!'];

  // POSIX only: Windows has no sh to ask (Git Bash's is not on every test machine); the expected strings above run everywhere
  it.skipIf(process.platform === 'win32')('shQuote: sh reads every hostile value back byte for byte (POSIX: needs sh)', () => {
    for (const v of HOSTILE) expect(execFileSync('sh', ['-c', `printf %s ${shQuote(v)}`], { encoding: 'utf8' }), v).toBe(v);
  });

  it('desktopEntryExec: quoted, with the Desktop Entry escapes (quoting rule, %%, then the string rule)', () => {
    expect(desktopEntryExec('/home/ada/.local/share/halugraph/halugraph')).toBe('"/home/ada/.local/share/halugraph/halugraph"');
    expect(desktopEntryExec('/a b/c')).toBe('"/a b/c"');
    // the spec's own examples: a literal $ is \\$, a literal backslash \\\\ (four)
    expect(desktopEntryExec('/h/$x')).toBe(String.raw`"/h/\\$x"`);
    expect(desktopEntryExec('/h/"q"')).toBe(String.raw`"/h/\\"q\\""`);
    expect(desktopEntryExec('/h/`x`')).toBe('"/h/\\\\`x\\\\`"');
    expect(desktopEntryExec('/h/a\\b')).toBe(String.raw`"/h/a\\\\b"`);
    expect(desktopEntryExec('/h/ü 日本')).toBe('"/h/ü 日本"');
  });

  it('desktopEntryExec refuses a % (S-SEC-6): GLib looks for the program before it expands %%, so "/B 100%%" is never found and the entry never shows', () => {
    for (const v of ['/h/100%', '/h/C 100%f', '/h/%%']) expect(() => desktopEntryExec(v), v).toThrow(/%/);
    expect(desktopEntryString('/h/100%')).toBe('/h/100%'); // TryExec takes it as it is
    // no entry, then: installTimeValues gives no EXEC / TRYEXEC (install.sh and the updater write none)
    expect(installTimeValues('/h/100%/halugraph', '/h')).toEqual({ B: "'/h/100%/halugraph'", H: "'/h'" });
    expect(installTimeValues('/h/a\nb', '/h')).toEqual({ B: "'/h/a\nb'", H: "'/h'" });
  });

  it('desktopEntryString (TryExec): only the string rule; both refuse control characters', () => {
    expect(desktopEntryString('/a b/c')).toBe('/a b/c');
    expect(desktopEntryString('/h/a\\b$%"')).toBe(String.raw`/h/a\\b$%"`);
    for (const v of ['/h/a\nb', '/h/\t', '/h/\u007f', '/h/\r', '/h/\u0000']) {
      expect(() => desktopEntryExec(v), JSON.stringify(v)).toThrow(/control/);
      expect(() => desktopEntryString(v), JSON.stringify(v)).toThrow(/control/);
    }
  });

  it('installTimeValues: what install.sh (sh) and the updater (Node) write into desktop/ files, byte for byte', () => {
    expect(installTimeValues("/home/ada/.local/share/halu'graph", '/home/ada/.halugraph')).toEqual({
      B: "'/home/ada/.local/share/halu'\\''graph'",
      H: "'/home/ada/.halugraph'",
      EXEC: `"/home/ada/.local/share/halu'graph/halugraph"`,
      TRYEXEC: "/home/ada/.local/share/halu'graph/halugraph",
    });
  });

  it('nsisString: a double-quoted NSIS string ($$, $\\", $\\n, $\\r, $\\t); other control characters refused', () => {
    expect(nsisString('Get Node.js — https://nodejs.org/en/download')).toBe('"Get Node.js — https://nodejs.org/en/download"');
    expect(nsisString('a "b" $c \\d')).toBe(String.raw`"a $\"b$\" $$c \d"`);
    expect(nsisString('l1\nl2\r\t')).toBe(String.raw`"l1$\nl2$\r$\t"`);
    expect(() => nsisString('x\u0001')).toThrow(/control/);
  });
});

describe('cmdEchoText (spec §14.3 bin\\halugraph.cmd: ASCII, cmd-escaped)', () => {
  it('maps — to -, → to >, and escapes cmd characters with ^ (a bare > would redirect the echo into a file)', () => {
    expect(cmdEchoText(DESKTOP_TEXT.nodeNeededCli)).toBe('halugraph: Node.js 22 or newer is needed - https://nodejs.org/en/download');
    expect(cmdEchoText(DESKTOP_TEXT.uninstallInTerminal)).toBe(
      'halugraph cannot remove itself from its own terminal: stopping halugraph closes this terminal. Use Settings ^> Apps ^> Installed apps ^> halugraph ^> Uninstall, or run halugraph uninstall in a terminal outside halugraph.',
    );
    expect(cmdEchoText('a & b | c < d > e (f) ^g 100%')).toBe('a ^& b ^| c ^< d ^> e ^(f^) ^^g 100%%');
    expect(cmdEchoText('‘s’ …')).toBe("'s' ...");
  });

  it('refuses what it cannot write: other non-ASCII characters, a double quote, a control character', () => {
    for (const bad of ['ü', '日本', 'say "x"', '“x”', 'a\nb', 'a\tb']) expect(() => cmdEchoText(bad), JSON.stringify(bad)).toThrow();
  });

  it("the spec's bin\\halugraph.cmd echoes exactly the three texts in their ASCII form, and reads current with for /f", () => {
    const bat = between(S14, '```bat\n', '\n```');
    expect(bat).toContain(`(echo ${cmdEchoText(DESKTOP_TEXT.nodeNeededCli)} 1>&2& exit /b 1)`);
    expect(bat).toContain(`(echo ${cmdEchoText(DESKTOP_TEXT.uninstallInTerminal)} 1>&2& exit /b 1)`);
    expect(bat).toContain(`(echo ${cmdEchoText(DESKTOP_TEXT.uninstallBackground)}& "%HLG_B%\\uninstall.exe" /S& exit /b)`);
    // S-SEC-7: cmd.exe does not look for node / where in the current folder first
    expect(bat.split('\n').slice(1, 4)).toEqual(['@echo off', 'setlocal', 'set "NoDefaultCurrentDirectoryInExePath=1"']);
    expect(bat).toContain('for /f "usebackq delims=" %%R in ("%HLG_B%\\current") do set "HLG_R=%%R"');
    expect(bat).not.toContain('set /p');
    expect(/^[\x20-\x7e\n]*$/.test(bat.replace(/^```bat\n/, '')), 'ASCII only').toBe(true);
  });
});

describe('recent.json (spec §14.5 step 5): parseRecentJson / addRecentFolder', () => {
  it('reads {"folders": [...]}: strings only, no duplicates, at most RECENT_MAX; anything else is an empty list', () => {
    expect(RECENT_MAX).toBe(10);
    expect(parseRecentJson({ folders: ['/a', '/b ✨'], later: 1 })).toEqual(['/a', '/b ✨']);
    expect(parseRecentJson({ folders: ['/a', 3, '', null, '/a', '/c'] })).toEqual(['/a', '/c']);
    const many = Array.from({ length: 14 }, (_, i) => `/p${i}`);
    expect(parseRecentJson({ folders: many })).toEqual(many.slice(0, 10));
    for (const bad of [null, [], 'x', {}, { folders: 'x' }, { folders: {} }]) expect(parseRecentJson(bad), JSON.stringify(bad)).toEqual([]);
  });

  it('adds to the front, drops the older copy, keeps 10; Windows compares ignoring letter case (as §5.2 compares roots)', () => {
    expect(addRecentFolder(['/a', '/b', '/c'], '/b', 'linux')).toEqual(['/b', '/a', '/c']);
    expect(addRecentFolder(['/a', '/B'], '/b', 'linux')).toEqual(['/b', '/a', '/B']);
    expect(addRecentFolder(['C:\\Users\\Ada\\Synth', 'D:\\x'], 'c:\\users\\ada\\synth', 'win32')).toEqual(['c:\\users\\ada\\synth', 'D:\\x']);
    const ten = Array.from({ length: 10 }, (_, i) => `/p${i}`);
    expect(addRecentFolder(ten, '/new', 'darwin')).toEqual(['/new', ...ten.slice(0, 9)]);
    expect(addRecentFolder([], '/only', 'linux')).toEqual(['/only']);
  });
});

describe('isIgnorableEntry (spec §14.5 rule 5)', () => {
  it('the five names; Windows and macOS ignore letter case, Linux does not', () => {
    for (const n of ['.DS_Store', '.localized', 'desktop.ini', 'Thumbs.db', '.directory']) {
      for (const p of ['linux', 'win32', 'darwin'] as const) expect(isIgnorableEntry(n, p), `${n} ${p}`).toBe(true);
    }
    expect(isIgnorableEntry('THUMBS.DB', 'win32')).toBe(true);
    expect(isIgnorableEntry('Desktop.ini', 'darwin')).toBe(true);
    expect(isIgnorableEntry('THUMBS.DB', 'linux')).toBe(false);
    for (const n of ['.git', 'a.txt', '', '.DS_Store ', 'Thumbs.db.bak']) expect(isIgnorableEntry(n, 'win32'), n).toBe(false);
  });
});

describe('isLoopbackHttpUrl (spec §14.4 environment, §14.7 step 2): a strict text rule install.sh repeats', () => {
  it.each([
    'http://localhost',
    'http://localhost/',
    'http://localhost:4000/x',
    'http://hlg.localhost:5000',
    'http://a.b.localhost/',
    'http://127.0.0.1:1/',
    'http://[::1]:8080/',
    'http://hlg.localhost:4321/_/dl/',
    'http://my-box.localhost/a_b/c~d.e-f/',
  ])('%s → true', (u) => {
    expect(isLoopbackHttpUrl(u)).toBe(true);
  });
  it.each([
    'https://localhost/',
    'http://localhost.evil.com/',
    'http://127.0.0.1.nip.io/',
    'http://127.0.0.2/',
    'http://evil.com/?localhost',
    'http://user@localhost/',
    'http://localhost./',
    'http://[::2]/',
    'ftp://localhost/',
    'not a url',
    '',
    // what a URL parser normalises but a sh `case` (or curl) sees otherwise
    'http://LOCALHOST/',
    'HTTP://localhost/',
    'http://localhost\\@evil.com/',
    'http://localhost:8080@evil.com/',
    'http://127.1/',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://localhost/%2e%2e/',
    'http://localhost/#x',
    'http://localhost/?q',
    'http://localhost:123456/',
    'http://localhost /',
    'http://-x.localhost/',
    'http://.localhost/',
    ' http://localhost/',
    'http://localhost/\n',
  ])('%j → false', (u) => {
    expect(isLoopbackHttpUrl(u)).toBe(false);
  });
});

describe('parseDownloadsBlock (spec §13.14 The sign-in page: the dashboard pages\' data block)', () => {
  const block = { windows: { href: `/_/dl/0123456789abcdef/${packageFileName(R, 'windows-setup')}`, size: 3_400_000 }, installSh: 'https://halugraph.com/install.sh', all: '/_/download', macosPreview: true };

  it('accepts the spec shape, ignoring extra keys', () => {
    expect(parseDownloadsBlock({ ...block, extra: 1 })).toEqual(block);
    expect(DOWNLOADS_BLOCK_ID).toBe('hlg-downloads');
    expect(SPEC).toContain(`<script type="application/json" id="${DOWNLOADS_BLOCK_ID}">{"windows":{"href":"/_/dl/<16 hex>/<name>","size":<bytes>},"installSh":"<P>/install.sh","all":"/_/download","macosPreview":true}</script>`);
  });

  it.each([
    ['a foreign href', { windows: { href: 'https://evil.com/x.exe', size: 1 } }],
    ['a href that is not the installer', { windows: { href: '/_/dl/0123456789abcdef/x.tar.gz', size: 1 } }],
    ['a size of 0', { windows: { href: block.windows.href, size: 0 } }],
    ['a javascript: script link', { installSh: 'javascript:alert(1)//install.sh' }],
    ['another all link', { all: '/elsewhere' }],
    ['a non-boolean preview flag', { macosPreview: 'yes' }],
  ])('refuses %s', (_l, patch) => {
    expect(parseDownloadsBlock({ ...block, ...patch })).toBeNull();
  });

  it('refuses what is not an object', () => {
    for (const v of [null, 'x', [], 3]) expect(parseDownloadsBlock(v)).toBeNull();
  });
});

describe('the decided constants (spec §14 Decided on 2026-10-03)', () => {
  it('U1 / U2: start the project the folder is in; stop the project the folder is in', () => {
    expect(NO_PATH_INSIDE_PROJECT).toBe('start');
    expect(STOP_NO_PATH).toBe('project');
    expect(flat(S14)).toContain("`NO_PATH_INSIDE_PROJECT = 'start'` and `STOP_NO_PATH = 'project'`");
    expect(flat(SPEC)).toContain("`NO_PATH_INSIDE_PROJECT = 'start'` and `STOP_NO_PATH = 'project'` in `src/shared/desktop.ts`; the alternatives");
  });

  it('macOS is a preview until a Mac run passes', () => {
    expect(MACOS_PREVIEW).toBe(true);
  });

  it('the download origin', () => {
    expect(DOWNLOAD_ORIGIN).toBe('https://halugraph.com');
    expect(flat(S14)).toContain('`<P>` = the download origin, `https://halugraph.com` (`DOWNLOAD_ORIGIN`');
  });

  it('osOf covers every DesktopOs', () => {
    const all: DesktopOs[] = ['windows', 'macos', 'linux'];
    expect(['win32', 'darwin', 'linux'].map(osOf)).toEqual(all);
  });
});
