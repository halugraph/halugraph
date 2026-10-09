/**
 * Desktop packages (spec §14, installers): the pure rules, tables and texts that the server, the editor, the gateway,
 * the dashboard and the packaging scripts share. No Node, no DOM.
 *
 * - `DESKTOP_DEPENDENCIES` is spec §14.2's table; `DESKTOP_TEXT` the `| key | where | text |` tables of §14.4, §14.5
 *   and §14.7; `DOWNLOADS_TEXT` the one of §13.14 Downloads. `desktop.test.ts` parses the spec against them (§9.1),
 *   so a changed word changes both in the same commit. Fill placeholders with `fillText`.
 * - Paths: `installPaths(platform, env)` (`<B>`, `<H>` and the rest, per platform).
 * - The update manifest and its signature line (§14.8): `parseManifest` (forward-compatible: unknown keys and kinds
 *   are ignored; `seq` is monotonic), `parseSignatureLine` / `formatSignatureLine`, `keyIdOf`,
 *   `ed25519PublicKeyJwk` (for `crypto.createPublicKey({key, format: 'jwk'})`), `parseUpdateKeys`.
 * - The files in `<B>` (§14.7): `parseInstallJson`, `parseReleaseJson`, `parseUpdateState`; `updateDue`.
 * - The report rows (§14.2): `dependencyRow`, `reportDetail`, `reportLine`; the needs sentence's links: `needsSegments`.
 * - The idle stop (§14.5): `idleStep`. `recent.json`: `parseRecentJson`, `addRecentFolder`. Logs: `desktopLogName`.
 * - Templates (§14.9): `renderTemplate`, `INSTALL_TIME_PLACEHOLDERS`, `installTimeValues`; the encodings `shQuote`,
 *   `desktopEntryExec` / `desktopEntryString`, `nsisString`, `cmdEchoText`.
 * - Small rules: `isIgnorableEntry`, `isLoopbackHttpUrl`, `packageFileName`, `manifestFilePath` / `manifestFileUrl`,
 *   `formatMb` / `formatSize`, `dependencyLabel` / `dependencyLink` / `dependencyNote`, `osOf`, `parseDownloadsBlock`.
 * - The decided no-path rules (§5.1): `NO_PATH_INSIDE_PROJECT`, `STOP_NO_PATH` — one constant each, so the
 *   alternative is a one-line change with its tests.
 *
 * Not exported from `index.ts`.
 */

import type { DependencyRow } from './api';

// ---------------------------------------------------------------------------------------------------
// Decisions and constants
// ---------------------------------------------------------------------------------------------------

/** `<P>`: where packages, the manifest and `install.sh` come from (spec §14, §13.14). */
export const DOWNLOAD_ORIGIN = 'https://halugraph.com';

/** `halugraph` without a path inside a project: start that project (decided 2026-10-03), or `'picker'`. */
export const NO_PATH_INSIDE_PROJECT: 'start' | 'picker' = 'start';
/** `halugraph stop` without a path: the project the current folder is in (decided 2026-10-03), or `'dot'` (= `.`). */
export const STOP_NO_PATH: 'project' | 'dot' = 'project';
/** macOS is labelled a preview until a Mac run of spec §14.10 passes. */
export const MACOS_PREVIEW: boolean = true;

/** The lowest Node.js major halugraph runs on. */
export const NODE_MIN_MAJOR = 22;

/** A desktop server stops after this long without use (spec §14.5, the idle stop). */
export const IDLE_STOP_MS = 30 * 60 * 1000;
/** How often the idle stop reads the activity. */
export const IDLE_CHECK_MS = 60 * 1000;
/** Automatic update checks at most this often (spec §14.7). */
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** `update --auto` ends itself after this long. */
export const UPDATE_AUTO_LIMIT_MS = 10 * 60 * 1000;
/** `update.lock` is stale after this long. */
export const UPDATE_LOCK_STALE_MS = 30 * 60 * 1000;
/** Desktop logs older than this many days are removed at a desktop start. */
export const LOG_KEEP_DAYS = 14;
/** `recent.json` keeps this many folders. */
export const RECENT_MAX = 10;
/** The start page's process exits this long after the last request when no project was opened (spec §14.6). */
export const START_PAGE_LIFETIME_MS = 15 * 60 * 1000;
/** A picker that prints nothing for this long is "unavailable" (spec §14.5 step 3). */
export const PICKER_LIMIT_MS = 10 * 60 * 1000;
/** The login-shell PATH lookup's limit (spec §14.5 step 2). */
export const SHELL_ENV_LIMIT_MS = 10 * 1000;

/** The OS a package is for. */
export type DesktopOs = 'windows' | 'macos' | 'linux';

/** The package OS of a Node platform (`process.platform`); every other POSIX counts as Linux. */
export function osOf(platform: string): DesktopOs {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';
}

// ---------------------------------------------------------------------------------------------------
// Dependencies (spec §14.2)
// ---------------------------------------------------------------------------------------------------

export type DependencyId = 'node' | 'git' | 'python' | 'claude' | 'codex' | 'opencode';

/** One row of spec §14.2's table. */
export interface DesktopDependency {
  id: DependencyId;
  /** `Node.js`, `Git`, … */
  name: string;
  /** true: needed; false: one of the agents ("one agent" — at least one is recommended). */
  required: boolean;
  /** `22`, `3.8`, or null. */
  minimum: string | null;
  why: string;
  /** "get it": the official page. */
  url: string;
  /** Per-OS notes; `url` replaces "get it" on that OS. */
  os: Partial<Record<DesktopOs, { url?: string; note: string }>>;
}

const AGENT_WHY = 'an AI agent that compiles your graphs';

export const DESKTOP_DEPENDENCIES: readonly DesktopDependency[] = [
  {
    id: 'node',
    name: 'Node.js',
    required: true,
    minimum: '22',
    why: "runs halugraph, builds your apps and runs the agent's connection to halugraph",
    url: 'https://nodejs.org/en/download',
    os: { linux: { note: "your distribution's package may be older than 22 — use nodejs.org's packages or a version manager" } },
  },
  {
    id: 'git',
    name: 'Git',
    required: true,
    minimum: null,
    why: 'every save is a git commit',
    url: 'https://git-scm.com/downloads',
    os: {
      windows: { url: 'https://git-scm.com/downloads/win', note: 'Git for Windows; it brings Git Bash, which Claude Code and OpenCode run their commands in' },
      macos: { note: "Apple's Command Line Tools (xcode-select --install) are enough" },
    },
  },
  {
    id: 'python',
    name: 'Python',
    required: true,
    minimum: '3.8',
    why: "the agent's command-line tool for halugraph",
    url: 'https://www.python.org/downloads/',
    os: {
      windows: { url: 'https://www.python.org/downloads/windows/', note: "python.org's Python install manager; afterwards py or python must answer in a new terminal" },
      macos: { note: "the Command Line Tools' python3 is enough" },
    },
  },
  { id: 'claude', name: 'Claude Code', required: false, minimum: null, why: AGENT_WHY, url: 'https://code.claude.com/docs/en/setup', os: {} },
  { id: 'codex', name: 'Codex', required: false, minimum: null, why: AGENT_WHY, url: 'https://developers.openai.com/codex/cli', os: {} },
  { id: 'opencode', name: 'OpenCode', required: false, minimum: null, why: AGENT_WHY, url: 'https://opencode.ai/docs/', os: {} },
];

