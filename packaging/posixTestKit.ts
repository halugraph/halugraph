/**
 * Test kit for the Linux and macOS scripts (spec §14.4, §14.9 Templates; installers WP7): temp worlds with their own
 * `HOME`, `TMPDIR` and `PATH` (fake programs + a folder of links to exactly the system tools the scripts may use,
 * GNU or busybox), tiny payloads and archives made with the system `tar`, a loopback HTTP server, the scripts'
 * renderers, and recursive snapshots (content, link targets and modes).
 *
 * `renderInstallShStub` is `scripts/package.mjs`'s `renderInstallSh` — the build's own renderer — with this kit's
 * defaults (the origin, `macosPreview`); `installShValues` is this kit's independent table of every placeholder of
 * §14.9 Templates (each value `shQuote`d), which a test holds the build's renderer to. `buildRender` is the build's
 * rendering of the payload's `desktop/` files (`@@TEXT_<key>@@` filled, `INSTALL_TIME_PLACEHOLDERS` kept).
 *
 * Never imported by the product. Nothing here contacts the network: the server listens on 127.0.0.1.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DESKTOP_TEXT,
  INSTALL_TIME_PLACEHOLDERS,
  MACOS_PREVIEW,
  NODE_MIN_MAJOR,
  dependencyRow,
  packageFileName,
  manifestFilePath,
  renderTemplate,
  reportDetail,
  shQuote,
  type DesktopOs,
  type ReportRowId,
} from '../src/shared/desktop';
import { removeTree } from '../src/server/testSpawn';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const POSIX_DIR = path.join(REPO, 'packaging', 'posix');
export const MACOS_DIR = path.join(REPO, 'packaging', 'macos');
export const INSTALL_SH = path.join(POSIX_DIR, 'install.sh');
export const LAUNCHER = path.join(POSIX_DIR, 'halugraph');
export const UNINSTALL_SH = path.join(POSIX_DIR, 'uninstall.sh');
export const DESKTOP_IN = path.join(POSIX_DIR, 'halugraph.desktop.in');
export const INFO_PLIST_IN = path.join(MACOS_DIR, 'Info.plist.in');
export const APP_SH_IN = path.join(MACOS_DIR, 'app.sh.in');

export const R1 = '0.1.0-1a4dd61';
export const R2 = '0.1.1-2b5ee72';

const which = (cmd: string): string | null => {
  const r = spawnSync('sh', ['-c', 'command -v "$1"', 'sh', cmd], { encoding: 'utf8' });
  const p = r.stdout.trim();
  return r.status === 0 && p.startsWith('/') ? p : null;
};

export const BUSYBOX = which('busybox');
/**
 * Whether this busybox's sh runs its own applets (`uname`, `id`, `tar` …) before the PATH (Ubuntu builds it so): fake
 * `uname` / `id` programs then cannot stand in, and the tests that need them say so in their titles.
 */
export const BUSYBOX_PREFERS_APPLETS = BUSYBOX !== null && spawnSync(BUSYBOX, ['sh', '-c', 'command -v uname'], { encoding: 'utf8', env: { PATH: '/nonexistent' } }).stdout.trim() === 'uname';
/** A test that needs fake `uname` / `id` programs cannot run under `shell` (see `BUSYBOX_PREFERS_APPLETS`). */
export const noFakeUname = (shell: { name: string }): boolean => shell.name === 'busybox' && BUSYBOX_PREFERS_APPLETS;
/** The mode a folder made by `mkdir` gets under this process's umask. */
export const DIR_MODE = (0o777 & ~process.umask()).toString(8);
export const ZENITY = which('zenity');
export const XVFB_RUN = which('xvfb-run');
export const DESKTOP_FILE_VALIDATE = which('desktop-file-validate');
export const SHELLCHECK = which('shellcheck');
export const PYTHON3 = which('python3');

