/**
 * Test-only kit for the updater's tests (spec §14.7, §14.10; never imported by the server or the CLI, so never
 * bundled): test keys (ed25519, made per run — never a release key), payload trees and archives made with the system
 * `tar`, a signed manifest, a loopback HTTP server that serves `/_/dl/…` and records requests, an installed copy in a
 * temp world (POSIX layout of spec §14.4), and a recursive snapshot (paths, modes, bytes) for "nothing changed".
 */
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  formatSignatureLine,
  installTimeValues,
  keyIdOf,
  manifestFilePath,
  packageFileName,
  renderTemplate,
  type InstallJson,
  type ManifestFile,
  type PackageKind,
  type ReleaseKey,
} from '../../shared/desktop';
import { CURRENT_FILE, INSTALL_JSON, UPDATE_STATE_JSON } from './install';
import { tarCommand } from './unpack';
import { LINUX_ICONS } from './versions';

// ---- keys -------------------------------------------------------------------------------------------

export interface TestKey {
  key: ReleaseKey;
  privateKey: KeyObject;
  sign(bytes: Uint8Array): Uint8Array;
  /** `latest.json.sig` for `bytes`. */
  sigLine(bytes: Uint8Array): string;
}

/** A fresh ed25519 test key (never a release key). */
export function makeTestKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  const key: ReleaseKey = { id: keyIdOf(raw), publicKey: raw.toString('base64') };
  const s = (bytes: Uint8Array) => new Uint8Array(sign(null, bytes, privateKey));
  return { key, privateKey, sign: s, sigLine: (bytes) => formatSignatureLine(key.id, s(bytes)) };
}

// ---- payloads ---------------------------------------------------------------------------------------

export type KitOs = 'linux' | 'macos' | 'windows';

export interface PayloadOptions {
  release: string;
  seq: number;
  channel?: 'release' | 'test';
  os?: KitOs;
  /** The bytes of the `desktop/` files do not depend on the release (to test "kept when equal"). */
  sameDesktop?: boolean;
  /** Payload paths left out (to test the completeness checks). */
  omit?: readonly string[];
  /** Extra files. */
  extra?: Readonly<Record<string, string>>;
  /** `bin/halugraph.js` (default: prints a version for `--version`, exit 0). */
  launcher?: string;
}

const VERSION_SCRIPT = "if (process.argv[2] === '--version') { process.stdout.write('halugraph test\\n'); process.exit(0); }\nprocess.exit(5);\n";

/** The files of a test payload (posix relative path → content), with the modes of the executables. */
export function payloadFiles(o: PayloadOptions): { files: Record<string, string>; exec: string[] } {
  const tag = o.sameDesktop ? 'same' : o.release;
  const files: Record<string, string> = {
    'bin/halugraph.js': o.launcher ?? VERSION_SCRIPT,
    'dist/server/cli.mjs': `// ${o.release}\n`,
    'dist/ui/index.html': `<!doctype html><title>${o.release}</title>\n`,
    'dist/build-info.json': '{"version":"0.1.0","commit":"abc","dirty":false}\n',
    'templates/project/AGENTS.md': '# agents\n',
    'package.json': '{"name":"halugraph","version":"0.1.0","type":"module","private":true,"license":"MIT"}\n',
    'desktop/release.json': `${JSON.stringify({ release: o.release, seq: o.seq, channel: o.channel ?? 'test' })}\n`,
  };
  const exec = ['bin/halugraph.js'];
  const os = o.os ?? 'linux';
  if (os === 'windows') {
    files['desktop/halugraph.exe'] = `MZ launcher ${tag}\n`;
    files['desktop/halugraph.ico'] = `ico ${tag}\n`;
    files['desktop/halugraph.cmd'] = `@echo off\r\nrem ${tag}\r\n`;
    files['desktop/halugraph'] = `#!/bin/sh\n# ${tag}\n`;
  } else {
    files['desktop/halugraph'] = `#!/bin/sh\n# ${tag}\nB=@@B@@\nH=@@H@@\n`;
    files['desktop/uninstall.sh'] = `#!/bin/sh\n# ${tag}\nB=@@B@@\nH=@@H@@\nENTRY_LINE='Exec=@@EXEC@@ --desktop'\n`;
    exec.push('desktop/halugraph', 'desktop/uninstall.sh');
    if (os === 'linux') {
      files['desktop/halugraph.desktop.in'] = `[Desktop Entry]\nName=halugraph\nComment=${tag}\nExec=@@EXEC@@ --desktop\nTryExec=@@TRYEXEC@@\n`;
      for (const icon of LINUX_ICONS) files[`desktop/${icon.payload}`] = `icon ${icon.payload} ${tag}\n`;
    } else {
      files['desktop/Info.plist.in'] = `<plist>${tag}</plist>\n`;
      files['desktop/app.sh.in'] = '#!/bin/sh\nexec @@B@@/halugraph --desktop\n';
    }
  }
  for (const [k, v] of Object.entries(o.extra ?? {})) files[k] = v;
  for (const k of o.omit ?? []) delete files[k];
  return { files, exec: exec.filter((e) => e in files) };
}