/** `Node.js 22 or newer`, `Git` (spec §14.2 Labels). */
export function dependencyLabel(dep: DesktopDependency): string {
  return dep.minimum ? `${dep.name} ${dep.minimum} or newer` : dep.name;
}

/** The official page for `os`: the OS column's link when it has one, else "get it". */
export function dependencyLink(dep: DesktopDependency, os: DesktopOs): string {
  return dep.os[os]?.url ?? dep.url;
}

/** The OS column's note, or null. */
export function dependencyNote(dep: DesktopDependency, os: DesktopOs): string | null {
  return dep.os[os]?.note ?? null;
}

/** A dependency's state in a report. */
export type DependencyStatus = 'ok' | 'missing' | 'old';

const STATUS_WORD: Record<DependencyStatus, string> = { ok: 'ok', missing: 'MISSING', old: 'TOO OLD' };

/** One report row (spec §14.2): two spaces, the status padded to 9, the label padded to 25, the detail. */
export function reportLine(status: DependencyStatus, label: string, detail: string): string {
  const padded = label.length >= 25 ? `${label} ` : label.padEnd(25);
  return `  ${STATUS_WORD[status].padEnd(9)}${padded}${detail}`;
}

/** The report's rows: the three required tools and one row for the agents. */
export type ReportRowId = 'node' | 'git' | 'python' | 'agent';

const AGENT_DEPENDENCIES = (): DesktopDependency[] => DESKTOP_DEPENDENCIES.filter((d) => !d.required);

/**
 * A report row (`DependencyRow`, spec §14.2) with its fixed words: the label, why, and this OS's links (`Get <name>`
 * for a tool; the three agents by name for the agent row). `state` is what the check found.
 */
export function dependencyRow(id: ReportRowId, os: DesktopOs, state: { status: DependencyStatus; found?: string; problem?: string }): DependencyRow {
  const extra = { ...(state.found !== undefined ? { found: state.found } : {}), ...(state.problem !== undefined ? { problem: state.problem } : {}) };
  if (id === 'agent') {
    const links = AGENT_DEPENDENCIES().map((d) => ({ label: d.name, url: dependencyLink(d, os) }));
    return { id, label: DESKTOP_TEXT.agentRowLabel, required: false, status: state.status, ...extra, why: AGENT_WHY, links };
  }
  const dep = DESKTOP_DEPENDENCIES.find((d) => d.id === id)!;
  const links = [{ label: fillText(DESKTOP_TEXT.getLink, { name: dep.name }), url: dependencyLink(dep, os) }];
  return { id, label: dependencyLabel(dep), required: true, status: state.status, ...extra, why: dep.why, links };
}

/**
 * A row's detail (spec §14.2 A row): what was found; for a row with a problem `<problem>: <link>`; for an old one
 * `<found> is too old — <link>`; for a missing agent row `none found — Claude Code <link>, Codex <link> or OpenCode
 * <link>`; for another missing one `<why> — <link>`. `halugraph check`, the Welcome card and `install.sh` (rendered at
 * the build, §14.9 Templates) all use it.
 */
export function reportDetail(row: Pick<DependencyRow, 'id' | 'status' | 'found' | 'why' | 'problem' | 'links'>): string {
  const link = row.links[0]?.url ?? '';
  if (row.problem !== undefined) return `${row.problem}: ${link}`;
  if (row.status === 'ok') return row.found ?? '';
  if (row.status === 'old') return `${row.found ?? ''} is too old — ${link}`;
  if (row.id === 'agent') {
    const named = row.links.map((l) => `${l.label} ${l.url}`);
    return `none found — ${named.length > 1 ? `${named.slice(0, -1).join(', ')} or ${named[named.length - 1]}` : named.join('')}`;
  }
  return `${row.why} — ${link}`;
}

/** A piece of the needs sentence: text, or a dependency's name linked to its official page. */
export interface NeedsSegment {
  text: string;
  href?: string;
}

/**
 * The one-liner `curl -fsSL <url> | sh` (spec §13.14 Downloads) in the pieces between which a page may break the line
 * — after the scheme's `//` and before the script's name — so a narrow card never splits `install.sh` itself. Joined,
 * the pieces are the command exactly (a page puts `<wbr>` between them; what is copied stays the same). A URL of
 * another shape is one piece.
 */
export function oneLinerPieces(url: string): string[] {
  const m = /^(https?:\/\/)([^/]+)(\/[^/]+)$/.exec(url);
  return m ? [`curl -fsSL ${m[1]}`, m[2], `${m[3]} | sh`] : [`curl -fsSL ${url} | sh`];
}

/**
 * `DOWNLOADS_TEXT.needs` (spec §13.14) cut into text and links: each dependency's name, in the table's order, linked
 * to its official page ("get it"). The landing page and `/_/download` use it. Throws when a name is missing.
 */