/** The shells the scripts are tested under (spec §14.4: dash and bash, busybox sh when present). */
export interface ShellKind {
  name: 'dash' | 'bash' | 'busybox';
  /** The binary the world's `sh` links to (bash started as `sh` runs in POSIX mode; busybox picks `sh`). */
  binary: string;
  /** The arguments that make `binary` the POSIX sh when it is run by its own name. */
  argv: string[];
}
export const SHELLS: ShellKind[] = [
  { name: 'dash' as const, binary: which('dash') ?? '', argv: [] },
  { name: 'bash' as const, binary: which('bash') ?? '', argv: ['--posix'] },
  ...(BUSYBOX ? [{ name: 'busybox' as const, binary: BUSYBOX, argv: ['sh'] }] : []),
].filter((s) => s.binary !== '');

/**
 * Runs `body` after the function definitions of `script` (its last line, `main "$@"`, left out) and `hlg_init`:
 * a unit test of the script's own sh functions. `args` are `$1`…
 */
export function shEval(shell: ShellKind, script: string, body: string, args: string[] = [], env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' }): Promise<RunResult> {
  const lines = script.split('\n');
  const last = lines.lastIndexOf('main "$@"');
  if (last < 0) throw new Error('shEval: the script does not end with main "$@"');
  const text = `${lines.slice(0, last).join('\n')}\nhlg_init 2>/dev/null\n${body}\n`;
  return runProgram(shell.binary, [...shell.argv, '-c', text, 'sh', ...args], { env });
}

/**
 * Every system tool the scripts may call. A world's `sys/` folder links exactly these (GNU world: the system's;
 * busybox world: busybox applets), so a script that needs anything else fails its test.
 */
export const SYSTEM_TOOLS = [
  'cat', 'chmod', 'cmp', 'cp', 'date', 'find', 'grep', 'gzip', 'id', 'ln', 'ls', 'mkdir', 'mktemp', 'mv', 'readlink',
  'rm', 'rmdir', 'sha256sum', 'sleep', 'tar', 'timeout', 'uname', 'wc', 'curl', 'wget', 'shasum',
] as const;
/** Tools a busybox world takes from busybox (no curl, no shasum: like Alpine's base). */
const BUSYBOX_TOOLS = new Set<string>(SYSTEM_TOOLS.filter((t) => t !== 'curl' && t !== 'shasum'));

// ---------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------

/** The `@@NAME@@` placeholders of a template (in order of first appearance). */
export function placeholders(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/@@([A-Za-z0-9_]+)@@/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

const textKey = (name: string): keyof typeof DESKTOP_TEXT => {
  const key = name.slice('TEXT_'.length);
  if (!Object.prototype.hasOwnProperty.call(DESKTOP_TEXT, key)) throw new Error(`@@${name}@@: DESKTOP_TEXT has no ${key}`);
  return key as keyof typeof DESKTOP_TEXT;
};

/** The build's values for `@@TEXT_<key>@@` placeholders: the text `shQuote`d, its own `<…>` left unfilled. */
function textValues(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of placeholders(text)) if (name.startsWith('TEXT_')) values[name] = shQuote(DESKTOP_TEXT[textKey(name)]);
  return values;
}

/** The build's rendering of a payload `desktop/` file (spec §14.9 Templates): texts in, install-time names kept. */
export function buildRender(text: string): string {
  return renderTemplate(text, textValues(text), INSTALL_TIME_PLACEHOLDERS);
}

export interface ArchiveInfo {
  name: string;
  size: number;
  sha256: string;
}

export interface InstallShValues {
  release: string;
  origin?: string;
  /** `MACOS_PREVIEW` (default the constant): `@@MACOS_PREVIEW@@` is `'1'` or `''` (WP8's `renderInstallSh` offers it). */
  macosPreview?: boolean;
  linux: ArchiveInfo;
  macos: ArchiveInfo;
}

const ROW_IDS: ReportRowId[] = ['node', 'git', 'python', 'agent'];
const ROW_OSES: DesktopOs[] = ['linux', 'macos'];