/** Write a test payload into `dir`. */
export async function writePayload(dir: string, o: PayloadOptions): Promise<void> {
  const { files, exec } = payloadFiles(o);
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, ...rel.split('/'));
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, text);
  }
  for (const rel of exec) await fsp.chmod(path.join(dir, ...rel.split('/')), 0o755);
}

/**
 * `tar -czf <out>` of `dir`'s top-level entries (the payload layout); the archive's size and SHA-256. The system tar
 * (`tarCommand`: on Windows `System32\tar.exe`, never Git's GNU tar, which reads `C:` as a host name), run in `dir`
 * with `out` named relative to it, so a non-ASCII temp path never reaches bsdtar's code page.
 */
export function makeArchive(dir: string, out: string): { size: number; sha256: string; bytes: Buffer } {
  const entries = fs.readdirSync(dir).sort();
  const r = spawnSync(tarCommand(process.platform, process.env), ['-czf', path.relative(dir, out), ...entries], { cwd: dir, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
  const bytes = fs.readFileSync(out);
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

/** A package for the server: a payload archive of `release` for `os`. */
export async function makePackage(work: string, o: PayloadOptions): Promise<{ file: ManifestFile; bytes: Buffer }> {
  const os = o.os ?? 'linux';
  const dir = await fsp.mkdtemp(path.join(work, 'payload-'));
  await writePayload(dir, o);
  const kind: PackageKind = os;
  const out = path.join(work, packageFileName(o.release, kind));
  const { size, sha256, bytes } = makeArchive(dir, out);
  await fsp.rm(dir, { recursive: true, force: true });
  return { file: { kind, name: packageFileName(o.release, kind), size, sha256 }, bytes };
}

/** `latest.json` text (one line, spec §14.8 key order) with `extra` keys merged at the top level. */
export function manifestText(o: { release: string; seq: number; node?: number; files: ManifestFile[]; extra?: Record<string, unknown>; schema?: number }): string {
  const version = o.release.split('-')[0];
  return JSON.stringify({ schema: o.schema ?? 1, seq: o.seq, release: o.release, version, commit: 'abc1234', node: o.node ?? 22, files: o.files, ...o.extra });
}

// ---- the download server ----------------------------------------------------------------------------

export type Route =
  | { body: Uint8Array | string; status?: number; headers?: Record<string, string> }
  | { redirect: string }
  /** Send `body` (or nothing), then keep the connection open until the server closes. */
  | { hold: Uint8Array | string; onHeld?: () => void }
  | ((req: http.IncomingMessage, res: http.ServerResponse) => void);

export interface DlServer {
  url: string;
  routes: Map<string, Route>;
  requests: { path: string; userAgent: string | undefined }[];
  /** Serve a signed manifest of `files` and the package bytes under their `/_/dl/<hash>/<name>` paths. */
  publish(o: { key: TestKey; release: string; seq: number; node?: number; packages: { file: ManifestFile; bytes: Uint8Array }[]; extra?: Record<string, unknown> }): string;
  close(): Promise<void>;
}

export async function startDlServer(): Promise<DlServer> {
  const routes = new Map<string, Route>();
  const requests: DlServer['requests'] = [];
  const open = new Set<import('node:net').Socket>();
  const server = http.createServer((req, res) => {
    const p = (req.url ?? '/').split('?')[0];
    requests.push({ path: p, userAgent: req.headers['user-agent'] });
    const route = routes.get(p);
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    if (typeof route === 'function') return route(req, res);
    if ('redirect' in route) {
      res.writeHead(302, { location: route.redirect });
      res.end();
      return;
    }
    if ('hold' in route) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write(route.hold, () => route.onHeld?.());
      return;
    }
    res.writeHead(route.status ?? 200, { 'content-type': 'application/octet-stream', ...route.headers });
    res.end(route.body);
  });
  server.on('connection', (s) => {
    open.add(s);
    s.on('close', () => open.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    routes,
    requests,
    publish(o) {
      const text = manifestText({ release: o.release, seq: o.seq, node: o.node, files: o.packages.map((p) => p.file), extra: o.extra });
      const bytes = Buffer.from(text);
      routes.set('/_/dl/latest.json', { body: bytes });
      routes.set('/_/dl/latest.json.sig', { body: o.key.sigLine(bytes) });
      for (const p of o.packages) routes.set(manifestFilePath(p.file), { body: p.bytes });
      return text;
    },
    close: async () => {
      for (const s of open) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---- an installed copy ------------------------------------------------------------------------------

export interface TestWorld {
  world: string;
  /** HOME. */
  home: string;
  /** `<H>`. */
  hh: string;
  /** `<B>` = `<home>/.local/share/halugraph` (Linux layout). */
  base: string;
  /** `<XDG data>`. */
  data: string;
  env: NodeJS.ProcessEnv;
}

/** A temp world whose path holds a space, a `'` and unicode (shQuote and the desktop entry's escaping see them). */
export async function makeWorld(): Promise<TestWorld> {
  const world = await fsp.mkdtemp(path.join(os.tmpdir(), "hlg-update ✨ it's "));
  const home = path.join(world, 'home');
  const data = path.join(home, '.local', 'share');
  const base = path.join(data, 'halugraph');
  const hh = path.join(home, '.halugraph');
  await fsp.mkdir(base, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, HALUGRAPH_HOME: hh, HALUGRAPH_NO_UPDATE: '1', BROWSER: path.join(world, 'no-browser') };
  delete env.HALUGRAPH_UPDATE_URL;
  delete env.HALUGRAPH_UPDATE_KEYS;
  delete env.XDG_DATA_HOME;
  return { world, home, hh, base, data, env };
}

export interface InstallOptions extends Omit<PayloadOptions, 'os'> {
  os?: KitOs;
  install?: Partial<InstallJson> & Record<string, unknown>;
  state?: Record<string, unknown> | null;
  /** Also write the stable files and (Linux) the entry and icons, as `install.sh` would. Default true. */
  stable?: boolean;
}

/** Install `release` into `w.base` as `install.sh` would (payload in `versions/<R>`, `current`, `install.json`, the stable files). */
export async function makeInstalled(w: TestWorld, o: InstallOptions): Promise<{ appDir: string; install: InstallJson }> {
  const appDir = path.join(w.base, 'versions', o.release);
  await writePayload(appDir, { ...o, os: o.os ?? 'linux' });
  await fsp.writeFile(path.join(w.base, CURRENT_FILE), `${o.release}\n`);
  const install: InstallJson = {
    schema: 1,
    source: 'https://halugraph.invalid',
    autoUpdate: true,
    installer: o.os === 'windows' ? 'setup.exe' : 'install.sh',
    home: w.hh,
    desktopIcon: true,
    ...(o.install as Partial<InstallJson>),
  };
  await fsp.writeFile(path.join(w.base, INSTALL_JSON), `${JSON.stringify(install, null, 2)}\n`);
  if (o.state) await fsp.writeFile(path.join(w.base, UPDATE_STATE_JSON), JSON.stringify(o.state));
  if (o.stable !== false) await installStable(w, appDir, o.os ?? 'linux');
  return { appDir, install };
}

/** The stable files of `appDir` in place, rendered as `install.sh` / the installer would. */
export async function installStable(w: TestWorld, appDir: string, os: KitOs): Promise<void> {
  const d = (rel: string) => path.join(appDir, 'desktop', rel);
  const values = installTimeValues(w.base, w.hh);
  const put = async (to: string, text: string, mode: number) => {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.writeFile(to, text);
    await fsp.chmod(to, mode);
  };
  if (os === 'windows') {
    await put(path.join(w.base, 'halugraph.exe'), await fsp.readFile(d('halugraph.exe'), 'utf8'), 0o644);
    await put(path.join(w.base, 'halugraph.ico'), await fsp.readFile(d('halugraph.ico'), 'utf8'), 0o644);
    await put(path.join(w.base, 'bin', 'halugraph.cmd'), await fsp.readFile(d('halugraph.cmd'), 'utf8'), 0o644);
    await put(path.join(w.base, 'bin', 'halugraph'), await fsp.readFile(d('halugraph'), 'utf8'), 0o644);
    return;
  }
  await put(path.join(w.base, 'halugraph'), renderTemplate(await fsp.readFile(d('halugraph'), 'utf8'), values), 0o755);
  await put(path.join(w.base, 'uninstall.sh'), renderTemplate(await fsp.readFile(d('uninstall.sh'), 'utf8'), values), 0o755);
  if (os === 'linux') {
    await put(path.join(w.data, 'applications', 'halugraph.desktop'), renderTemplate(await fsp.readFile(d('halugraph.desktop.in'), 'utf8'), values), 0o644);
    for (const icon of LINUX_ICONS) await put(path.join(w.data, 'icons', 'hicolor', ...icon.hicolor.split('/')), await fsp.readFile(d(icon.payload), 'utf8'), 0o644);
  }
}

// ---- snapshots --------------------------------------------------------------------------------------

/** Every path below `dir` → `<type> <mode> <sha256 of the bytes>` (lstat; links shown, never followed). */
export async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    const abs = path.join(dir, rel);
    const st = await fsp.lstat(abs);
    const mode = (st.mode & 0o7777).toString(8);
    if (st.isDirectory()) {
      out[rel || '.'] = `dir ${mode}`;
      for (const name of (await fsp.readdir(abs)).sort()) await walk(rel ? `${rel}/${name}` : name);
    } else if (st.isFile()) {
      out[rel] = `file ${mode} ${createHash('sha256').update(await fsp.readFile(abs)).digest('hex')}`;
    } else out[rel] = `other ${mode}`;
  };
  await walk('');
  return out;
}