export function needsSegments(text: string = DOWNLOADS_TEXT.needs): NeedsSegment[] {
  const out: NeedsSegment[] = [];
  let at = 0;
  for (const dep of DESKTOP_DEPENDENCIES) {
    const i = text.indexOf(dep.name, at);
    if (i < 0) throw new Error(`needsSegments: the sentence does not name ${dep.name} (after position ${at})`);
    if (i > at) out.push({ text: text.slice(at, i) });
    out.push({ text: dep.name, href: dep.url });
    at = i + dep.name.length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Texts (spec §14.4, §14.5, §14.7 and §13.14 Downloads)
// ---------------------------------------------------------------------------------------------------

/** Every word of the desktop packages, keyed as in the spec's `| key | where | text |` tables (in their order). */
export const DESKTOP_TEXT = {
  // §14.4: the installers, install.sh, the launchers and the uninstallers
  installWelcome:
    'halugraph is a node editor for apps: wire nodes, describe each in plain words, and an AI coding agent turns the graph into a working web app. This installs halugraph for your Windows user only — no administrator rights. It installs nothing else: the next page shows what halugraph needs and where to get it. Installed, halugraph checks halugraph.com for a new version once a day when it starts (turn this off with halugraph update --off).',
  installNeedsNote: 'halugraph installs either way; it runs once the required ones are there.',
  installDesktopIcon: 'Put halugraph on the desktop',
  installOpenNow: 'Open halugraph now',
  installPathNote: 'Terminals that are open now do not know the halugraph command yet; new ones do.',
  installForeign: '<B> already holds other files. Choose an empty folder — nothing was installed.',
  installBaseRefused: '<B> cannot hold halugraph: choose a folder of its own — nothing was installed.',
  installDamaged: 'halugraph is damaged — install it again from <P>/_/download',
  installRoot: 'run this as your own user — halugraph installs into your home folder',
  installWindowsOs: 'Windows: download the installer from <P>/_/download',
  installWsl: 'On Windows itself, the Windows installer is the better fit: <P>/_/download',
  installMacosPreview: 'macOS support is a preview: it has not been tested on a Mac yet',
  installChecksum: 'the download is damaged (SHA-256 differs) — nothing was installed',
  installOtherCommand: '~/.local/bin/halugraph is another halugraph — leaving it; this one is <B>/halugraph',
  installSummary: 'halugraph <R> is installed in <B>',
  installCommand: 'command:',
  installAppMenu: 'app menu:',
  installDesktopIconLine: 'desktop icon:',
  installUpdatesLine: 'updates:',
  installUpdates: 'automatic — halugraph checks halugraph.com once a day when it starts (turn off: halugraph update --off)',
  installNeedsHeading: 'What halugraph needs on this computer — halugraph installs none of these:',
  installOpen: 'Open halugraph from your app menu, or run:  halugraph <folder>',
  uninstallConfirmWindows: 'Remove halugraph from this computer? Your projects stay where they are.',
  uninstallConfirmPosix: 'Remove halugraph (<B>, the command, the app entry)? Your projects stay where they are. [y/N]',
  uninstallInTerminal:
    'halugraph cannot remove itself from its own terminal: stopping halugraph closes this terminal. Use Settings → Apps → Installed apps → halugraph → Uninstall, or run halugraph uninstall in a terminal outside halugraph.',
  uninstallBackground: 'halugraph is being removed in the background; Settings → Apps → Installed apps shows when it is gone.',
  uninstallDetached: 'halugraph is being removed in the background; this terminal closes when halugraph stops. Log: <log>',
  uninstallNotInstall: '<B> is not a halugraph installation — nothing removed',
  uninstallNotFound: 'no halugraph installation found — nothing removed',
  uninstallKeptProject: 'kept <path>: it holds a halugraph project',
  uninstallInUse: 'Some files were in use and stay until you sign in again: <path>',
  uninstallLeftovers: "Not removed (halugraph cannot): a taskbar or Dock item you pinned, GNOME's trust mark for the desktop icon.",
  uninstallDone: 'Your projects were not touched.',
  // §14.5: the desktop start, the CLI's desktop commands, the editor
  pickerTitle: 'Choose a halugraph project, or an empty folder for a new one',
  confirmTitle: 'Make this folder a halugraph project?',
  confirmText:
    '“<name>” is not a halugraph project and is not empty (<items>). halugraph will add its project files (AGENTS.md, graphs/, nodes/ …), make the folder a git repository and commit everything in it. After that, every save commits every change in the folder.',
  confirmTextRepo:
    '“<name>” is not a halugraph project and is not empty (<items>). It is in the git repository <repo>. halugraph will add its project files and commit them there. After that, every save commits every change in this folder, including your own uncommitted changes.',
  confirmYes: 'Make it a project',
  confirmNo: 'Choose another folder',
  refusedHome: 'halugraph does not use your home folder as a project. Choose or create a folder inside it.',
  refusedUserFolder: 'halugraph does not make <path> a project: it holds your other files. Choose or create a folder inside it.',
  refusedOther: 'halugraph does not make <path> a project. Choose or create a folder for the project.',
  refusedNotFolder: '<path> is a file, not a folder. Choose or create a folder for the project.',
  refusedUnreadable: 'halugraph cannot read <path>. Choose or create another folder for the project.',
  errorTitle: 'halugraph could not open <name>',
  errorDetails: 'Details: <log>',
  getGit: 'Get Git',
  nodeMissingTitle: 'halugraph needs Node.js',
  nodeMissingText: 'halugraph needs Node.js 22 or newer to run. Install it from nodejs.org, then open halugraph again.',
  nodeTooOldText: 'halugraph needs Node.js 22 or newer to run. This computer has Node.js <v>. Install a newer one from nodejs.org, then open halugraph again.',
  nodeLink: 'Open nodejs.org',
  nodeNeededCli: 'halugraph: Node.js 22 or newer is needed — https://nodejs.org/en/download',
  nodeTooOldCli: 'halugraph: Node.js 22 or newer is needed (this is <v>) — https://nodejs.org/en/download',
  noProjectHere: 'halugraph: no project here — start one with: halugraph <folder>   (halugraph . makes this folder a project)',
  stopNoProject: 'halugraph: no project here — stop one with: halugraph stop <folder>, or every running one with: halugraph stop --all',
  noFolderChosen: 'halugraph: no folder chosen',
  idleStop: 'halugraph: stopped after 30 minutes without use (no browser tab, terminal, agent or compile)',
  stopAllNothing: 'halugraph: nothing running',
  stopAllLeft: 'halugraph: left running <root> (pid <pid>): it does not run from <dir>',
  notInstalledUpdate:
    'halugraph: this halugraph was not installed with the installer — it does not update itself. Update it the way you got it (a checkout: git pull, then npm run build), or install halugraph from <P>/_/download.',
  notInstalledUninstall:
    'halugraph: this halugraph was not installed with the installer — there is nothing to uninstall. Delete its folder yourself when you no longer need it.',
  reportInstalled: 'halugraph <R> — installed in <B> (updates automatic)',
  reportInstalledOff: 'halugraph <R> — installed in <B> (updates off)',
  reportNotInstalled: 'halugraph <R> — from <app> (not installed with the installer; no automatic updates)',
  reportFooter: 'halugraph installs none of these. Install what is missing, then start halugraph again.',
  agentRowLabel: 'an AI agent',
  gitBashMissing: 'Git Bash not found — install Git for Windows',
  missingCardTitle: 'Missing on this computer',
  getLink: 'Get <name>',
  checkAgain: 'Check again',
  stopMenu: 'Stop halugraph…',
  stopConfirmTitle: 'Stop halugraph?',
  stopConfirm: "Stop halugraph for <project>? Terminals and a running compile end, and the agent's connection closes.",
  stopConfirmButton: 'Stop',
  stoppedStatus: 'halugraph stopped. Open it again from the halugraph icon, or run: halugraph <root>',
  // §14.7: updates
  updateUpToDate: 'halugraph: up to date (<R>)',
  updateInstalled: 'halugraph: installed <R> — it starts the next time a project starts',
  updateFailed: 'halugraph: update failed — <reason>',
  updateRunning: 'halugraph: an update is already running',
  updateOn: 'halugraph: automatic updates are on',
  updateOff: 'halugraph: automatic updates are off — run halugraph update to check by hand',
  updateNotNewer: 'halugraph.com serves <served>, which is not newer than <current>; keeping <current>',
  updateNeedsNode: 'the next halugraph needs Node.js <n> or newer',
  updateUnknownKey: 'signed with an unknown key <id>',
  updateTooNew: 'this halugraph is too old to read the update — install it again from <P>/_/download',
  updateReady: 'halugraph <R> is ready. It starts when this project starts again (File → Stop halugraph, then open it again).',
  footerAuto: 'halugraph <R> · updates automatic',
  footerOff: 'halugraph <R> · updates off — halugraph update --on',
  footerFailed: 'the last update check failed (<error>)',
} as const;

export type DesktopTextKey = keyof typeof DESKTOP_TEXT;

/** The words of the downloads on halugraph.com (spec §13.14 Downloads): the landing page and `/_/download`. */
export const DOWNLOADS_TEXT = {
  heading: 'Run it on your computer',
  windowsButton: 'Download for Windows',
  windowsNote: 'Windows 10 / 11 · <size> · installs for your user, no admin rights',
  windowsUnsigned: 'not code-signed: the browser and Windows warn the first time — Keep, then More info → Run anyway; Smart App Control blocks it',
  macosNote: 'in Terminal · Apple silicon and Intel',
  macosPreview: 'preview — not yet tested on a Mac',
  linuxNote: 'in a terminal · x64 and arm64',
  needs:
    'It needs Node.js 22 or newer, Git and Python 3.8 or newer, and an AI agent — Claude Code, Codex or OpenCode. The installer checks them and links each one; it installs none of them.',
  allDownloads: 'All downloads and checksums',
  or: 'or',
  pageTitle: 'Download halugraph',
  warningsHeading: 'Windows warnings',
  warningsBrowser:
    "The installer is not code-signed, and every release is a new file. Edge and Chrome say it “isn't commonly downloaded”: open the download's … menu, choose Keep, then Keep anyway. Firefox has a similar check.",
  warningsSmartScreen:
    'When you open it, SmartScreen says “Windows protected your PC”: choose More info, check the file name, then Run anyway. Updates of an installed copy meet neither warning.',
  warningsSac: 'Smart App Control (Windows 11) blocks every program that is not code-signed, with no exception for one program: on such a computer the installer cannot run.',
  needsHeading: 'What it needs',
  updatesHeading: 'Updates',
  updatesText:
    'Installed copies update themselves: when halugraph starts it asks halugraph.com at most once a day whether a newer release is out, and installs it next to the running one; it takes effect the next time halugraph starts. Updates are signed; turn them off with halugraph update --off.',
  uninstallHeading: 'Uninstall',
  uninstallWindows: 'Windows: Settings → Apps → Installed apps → halugraph → Uninstall, or halugraph uninstall',
  uninstallPosix: 'macOS and Linux: halugraph uninstall',
  uninstallKeep: 'Your projects stay where they are.',
  filesHeading: 'Files of <R>',
  viewScript: 'view the script',
  checksHeading: 'What the checksums protect',
  checksText:
    "The checksums catch a damaged or truncated download. They come from the same server as the files, so they cannot show that a file is genuine. Updates of an installed copy are signed with halugraph's release key. There is no check of a download outside halugraph.com yet.",
} as const;

export type DownloadsTextKey = keyof typeof DOWNLOADS_TEXT;

/**
 * `text` with each `<key>` placeholder whose key is in `values` replaced by that value, in one pass (a value is
 * taken literally and never filled again); other placeholders stay as they are (`<folder>` in `noProjectHere`).
 */
export function fillText(text: string, values: Readonly<Record<string, string | number>>): string {
  return text.replace(/<([A-Za-z]+)>/g, (match, key: string) => (Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match));
}

/** `<items>` of the confirm texts: `1 item`, `<n> items`. */
export function itemsText(n: number): string {
  return n === 1 ? '1 item' : `${n} items`;
}

// ---------------------------------------------------------------------------------------------------
// Install paths (spec §14 notation)
// ---------------------------------------------------------------------------------------------------

/** The paths of spec §14 for one platform. Optional ones exist only where the platform has them. */
export interface InstallPaths {
  /** `<B>`, the install folder. */
  base: string;
  /** `<H>`: `$HALUGRAPH_HOME`, default `<userHome>/.halugraph`. */
  home: string;
  /** The user's home folder (`HOME`; Windows `USERPROFILE`). */
  userHome: string;
  /** `<H>/desktop`. */
  desktopDir: string;
  /** `<H>/desktop/logs` (`desktop-<yyyymmdd>.log`). */
  logsDir: string;
  /** `<H>/desktop/recent.json`. */
  recentFile: string;
  /** POSIX: `~/.local/bin`. */
  binDir?: string;
  /** POSIX: `~/.local/bin/halugraph`, the symlink to `<B>/halugraph`. */
  command?: string;
  /** Linux: `<XDG data>/applications`. */
  applicationsDir?: string;
  /** Linux: `<XDG data>/applications/halugraph.desktop`. */
  desktopEntry?: string;
  /** Linux: `<XDG data>/icons/hicolor`. */
  iconsDir?: string;
  /** macOS: `~/Applications/halugraph.app`. */
  appBundle?: string;
}

/** A path with its trailing separators removed, but a root (`/`, `C:\`) kept whole. */
function trimSep(p: string, win: boolean): string {
  const re = win ? /[\\/]+$/ : /\/+$/;
  const trimmed = p.replace(re, '');
  if (trimmed === '') return win ? p.slice(0, 1) : '/';
  if (win && /^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`;
  return trimmed;
}

function joinPath(win: boolean, base: string, ...parts: string[]): string {
  const sep = win ? '\\' : '/';
  let out = trimSep(base, win);
  for (const part of parts) out = out.endsWith(sep) ? out + part : out + sep + part;
  return out;
}

const nonEmpty = (v: string | undefined): v is string => typeof v === 'string' && v !== '';
/** POSIX absolute: `/…`. */
const posixAbsolute = (p: string): boolean => p.startsWith('/');
/** Windows absolute: `X:\…` / `X:/…`, or `\\server\share…` (not `C:rel`, not `\rel`). */
const windowsAbsolute = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(p);

/**
 * The paths of spec §14 for `platform` (Node's `process.platform`) from `env`, or null when the home folder is unknown
 * or not absolute (POSIX `HOME`, Windows `USERPROFILE`). `XDG_DATA_HOME` counts only when absolute (the XDG rule);
 * `LOCALAPPDATA` too, else `%USERPROFILE%\AppData\Local`. Pure: nothing is resolved against the working folder.
 */
export function installPaths(platform: string, env: Readonly<Record<string, string | undefined>>): InstallPaths | null {
  const win = platform === 'win32';
  const userHome = win ? env.USERPROFILE : env.HOME;
  if (!nonEmpty(userHome) || !(win ? windowsAbsolute(userHome) : posixAbsolute(userHome))) return null;
  const j = (base: string, ...parts: string[]) => joinPath(win, base, ...parts);
  const home = nonEmpty(env.HALUGRAPH_HOME) ? trimSep(env.HALUGRAPH_HOME, win) : j(userHome, '.halugraph');
  const desktopDir = j(home, 'desktop');
  const common = { home, userHome: trimSep(userHome, win), desktopDir, logsDir: j(desktopDir, 'logs'), recentFile: j(desktopDir, 'recent.json') };
  if (win) {
    const local = nonEmpty(env.LOCALAPPDATA) && windowsAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : j(userHome, 'AppData', 'Local');
    return { base: j(local, 'Programs', 'halugraph'), ...common };
  }
  const binDir = j(userHome, '.local', 'bin');
  const posix = { binDir, command: j(binDir, 'halugraph') };
  if (platform === 'darwin') {
    return { base: j(userHome, 'Library', 'Application Support', 'halugraph'), ...common, ...posix, appBundle: j(userHome, 'Applications', 'halugraph.app') };
  }
  const xdg = env.XDG_DATA_HOME;
  const data = nonEmpty(xdg) && xdg.startsWith('/') ? xdg : j(userHome, '.local', 'share');
  const applicationsDir = j(data, 'applications');
  return {
    base: j(data, 'halugraph'),
    ...common,
    ...posix,
    applicationsDir,
    desktopEntry: j(applicationsDir, 'halugraph.desktop'),
    iconsDir: j(data, 'icons', 'hicolor'),
  };
}

// ---------------------------------------------------------------------------------------------------
// Packages, the manifest and its signature (spec §14.1, §14.8)
// ---------------------------------------------------------------------------------------------------

export type PackageKind = 'windows-setup' | 'windows' | 'macos' | 'linux' | 'install-sh';
/** Every kind the gateway needs, in the manifest's order. */
export const PACKAGE_KINDS: readonly PackageKind[] = ['windows-setup', 'windows', 'macos', 'linux', 'install-sh'];
/** The archive kind the updater of each OS needs. */
export const OS_PACKAGE_KIND: Readonly<Record<DesktopOs, PackageKind>> = { windows: 'windows', macos: 'macos', linux: 'linux' };

/**
 * The size budgets in bytes (spec §14.1; MB = 10^6). The Windows ones include node-pty's bundled ConPTY (kept until a
 * check on real Windows allows dropping it: then 3.0 MB; 3.8 MB until the archive passed it). `launcher` is
 * `halugraph.exe`.
 */
export const PACKAGE_BUDGETS: Readonly<Record<PackageKind | 'launcher', number>> = {
  'windows-setup': 3_900_000,
  windows: 3_900_000,
  macos: 2_600_000,
  linux: 2_600_000,
  'install-sh': 32 * 1024,
  launcher: 128 * 1024,
};

export const MANIFEST_SCHEMA = 1;
export const MANIFEST_MAX_BYTES = 64 * 1024;
export const SIGNATURE_MAX_BYTES = 1024;
/** The largest file a manifest may name. */
export const PACKAGE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A release name (spec §14.8): `<version>-<sha7>`, `-nogit`, `-dev` … It starts with a letter or digit, so it is never
 * `.` / `..` (a path step), an option, or a `.<R>.partial` / `.<R>.download` leftover.
 */
export const RELEASE_NAME_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

export const MANIFEST_PATH = '/_/dl/latest.json';
export const SIGNATURE_PATH = '/_/dl/latest.json.sig';
export const INSTALL_SH_PATH = '/install.sh';
export const DOWNLOAD_PAGE_PATH = '/_/download';
/** `/_/dl/<16 hex>/<name>` → [hash, name]. */
export const DL_PATH_RE = /^\/_\/dl\/([0-9a-f]{16})\/([^/]+)$/;

export interface ManifestFile {
  kind: PackageKind;
  name: string;
  /** 1 B – 16 MiB. */
  size: number;
  /** 64 lowercase hex. */
  sha256: string;
}

/** `latest.json` as this reader knows it: only known keys, only known kinds (in the file's order). */
export interface Manifest {
  schema: 1;
  /** 1 … 2^53 − 1; the signing time in seconds. */
  seq: number;
  release: string;
  version: string;
  commit: string;
  /** The lowest Node major the release needs. */
  node: number;
  files: ManifestFile[];
}

export type ManifestResult = { ok: true; manifest: Manifest } | { ok: false; error: string; tooNew?: true };

export interface ParseManifestOptions {
  /** The kinds this reader needs (the updater: its OS's; the gateway: all five). Default: none. */
  need?: readonly PackageKind[];
  /** `<P>` for the "too old" text (default `DOWNLOAD_ORIGIN`). */
  origin?: string;
}

/** `halugraph-<release>-<kind>.<ext>`, or `install.sh` (spec §14.8). */
export function packageFileName(release: string, kind: PackageKind): string {
  if (kind === 'install-sh') return 'install.sh';
  return `halugraph-${release}-${kind}.${kind === 'windows-setup' ? 'exe' : 'tar.gz'}`;
}

/** `/_/dl/<sha256[0:16]>/<name>`. */
export function manifestFilePath(file: Pick<ManifestFile, 'name' | 'sha256'>): string {
  return `/_/dl/${file.sha256.slice(0, 16)}/${file.name}`;
}

/** `<origin>/_/dl/<sha256[0:16]>/<name>` (a trailing `/` of the origin is dropped). */
export function manifestFileUrl(origin: string, file: Pick<ManifestFile, 'name' | 'sha256'>): string {
  return origin.replace(/\/+$/, '') + manifestFilePath(file);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, key: string): unknown => (Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);
const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const HEX64 = /^[0-9a-f]{64}$/;

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Parse and check `latest.json` (spec §14.8). Unknown keys at any level and entries of unknown kind are ignored (they
 * are signed bytes, so this is safe); a duplicate known kind, a missing needed kind, a malformed known field, a larger
 * `schema` (`tooNew`, `updateTooNew`), more than 64 KiB or a byte order mark are refused. Never throws.
 */
export function parseManifest(input: string | Uint8Array, opts: ParseManifestOptions = {}): ManifestResult {
  const fail = (error: string): ManifestResult => ({ ok: false, error });
  let text: string;
  if (typeof input === 'string') {
    if (utf8Length(input) > MANIFEST_MAX_BYTES) return fail('the manifest is larger than 64 KiB');
    text = input;
    if (text.startsWith('\uFEFF')) return fail('the manifest starts with a byte order mark');
  } else {
    if (input.length > MANIFEST_MAX_BYTES) return fail('the manifest is larger than 64 KiB');
    if (input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) return fail('the manifest starts with a byte order mark');
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      return fail('the manifest is not UTF-8');
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail('the manifest is not JSON');
  }
  if (!isObject(value)) return fail('the manifest is not a JSON object');
  const schema = own(value, 'schema');
  if (typeof schema === 'number' && Number.isInteger(schema) && schema > MANIFEST_SCHEMA) {
    return { ok: false, error: fillText(DESKTOP_TEXT.updateTooNew, { P: opts.origin ?? DOWNLOAD_ORIGIN }), tooNew: true };
  }
  if (schema !== MANIFEST_SCHEMA) return fail(`the manifest has an unknown schema (${JSON.stringify(schema)})`);
  const seq = own(value, 'seq');
  if (!isSeq(seq)) return fail('the manifest has no valid seq (an integer from 1 to 2^53 − 1)');
  const version = own(value, 'version');
  if (typeof version !== 'string' || version === '') return fail('the manifest has no version');
  const release = own(value, 'release');
  if (typeof release !== 'string' || !RELEASE_NAME_RE.test(release)) return fail('the manifest has no valid release name');
  if (!release.startsWith(`${version}-`)) return fail(`the manifest's release ${release} does not start with its version ${version}-`);
  const commit = own(value, 'commit');
  if (typeof commit !== 'string') return fail('the manifest has no commit');
  const node = own(value, 'node');
  if (typeof node !== 'number' || !Number.isInteger(node) || node < 1 || node > 999) return fail('the manifest has no valid node major');
  const rawFiles = own(value, 'files');
  if (!Array.isArray(rawFiles)) return fail('the manifest has no files list');
  const files: ManifestFile[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawFiles.length; i++) {
    const entry: unknown = rawFiles[i];
    if (!isObject(entry)) return fail(`files[${i}] is not an object`);
    const kind = own(entry, 'kind');
    if (typeof kind !== 'string') return fail(`files[${i}] has no kind`);
    if (!(PACKAGE_KINDS as readonly string[]).includes(kind)) continue; // a kind of a later release (D43)
    const k = kind as PackageKind;
    if (seen.has(k)) return fail(`the manifest names ${k} twice`);
    seen.add(k);
    const name = own(entry, 'name');
    if (name !== packageFileName(release, k)) return fail(`files[${i}] (${k}) has the name ${JSON.stringify(name)}, not ${packageFileName(release, k)}`);
    const size = own(entry, 'size');
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > PACKAGE_MAX_BYTES) return fail(`files[${i}] (${k}) has no valid size (1 B – 16 MiB)`);
    const sha256 = own(entry, 'sha256');
    if (typeof sha256 !== 'string' || !HEX64.test(sha256)) return fail(`files[${i}] (${k}) has no valid sha256 (64 lowercase hex)`);
    files.push({ kind: k, name, size, sha256 });
  }
  for (const k of opts.need ?? []) if (!seen.has(k)) return fail(`the manifest names no ${k} file`);
  return { ok: true, manifest: { schema: MANIFEST_SCHEMA, seq, release, version, commit, node, files } };
}

// ---- base64 and SHA-256 (pure) ----------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b, c] = [bytes[i], bytes[i + 1], bytes[i + 2]];
    out += B64[a >> 2] + B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += b === undefined ? '=' : B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    out += c === undefined ? '=' : B64[c & 63];
  }
  return out;
}