/** The values of `install.sh`'s placeholders (spec §14.9 Templates), every one `shQuote`d. */
export function installShValues(text: string, v: InstallShValues): Record<string, string> {
  const values: Record<string, string> = {
    RELEASE: shQuote(v.release),
    ORIGIN: shQuote(v.origin ?? 'https://halugraph.com'),
    LINUX_NAME: shQuote(v.linux.name),
    LINUX_SIZE: shQuote(String(v.linux.size)),
    LINUX_SHA256: shQuote(v.linux.sha256),
    MACOS_NAME: shQuote(v.macos.name),
    MACOS_SIZE: shQuote(String(v.macos.size)),
    MACOS_SHA256: shQuote(v.macos.sha256),
    NODE_MIN: shQuote(String(NODE_MIN_MAJOR)),
    PYTHON_MIN: shQuote('3.8'),
    MACOS_PREVIEW: shQuote((v.macosPreview ?? MACOS_PREVIEW) ? '1' : ''),
    ...textValues(text),
  };
  for (const id of ROW_IDS) {
    values[`ROW_${id}_LABEL`] = shQuote(dependencyRow(id, 'linux', { status: 'missing' }).label);
    for (const os of ROW_OSES) {
      values[`ROW_${id}_MISSING_${os}`] = shQuote(reportDetail(dependencyRow(id, os, { status: 'missing' })));
      if (id === 'node' || id === 'python') values[`ROW_${id}_OLD_${os}`] = shQuote(reportDetail(dependencyRow(id, os, { status: 'old', found: '<found>' })));
    }
  }
  return values;
}

/** `scripts/package.mjs` (its renderer of install.sh; it imports src/shared/desktop.ts at load). */
const PACKAGE_MJS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'package.mjs');
const { renderInstallSh } = (await import(/* @vite-ignore */ pathToFileURL(PACKAGE_MJS).href)) as {
  renderInstallSh(template: string, info: { release: string; origin: string; linux: ArchiveInfo; macos: ArchiveInfo; macosPreview?: boolean }): string;
};

/** `install.sh` rendered for a release by the build's `renderInstallSh`. Throws on a missing value. */
export function renderInstallShStub(v: InstallShValues, template = fs.readFileSync(INSTALL_SH, 'utf8')): string {
  return renderInstallSh(template, { release: v.release, origin: v.origin ?? 'https://halugraph.com', linux: v.linux, macos: v.macos, ...(v.macosPreview !== undefined ? { macosPreview: v.macosPreview } : {}) });
}

// ---------------------------------------------------------------------------------------------------
// Payloads, archives and the server
// ---------------------------------------------------------------------------------------------------

/**
 * The fake app's `bin/halugraph.js`: records each run (argv, env names the tests check, cwd, session id) as one
 * JSON line in `$HLG_REC/runs.jsonl`, then:
 * - `--detach` (spec §14.4): spawns itself again without it, detached (a new session), and exits 0 — as the real one;
 * - `HLG_WAIT_FOR=<file>`: waits until that file exists (at most `HLG_WAIT_CAP_MS`, default 60 s: never lingers);
 * - `--version` prints the release.
 */
export const FAKE_APP_JS = String.raw`
const fs = require('fs'), path = require('path'), cp = require('child_process');
const args = process.argv.slice(2);
let sid = null;
try { const st = fs.readFileSync('/proc/self/stat', 'utf8'); sid = st.slice(st.lastIndexOf(')') + 2).split(' ')[3]; } catch {}
const rec = process.env.HLG_REC;
const line = { argv: args, cwd: process.cwd(), pid: process.pid, sid, launcher: process.env.HALUGRAPH_LAUNCHER ?? null,
  home: process.env.HALUGRAPH_HOME ?? null, app: path.resolve(__dirname, '..'), stdinTTY: process.stdin.isTTY ?? false, phase: 'start' };
if (rec) fs.appendFileSync(path.join(rec, 'runs.jsonl'), JSON.stringify(line) + '\n');
if (args[0] === '--version') { process.stdout.write(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'desktop', 'release.json'), 'utf8')).release + '\n'); process.exit(0); }
const i = args.indexOf('--detach');
if (i >= 0) {
  const rest = args.slice(0, i).concat(args.slice(i + 1));
  const child = cp.spawn(process.execPath, [__filename, ...rest], { detached: true, stdio: 'inherit' });
  child.unref();
  process.exit(0);
}
const wait = process.env.HLG_WAIT_FOR;
const cap = Date.now() + Number(process.env.HLG_WAIT_CAP_MS || 60000);
const done = () => {
  if (rec) fs.appendFileSync(path.join(rec, 'runs.jsonl'), JSON.stringify({ ...line, phase: 'end' }) + '\n');
  process.stdout.write('fake halugraph ' + args.join(' ') + '\n');
  process.exit(Number(process.env.HLG_EXIT_CODE || 0));
};
if (wait) { const t = setInterval(() => { if (fs.existsSync(wait) || Date.now() > cap) { clearInterval(t); done(); } }, 20); } else done();
`;