/** Strict standard base64 (padding required, canonical), or null. */
function base64ToBytes(text: string): Uint8Array | null {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  const pad = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    const v = [0, 1, 2, 3].map((k) => (text[i + k] === '=' ? 0 : B64.indexOf(text[i + k])));
    const n = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3];
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return bytesToBase64(out) === text ? out : null; // canonical only
}

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of `bytes` as 64 lowercase hex (pure; `keyIdOf` and tests use it, Node code may use node:crypto). */
export function sha256Hex(bytes: Uint8Array): string {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const msg = new Uint8Array(total);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  const bits = bytes.length * 8;
  const view = new DataView(msg.buffer);
  view.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  view.setUint32(total - 4, bits >>> 0);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [hh, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
    h[5] += f;
    h[6] += g;
    h[7] += hh;
  }
  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('');
}

// ---- keys --------------------------------------------------------------------------------------------

/** A trusted release key: `publicKey` = base64 of the 32-byte raw ed25519 key, `id` = `keyIdOf(publicKey)`. */
export interface ReleaseKey {
  id: string;
  publicKey: string;
}

const KEY_ID_RE = /^[0-9a-f]{16}$/;

function rawKey(publicKey: string | Uint8Array): Uint8Array {
  const raw = typeof publicKey === 'string' ? base64ToBytes(publicKey) : publicKey;
  if (!raw || raw.length !== 32) throw new Error('an ed25519 public key is 32 bytes (base64 of the raw key)');
  return raw;
}

/** The key id (spec §14.8): the first 16 hex digits of the SHA-256 of the 32 raw bytes (bytes, or their base64). Throws on a malformed key. */
export function keyIdOf(publicKey: string | Uint8Array): string {
  return sha256Hex(rawKey(publicKey)).slice(0, 16);
}

/** The key as a JWK for `crypto.createPublicKey({key, format: 'jwk'})` / WebCrypto. Throws on a malformed key. */
export function ed25519PublicKeyJwk(publicKey: string | Uint8Array): { kty: 'OKP'; crv: 'Ed25519'; x: string } {
  const x = bytesToBase64(rawKey(publicKey)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { kty: 'OKP', crv: 'Ed25519', x };
}

/** `HALUGRAPH_UPDATE_KEYS` (spec §14.7): base64 raw keys separated by commas → keys; unset or empty → []; malformed → null. */
export function parseUpdateKeys(value: string | undefined): ReleaseKey[] | null {
  if (value === undefined || value.trim() === '') return [];
  const keys: ReleaseKey[] = [];
  for (const part of value.split(',')) {
    const publicKey = part.trim();
    const raw = base64ToBytes(publicKey);
    if (!raw || raw.length !== 32) return null;
    keys.push({ id: keyIdOf(raw), publicKey });
  }
  return keys;
}

export type SignatureLineResult = { ok: true; keyId: string; signature: Uint8Array } | { ok: false; error: string };

/** `latest.json.sig` (spec §14.8): `ed25519 <keyId> <base64 of 64 bytes>` + an optional final LF, at most 1 KiB. */
export function parseSignatureLine(text: string): SignatureLineResult {
  const fail = (error: string): SignatureLineResult => ({ ok: false, error });
  if (utf8Length(text) > SIGNATURE_MAX_BYTES) return fail('the signature file is larger than 1 KiB');
  const line = text.endsWith('\n') ? text.slice(0, -1) : text;
  const parts = line.split(' ');
  if (parts.length !== 3) return fail('the signature file is not one line "ed25519 <key id> <signature>"');
  const [alg, keyId, b64] = parts;
  if (alg !== 'ed25519') return fail(`the signature is not ed25519 (${alg.slice(0, 20)})`);
  if (!KEY_ID_RE.test(keyId)) return fail('the signature names no valid key id (16 lowercase hex)');
  const signature = base64ToBytes(b64);
  if (!signature || signature.length !== 64) return fail('the signature is not 64 bytes of base64');
  return { ok: true, keyId, signature };
}

/** The line `parseSignatureLine` reads, with its LF. Throws on a bad key id or a signature that is not 64 bytes. */
export function formatSignatureLine(keyId: string, signature: Uint8Array): string {
  if (!KEY_ID_RE.test(keyId)) throw new Error('a key id is 16 lowercase hex digits');
  if (signature.length !== 64) throw new Error('an ed25519 signature is 64 bytes');
  return `ed25519 ${keyId} ${bytesToBase64(signature)}\n`;
}

// ---------------------------------------------------------------------------------------------------
// Files in <B> (spec §14.7)
// ---------------------------------------------------------------------------------------------------

/**
 * The name of a day's desktop log in `<H>/desktop/logs/`: `desktop-<yyyymmdd>.log` by the **local** date, as the
 * launchers write it (sh `date +%Y%m%d`, `halugraph.exe`'s `GetLocalTime`).
 */
export function desktopLogName(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `desktop-${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}.log`;
}

/** `<B>/install.json` as this reader knows it (unknown keys are ignored here and kept by the writer). */
export interface InstallJson {
  schema: 1;
  /** `<P>`. */
  source: string;
  autoUpdate: boolean;
  installer: 'setup.exe' | 'install.sh';
  /** `<H>` at install time; the uninstallers use it. */
  home: string;
  desktopIcon: boolean;
  /** POSIX: the folders the install created (removed when empty). */
  created?: string[];
  /**
   * POSIX: `<B>` as `install.sh` named it (symbolic links not resolved). The updater renders the stable files with it
   * when it names this install folder, so they stay byte for byte what `install.sh` wrote (S-SEC-4).
   */
  base?: string;
  /** Windows: the uninstall entry's key, the PATH key, the RunOnce key (test roots redirect them). */
  uninstallKey?: string;
  pathKey?: string;
  runOnceKey?: string;
}

/** `<app>/desktop/release.json`. */
export interface ReleaseJson {
  release: string;
  seq: number;
  /** `test`: built with a test key; honours `HALUGRAPH_UPDATE_URL` / `_KEYS`. Anything but "test" reads as `release`. */
  channel: 'release' | 'test';
}

/** `<B>/update-state.json`. */
export interface UpdateState {
  lastCheck: string;
  result: 'current' | 'installed' | 'failed';
  /** The highest `seq` accepted. */
  seq: number;
  /** Failed checks in a row. */
  failures: number;
  release?: string;
  error?: string;
}

const optString = (o: Record<string, unknown>, key: string): string | undefined | null => {
  const v = own(o, key);
  return v === undefined ? undefined : typeof v === 'string' ? v : null;
};

/** Shape-check `install.json`; null when it cannot be used (schema other than 1, a malformed known key). */
export function parseInstallJson(value: unknown): InstallJson | null {
  if (!isObject(value)) return null;
  const [schema, source, autoUpdate, installer, home, desktopIcon] = ['schema', 'source', 'autoUpdate', 'installer', 'home', 'desktopIcon'].map((k) => own(value, k));
  if (schema !== 1) return null;
  if (typeof source !== 'string' || !/^https?:\/\/./.test(source)) return null;
  if (typeof autoUpdate !== 'boolean' || typeof desktopIcon !== 'boolean') return null;
  if (installer !== 'setup.exe' && installer !== 'install.sh') return null;
  const absolute = (p: unknown): p is string => typeof p === 'string' && (posixAbsolute(p) || windowsAbsolute(p));
  if (!absolute(home)) return null;
  const out: InstallJson = { schema: 1, source, autoUpdate, installer, home, desktopIcon };
  const created = own(value, 'created');
  if (created !== undefined) {
    if (!Array.isArray(created) || !created.every(absolute)) return null;
    out.created = [...created];
  }
  const base = own(value, 'base');
  if (base !== undefined) {
    if (!absolute(base)) return null;
    out.base = base;
  }
  for (const key of ['uninstallKey', 'pathKey', 'runOnceKey'] as const) {
    const v = optString(value, key);
    if (v === null) return null;
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/** Shape-check `desktop/release.json`; null without a valid release name and `seq`. */
export function parseReleaseJson(value: unknown): ReleaseJson | null {
  if (!isObject(value)) return null;
  const release = own(value, 'release');
  const seq = own(value, 'seq');
  if (typeof release !== 'string' || !RELEASE_NAME_RE.test(release) || !isSeq(seq)) return null;
  return { release, seq, channel: own(value, 'channel') === 'test' ? 'test' : 'release' };
}

/** Shape-check `update-state.json`; null when it cannot be used (then `seq` is the payload's, spec §14.7). */
export function parseUpdateState(value: unknown): UpdateState | null {
  if (!isObject(value)) return null;
  const lastCheck = own(value, 'lastCheck');
  const result = own(value, 'result');
  const seq = own(value, 'seq');
  const failures = own(value, 'failures');
  if (typeof lastCheck !== 'string' || (result !== 'current' && result !== 'installed' && result !== 'failed') || !isSeq(seq)) return null;
  const out: UpdateState = { lastCheck, result, seq, failures: typeof failures === 'number' && Number.isSafeInteger(failures) && failures >= 0 ? failures : 0 };
  const release = optString(value, 'release');
  const error = optString(value, 'error');
  if (typeof release === 'string') out.release = release;
  if (typeof error === 'string') out.error = error;
  return out;
}

/** An environment switch is on: `1`, `true`, `yes` or `on`, any case (surrounding spaces ignored). */
export function envFlagOn(value: string | undefined): boolean {
  return typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * Whether a start should spawn the background update check (spec §14.7 When): `autoUpdate` on, `HALUGRAPH_NO_UPDATE`
 * (pass its value as `noUpdate`) not on, and the last check 24 h old or more, in the future, missing or unreadable.
 * `now` is milliseconds since the epoch (injected).
 */
export function updateDue(state: { lastCheck?: string } | null, now: number, settings: { autoUpdate: boolean; noUpdate?: string }): boolean {
  if (!settings.autoUpdate || envFlagOn(settings.noUpdate)) return false;
  const last = typeof state?.lastCheck === 'string' ? Date.parse(state.lastCheck) : Number.NaN;
  if (!Number.isFinite(last)) return true;
  return last > now || now - last >= UPDATE_INTERVAL_MS;
}

// ---------------------------------------------------------------------------------------------------
// recent.json (spec §14.5 step 5)
// ---------------------------------------------------------------------------------------------------

/** `<H>/desktop/recent.json`: the folders picked on the desktop, canonical, newest first. */
export interface RecentJson {
  folders: string[];
}

/** The folders of `recent.json`: strings only, no duplicates, at most `RECENT_MAX`; anything unusable is `[]`. */
export function parseRecentJson(value: unknown): string[] {
  const folders = isObject(value) ? own(value, 'folders') : undefined;
  if (!Array.isArray(folders)) return [];
  const out: string[] = [];
  for (const f of folders) if (typeof f === 'string' && f !== '' && !out.includes(f) && out.length < RECENT_MAX) out.push(f);
  return out;
}

/**
 * `folders` with `folder` in front: an older copy dropped (compared as spec §5.2 compares roots — on Windows ignoring
 * letter case), at most `RECENT_MAX`.
 */
export function addRecentFolder(folders: readonly string[], folder: string, platform: string): string[] {
  const key = (f: string) => (platform === 'win32' ? f.toLowerCase() : f);
  return [folder, ...folders.filter((f) => key(f) !== key(folder))].slice(0, RECENT_MAX);
}

// ---------------------------------------------------------------------------------------------------
// Templates (spec §14.9 Templates)
// ---------------------------------------------------------------------------------------------------

/**
 * The placeholders `install.sh` (sh) and the updater (Node) fill when they write `desktop/` files into `<B>`; the build
 * renders those files with these left as they are (`renderTemplate`'s `keep`).
 */
export const INSTALL_TIME_PLACEHOLDERS: readonly string[] = ['B', 'H', 'EXEC', 'TRYEXEC'];

/**
 * `text` with every `@@NAME@@` (letters, digits, `_`) replaced by `values[NAME]`, in one pass (a value is inserted as
 * given and never filled again). A placeholder without a value throws, naming it, unless `keep` lists it. Values are
 * already encoded for the file they go into (`shQuote`, `desktopEntryExec`, `nsisString`).
 */
export function renderTemplate(text: string, values: Readonly<Record<string, string>>, keep: readonly string[] = []): string {
  return text.replace(/@@([A-Za-z0-9_]+)@@/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(values, name)) return values[name];
    if (keep.includes(name)) return match;
    throw new Error(`no value for the template placeholder @@${name}@@`);
  });
}

/** `value` as one POSIX sh word: in single quotes, each `'` written `'\''`. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const CONTROL = /[\u0000-\u001f\u007f]/;

function refuseControl(value: string, what: string): void {
  if (CONTROL.test(value)) throw new Error(`${what}: a path with a control character cannot be written (${JSON.stringify(value)})`);
}

/** A Desktop Entry string value (`TryExec=`): each `\` written `\\`. Throws on a control character. */
export function desktopEntryString(value: string): string {
  refuseControl(value, 'desktopEntryString');
  return value.replace(/\\/g, '\\\\');
}

/**
 * One argument of a Desktop Entry `Exec=` key, as the Desktop Entry Specification writes it: in double quotes with
 * `"`, `` ` ``, `$` and `\` escaped by a `\` (the quoting rule), then the string rule (`\` → `\\`) over the whole — so a
 * literal `$` is `\\$` and a literal `\` is `\\\\`. Throws on a control character, and on a `%` (S-SEC-6): the
 * specification doubles it, but GLib checks that the program exists before it expands `%%`, so an entry for
 * `/B 100%` would never show or launch on GNOME — no entry is better than a broken one.
 */
export function desktopEntryExec(path: string): string {
  refuseControl(path, 'desktopEntryExec');
  if (path.includes('%')) throw new Error(`desktopEntryExec: a path with a % cannot be launched from a desktop entry (${JSON.stringify(path)})`);
  const quoted = `"${path.replace(/["`$\\]/g, (c) => `\\${c}`)}"`;
  return quoted.replace(/\\/g, '\\\\');
}