export interface PayloadOptions {
  os: 'linux' | 'macos';
  release: string;
  seq?: number;
  /** Extra files (path → content) in the payload. */
  extra?: Record<string, string>;
}

/** Bytes standing in for the icons (the scripts copy them; WP1 makes the real ones). */
export const FAKE_ICONS = {
  'desktop/halugraph.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>\n',
  'desktop/halugraph-48.png': 'PNG48',
  'desktop/halugraph-128.png': 'PNG128',
  'desktop/halugraph-256.png': 'PNG256',
  'desktop/halugraph.icns': 'icns',
} as const;

/** A payload tree (spec §14.1) with the real, build-rendered `desktop/` scripts and a fake app. */
export async function makePayload(dir: string, opts: PayloadOptions): Promise<void> {
  const files: Record<string, { content: string | Buffer; mode: number }> = {
    'bin/halugraph.js': { content: FAKE_APP_JS, mode: 0o755 },
    'dist/server/cli.mjs': { content: '// cli\n', mode: 0o644 },
    'dist/ui/index.html': { content: '<!doctype html>\n', mode: 0o644 },
    'templates/project/AGENTS.md': { content: '# AGENTS\n', mode: 0o644 },
    'templates/project/_hlg': { content: 'name: x\n', mode: 0o644 },
    'package.json': { content: '{"name": "halugraph", "type": "commonjs", "private": true}\n', mode: 0o644 },
    'desktop/release.json': { content: `${JSON.stringify({ release: opts.release, seq: opts.seq ?? 1, channel: 'test' }, null, 2)}\n`, mode: 0o644 },
    'desktop/halugraph': { content: buildRender(fs.readFileSync(LAUNCHER, 'utf8')), mode: 0o755 },
    'desktop/uninstall.sh': { content: buildRender(fs.readFileSync(UNINSTALL_SH, 'utf8')), mode: 0o755 },
  };
  if (opts.os === 'linux') {
    files['desktop/halugraph.desktop.in'] = { content: buildRender(fs.readFileSync(DESKTOP_IN, 'utf8')), mode: 0o644 };
    for (const k of ['desktop/halugraph.svg', 'desktop/halugraph-48.png', 'desktop/halugraph-128.png', 'desktop/halugraph-256.png'] as const) files[k] = { content: FAKE_ICONS[k], mode: 0o644 };
  } else {
    files['desktop/Info.plist.in'] = { content: buildRender(fs.readFileSync(INFO_PLIST_IN, 'utf8')), mode: 0o644 };
    files['desktop/app.sh.in'] = { content: buildRender(fs.readFileSync(APP_SH_IN, 'utf8')), mode: 0o644 };
    files['desktop/halugraph.icns'] = { content: FAKE_ICONS['desktop/halugraph.icns'], mode: 0o644 };
  }
  for (const [p, content] of Object.entries(opts.extra ?? {})) files[p] = { content, mode: 0o644 };
  for (const [rel, f] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, f.content);
    await fsp.chmod(abs, f.mode);
  }
}