/**
 * The values of `INSTALL_TIME_PLACEHOLDERS` for an install folder `<B>` and `<H>` (POSIX). `EXEC` / `TRYEXEC` only when
 * `<B>/halugraph` can be in a desktop entry (`desktopEntryExec`: no control character, no `%`); without them
 * `install.sh` and the updater write no entry.
 */
export function installTimeValues(base: string, home: string): Record<string, string> {
  const launcher = `${base.replace(/\/+$/, '')}/halugraph`;
  const values: Record<string, string> = { B: shQuote(base), H: shQuote(home) };
  try {
    values.EXEC = desktopEntryExec(launcher);
    values.TRYEXEC = desktopEntryString(launcher);
  } catch {
    // no entry for this <B>
  }
  return values;
}

const CMD_ASCII: Readonly<Record<string, string>> = { '—': '-', '→': '>', '‘': "'", '’': "'", '…': '...' };

/**
 * A text as `bin\halugraph.cmd` echoes it (spec §14.3): the file is ASCII (cmd.exe reads it in the console's code
 * page), so `—` → `-`, `→` → `>`, `‘ ’` → `'`, `…` → `...`; then cmd's characters are escaped with `^` (`^ & | < > ( )`;
 * a bare `>` would redirect the echo into a file) and `%` doubled. Any other non-ASCII character, a `"` or a control
 * character throws.
 */