/** A `.tar.gz` of `dir`'s entries (no folder around them), made as spec §14.1 says (GNU tar, `gzip -n`). */
export function makeArchive(dir: string, out: string): ArchiveInfo {
  const entries = fs.readdirSync(dir).sort();
  const r = spawnSync('sh', ['-c', 'tar --sort=name --format=pax --mtime=@1700000000 --owner=0 --group=0 --numeric-owner --pax-option=delete=atime,delete=ctime -C "$1" -cf - "$@" | gzip -n -9 > "$0"', out, dir, ...entries], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`makeArchive: ${r.stderr}`);
  const bytes = fs.readFileSync(out);
  return { name: path.basename(out), size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

export interface Served {
  origin: string;
  port: number;
  /** Every request path, in order. */
  requests: string[];
  /** Replace what a path serves (bytes, or a status code). */
  serve(urlPath: string, body: Buffer | number): void;
  close(): Promise<void>;
}

/** A loopback HTTP server (127.0.0.1, an ephemeral port) serving fixed bytes per path. */
export async function startServer(): Promise<Served> {
  const routes = new Map<string, Buffer | number>();
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const body = routes.get(req.url ?? '');
    if (body === undefined || typeof body === 'number') {
      res.writeHead(typeof body === 'number' ? body : 404);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  // the same port on ::1 too (best effort), for `<name>.localhost` that a resolver answers with ::1 (busybox wget)
  const v6 = http.createServer(server.listeners('request')[0] as http.RequestListener);
  const v6ok = await new Promise<boolean>((resolve) => {
    v6.once('error', () => resolve(false));
    v6.listen(port, '::1', () => resolve(true));
  });
  const closeOne = (s: http.Server) =>
    new Promise<void>((resolve) => {
      s.closeAllConnections();
      s.close(() => resolve());
    });
  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    requests,
    serve: (p, body) => void routes.set(p, body),
    close: async () => {
      await closeOne(server);
      if (v6ok) await closeOne(v6);
    },
  };
}

/** A release's two archives, served under `/_/dl/<sha16>/<name>`, and its rendered `install.sh`. */
export interface Release {
  release: string;
  linux: ArchiveInfo & { file: string };
  macos: ArchiveInfo & { file: string };
  installSh: string;
}

/** Builds both payloads of `release` under `dir`, archives them, serves them on `server`, renders `install.sh`. */
export async function makeRelease(dir: string, server: Served | null, release: string, opts: { seq?: number; origin?: string; extra?: Record<string, string> } = {}): Promise<Release> {
  const out: Partial<Release> = { release };
  for (const os of ['linux', 'macos'] as const) {
    const payload = path.join(dir, `payload-${release}-${os}`);
    await makePayload(payload, { os, release, seq: opts.seq, extra: opts.extra });
    const file = path.join(dir, packageFileName(release, os));
    const info = makeArchive(payload, file);
    server?.serve(manifestFilePath(info), fs.readFileSync(file));
    out[os] = { ...info, file };
  }
  const r = out as Release;
  r.installSh = renderInstallShStub({ release, origin: opts.origin, linux: r.linux, macos: r.macos });
  return r;
}

// ---------------------------------------------------------------------------------------------------
// Worlds
// ---------------------------------------------------------------------------------------------------

export interface FakeOptions {
  /** `uname -s` (default Linux); `uname -r` is `release`. */
  uname?: string;
  unameRelease?: string;
  /** `id -u` (default the real one). */
  uid?: string;
  /** `node`: its version, or null for none on the PATH. Default 22.20.0. */
  node?: string | null;
  /** `git --version` answers `git version <git>`; null: none. */
  git?: string | null;
  /** `python3`: its version, or null for none. */
  python?: string | null;
  /** Agent CLIs on the PATH. */
  agents?: string[];
  /** `xdg-user-dir DESKTOP` prints this (null: no `xdg-user-dir`). */
  desktopDir?: string | null;
  /** `xcode-select -p` exits with this (macOS fakes). */
  xcodeSelect?: number;
  /** A `gio` that records its arguments. */
  gio?: boolean;
  /** A `lsregister` that records its arguments. */
  lsregister?: boolean;
}

export interface World {
  dir: string;
  home: string;
  tmp: string;
  /** The fake programs. */
  bin: string;
  /** Links to exactly `SYSTEM_TOOLS` (and `sh`). */
  sys: string;
  /** Records written by fakes. */
  rec: string;
  shell: ShellKind;
  /** The environment the scripts run in. */
  env: Record<string, string>;
  /** Lines the fakes recorded, by program (`gio`, `lsregister`, `xdg-open` …). */
  records(name: string): string[];
  /** Add or replace a fake program (a sh script body). */
  fake(name: string, body: string): void;
  /** Remove a tool from `sys/` (a system without it). */
  drop(name: string): void;
  dispose(): Promise<void>;
}

const FAKE_HEADER = '#!/bin/sh\n';
const recordLine = (name: string) => `printf '%s\\n' "$*" >> "$HLG_REC/${name}.log"\n`;

/** A fake `node` that answers the version probes with `version` and runs the real Node for everything else. */
export function fakeNodeScript(version: string, label = 'node'): string {
  return `${FAKE_HEADER}case "$1" in
  -e) case "$2" in *process.versions.node*) printf '%s' '${version}'; exit 0;; esac;;
  --version) printf 'v%s\\n' '${version}'; exit 0;;
esac
printf '%s\\n' '${label}' >> "$HLG_REC/node-used.log"
exec '${process.execPath}' "$@"
`;
}

/** A temp world for one script run (spec §14.10: temp `HOME`, `HALUGRAPH_NO_UPDATE=1`, a fake `BROWSER`). */
export async function makeWorld(shell: ShellKind, fakes: FakeOptions = {}, opts: { homeName?: string; busyboxTools?: boolean } = {}): Promise<World> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-posix '));
  const home = path.join(dir, opts.homeName ?? 'home ada');
  const tmp = path.join(dir, 'tmp');
  const bin = path.join(dir, 'bin');
  const sys = path.join(dir, 'sys');
  const rec = path.join(dir, 'rec');
  for (const d of [home, tmp, bin, sys, rec]) await fsp.mkdir(d, { recursive: true });
  const busy = opts.busyboxTools ?? shell.name === 'busybox';
  await fsp.symlink(shell.binary, path.join(sys, 'sh'));
  for (const tool of SYSTEM_TOOLS) {
    const target = busy ? (BUSYBOX_TOOLS.has(tool) ? BUSYBOX : null) : which(tool);
    if (target) await fsp.symlink(target, path.join(sys, tool));
  }
  const fake = (name: string, body: string) => {
    const p = path.join(bin, name);
    fs.writeFileSync(p, body.startsWith('#!') ? body : FAKE_HEADER + body);
    fs.chmodSync(p, 0o755);
  };
  // uname and id: the real answers unless faked
  fake('uname', `case "$1" in -s) printf '%s\\n' '${fakes.uname ?? 'Linux'}';; -r) printf '%s\\n' '${fakes.unameRelease ?? '6.8.0-generic'}';; *) printf '%s\\n' '${fakes.uname ?? 'Linux'}';; esac\n`);
  if (fakes.uid !== undefined) fake('id', `[ "$1" = -u ] && { printf '%s\\n' '${fakes.uid}'; exit 0; }; exit 1\n`);
  if (fakes.node !== null) fake('node', fakeNodeScript(fakes.node ?? '22.20.0'));
  if (fakes.git !== null) fake('git', `[ "$1" = --version ] && { printf 'git version %s\\n' '${fakes.git ?? '2.44.0'}'; exit 0; }; exit 1\n`);
  if (fakes.python !== null) {
    const v = fakes.python ?? '3.12.3';
    const [maj, min] = v.split('.').map(Number);
    const ok = maj > 3 || (maj === 3 && min >= 8);
    fake('python3', `[ "$1" = -S ] || exit 2\nprintf '%s' '${v}'\nexit ${ok ? 0 : 1}\n`);
  }
  for (const a of fakes.agents ?? ['claude']) fake(a, 'exit 0\n');
  if (fakes.desktopDir !== null) fake('xdg-user-dir', `[ "$1" = DESKTOP ] && printf '%s\\n' ${shQuote(fakes.desktopDir ?? path.join(home, 'Desktop'))}\n`);
  if (fakes.gio ?? true) fake('gio', recordLine('gio'));
  if (fakes.lsregister ?? true) fake('lsregister', recordLine('lsregister'));
  if (fakes.xcodeSelect !== undefined) fake('xcode-select', `${recordLine('xcode-select')}exit ${fakes.xcodeSelect}\n`);
  fake('xdg-open', recordLine('xdg-open'));
  fake('open', recordLine('open'));
  fake('browser', recordLine('browser'));
  const env: Record<string, string> = {
    HOME: home,
    TMPDIR: tmp,
    PATH: `${bin}:${sys}`,
    SHELL: '/bin/bash',
    HALUGRAPH_NO_UPDATE: '1',
    BROWSER: path.join(bin, 'browser'),
    HLG_REC: rec,
    LANG: 'C.UTF-8',
  };
  return {
    dir,
    home,
    tmp,
    bin,
    sys,
    rec,
    shell,
    env,
    records: (name) => {
      try {
        return fs.readFileSync(path.join(rec, `${name}.log`), 'utf8').split('\n').filter((l) => l !== '');
      } catch {
        return [];
      }
    },
    fake,
    drop: (name) => fs.rmSync(path.join(sys, name), { force: true }),
    dispose: async () => {
      spawnSync('chmod', ['-R', 'u+rwx', dir]);
      await removeTree(dir);
    },
  };
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The process's id (its own session: it has no controlling terminal). */
  pid: number;
}

/**
 * Runs `script` with the world's `sh` (the shell under test). `input` goes to stdin (else /dev/null). A guard kills
 * the run after `guardMs` (a hung script fails its test; it is not a timing assertion).
 */
export function runSh(world: World, script: string, args: string[] = [], opts: { env?: Record<string, string | undefined>; input?: string; cwd?: string; guardMs?: number } = {}): Promise<RunResult> {
  const env: Record<string, string> = { ...world.env };
  for (const [k, v] of Object.entries(opts.env ?? {})) if (v === undefined) delete env[k];
  else env[k] = v;
  return runProgram(path.join(world.sys, 'sh'), [script, ...args], { env, input: opts.input, cwd: opts.cwd ?? world.dir, guardMs: opts.guardMs });
}

/**
 * Runs a program with exactly `env`, collecting its output. It runs in a new session (`setsid`), so it has no
 * controlling terminal: a script never asks on the developer's terminal.
 */
export function runProgram(file: string, args: string[], opts: { env: Record<string, string>; input?: string; cwd?: string; guardMs?: number }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: opts.env, cwd: opts.cwd, detached: true, stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const guard = setTimeout(() => child.kill('SIGKILL'), opts.guardMs ?? 60_000);
    child.on('error', (e) => {
      clearTimeout(guard);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(guard);
      resolve({ code, stdout, stderr, pid: child.pid ?? -1 });
    });
    if (opts.input !== undefined) child.stdin!.end(opts.input);
  });
}