export function cmdEchoText(text: string): string {
  const ascii = text.replace(/[—→‘’…]/g, (c) => CMD_ASCII[c]);
  if (!/^[\x20-\x7e]*$/.test(ascii) || ascii.includes('"')) throw new Error(`cmdEchoText: cannot write ${JSON.stringify(text)} into a .cmd file`);
  return ascii.replace(/[\^&|<>()]/g, (c) => `^${c}`).replace(/%/g, '%%');
}

/** `value` as a double-quoted NSIS string: `$$`, `$\"`, `$\n`, `$\r`, `$\t`; any other control character throws. */
export function nsisString(value: string): string {
  const out = value.replace(/[$"\n\r\t]/g, (c) => ({ $: '$$', '"': '$\\"', '\n': '$\\n', '\r': '$\\r', '\t': '$\\t' })[c]!);
  if (CONTROL.test(out)) throw new Error(`nsisString: a control character cannot be written (${JSON.stringify(value)})`);
  return `"${out}"`;
}

// ---------------------------------------------------------------------------------------------------
// The idle stop (spec §14.5)
// ---------------------------------------------------------------------------------------------------

/** What the idle stop reads every `IDLE_CHECK_MS`: the values of `GET /api/activity` (`ActivityResponse`). */
export interface ActivityReading {
  lastIoAt: string | null;
  lastAgentActivityAt: string | null;
  compileActive: boolean;
  uiClients: number;
  /**
   * Terminal sessions whose process still runs (C-F12): a silent dev server, a build, an agent waiting for input — a
   * closed tab does not end them. Absent: none.
   */
  terminalsRunning?: number;
}

/**
 * One reading of the idle stop (spec §14.5). `lastUseAt` (ms since the epoch; the server's start at first) moves to
 * the newest of: `now` when a UI WebSocket is open, a terminal still runs or a compile is queued or running, the last
 * terminal I/O, the last agent request (unreadable times are ignored; nothing moves it back). `stop` when it is `IDLE_STOP_MS` or more
 * before `now`. So a tab closed after hours of editing, or a reload that falls on a reading, stops the server no
 * sooner than 30 minutes after the tab was last seen. Pure: `now` is injected.
 */
export function idleStep(lastUseAt: number, reading: ActivityReading, now: number): { lastUseAt: number; stop: boolean } {
  let use = lastUseAt;
  if (reading.uiClients > 0 || reading.compileActive || (reading.terminalsRunning ?? 0) > 0) use = Math.max(use, now);
  for (const at of [reading.lastIoAt, reading.lastAgentActivityAt]) {
    const t = typeof at === 'string' ? Date.parse(at) : Number.NaN;
    if (Number.isFinite(t)) use = Math.max(use, t);
  }
  return { lastUseAt: use, stop: now - use >= IDLE_STOP_MS };
}

// ---------------------------------------------------------------------------------------------------
// Small rules
// ---------------------------------------------------------------------------------------------------

/** Entries that do not make a folder "not empty" (spec §14.5 rule 5). */
export const IGNORABLE_ENTRIES: readonly string[] = ['.DS_Store', '.localized', 'desktop.ini', 'Thumbs.db', '.directory'];

/** Whether `name` is one of `IGNORABLE_ENTRIES` (Windows and macOS: ignoring letter case). */
export function isIgnorableEntry(name: string, platform: string): boolean {
  if (platform === 'win32' || platform === 'darwin') return IGNORABLE_ENTRIES.some((n) => n.toLowerCase() === name.toLowerCase());
  return IGNORABLE_ENTRIES.includes(name);
}

/**
 * The loopback `http:` URLs a test may use for `HALUGRAPH_DOWNLOAD_URL` / `HALUGRAPH_UPDATE_URL` (spec §14.4, §14.7):
 * a strict text rule, not a URL parser's view, so `install.sh`'s sh `case` and curl see the same thing. `http://`
 * (lower case), then exactly `localhost`, `127.0.0.1`, `[::1]` or `<name>.localhost` (`<name>`: lower-case letters,
 * digits, `.` and `-`, starting with a letter or digit), an optional `:<1–5 digits>`, and an optional path of `/`,
 * letters, digits, `.`, `_`, `~` and `-` — no user info, `\`, `%`, `?`, `#`, space or other host spelling.
 */
export const LOOPBACK_HTTP_URL_RE = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[a-z0-9][a-z0-9.-]*\.localhost)(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/;

/** Whether `url` follows `LOOPBACK_HTTP_URL_RE`. */
export function isLoopbackHttpUrl(url: string): boolean {
  return LOOPBACK_HTTP_URL_RE.test(url);
}

/** `1.9 MB`: one decimal, MB = 10^6 bytes (spec §14 notation). */
export function formatMb(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** A file size for the downloads page: `2.1 MB`, `14 KB`, `999 B` (10^3 steps). */
export function formatSize(bytes: number): string {
  if (bytes >= 1_000_000) return formatMb(bytes);
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

/** The id of the dashboard pages' data block (spec §13.14 The sign-in page: the dashboard and admin pages carry it). */
export const DOWNLOADS_BLOCK_ID = 'hlg-downloads';

/**
 * The dashboard pages' data block: the release's downloads as the gateway announces them (the Workspace card links
 * `/_/download` only while it is there). The sign-in page has none.
 */
export interface DownloadsBlock {
  windows: { href: string; size: number };
  installSh: string;
  all: string;
  macosPreview: boolean;
}

/** Shape-check the data block (the page reads it from the DOM: untrusted); null when it is not one. */
export function parseDownloadsBlock(value: unknown): DownloadsBlock | null {
  if (!isObject(value)) return null;
  const windows = own(value, 'windows');
  const installSh = own(value, 'installSh');
  const all = own(value, 'all');
  const macosPreview = own(value, 'macosPreview');
  if (!isObject(windows)) return null;
  const href = own(windows, 'href');
  const size = own(windows, 'size');
  if (typeof href !== 'string' || !DL_PATH_RE.test(href) || !href.endsWith('-windows-setup.exe')) return null;
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > PACKAGE_MAX_BYTES) return null;
  if (typeof installSh !== 'string') return null;
  let script: URL;
  try {
    script = new URL(installSh);
  } catch {
    return null;
  }
  if ((script.protocol !== 'https:' && script.protocol !== 'http:') || script.pathname !== INSTALL_SH_PATH) return null;
  if (all !== DOWNLOAD_PAGE_PATH || typeof macosPreview !== 'boolean') return null;
  return { windows: { href, size }, installSh, all, macosPreview };
}