/** Writes a rendered `install.sh` into the world (outside `HOME`) and returns its path. */
export function putInstallSh(world: World, text: string, name = 'install.sh'): string {
  const p = path.join(world.dir, 'srv', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

// ---------------------------------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------------------------------

/** Every entry below `root` (relative path → type, mode and content hash or link target), sorted. */
export function snapshot(root: string, exclude: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      if (exclude.includes(abs)) continue;
      const rel = path.relative(root, abs);
      const st = fs.lstatSync(abs);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(abs)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${mode}`;
        walk(abs);
      } else out[rel] = `file ${mode} ${crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 16)}`;
    }
  };
  walk(root);
  return out;
}

/** The function `name` as it stands in a script: from the line `name() {` to the next line that is `}`. */
export function shFunction(script: string, name: string): string {
  const lines = script.split('\n');
  const start = lines.findIndex((l) => l === `${name}() {`);
  if (start < 0) throw new Error(`no function ${name}() in the script`);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  return lines.slice(start, end + 1).join('\n');
}

/** The names of the top-level functions of a script. */
export function shFunctionNames(script: string): string[] {
  return [...script.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)\(\) \{$/gm)].map((m) => m[1]);
}

/** Recorded runs of the fake app (`bin/halugraph.js`). */
export interface FakeRun {
  argv: string[];
  cwd: string;
  pid: number;
  sid: string | null;
  launcher: string | null;
  home: string | null;
  app: string;
  phase: 'start' | 'end';
}

export function fakeRuns(world: World): FakeRun[] {
  try {
    return fs
      .readFileSync(path.join(world.rec, 'runs.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as FakeRun);
  } catch {
    return [];
  }
}

/** Polls `check` until it is true (a guard against a hang, not a timing assertion). */
export async function until(check: () => boolean, guardMs = 30_000): Promise<void> {
  const stop = Date.now() + guardMs;
  while (!check()) {
    if (Date.now() > stop) throw new Error('until: the condition never held');
    await new Promise((r) => setTimeout(r, 20));
  }
}
