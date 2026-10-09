/**
 * *(installers, spec §13.14 Downloads, §14.8)* The desktop packages the gateway serves: `readDownloads(dir, {keys,
 * release?})` reads `<downloads_dir>/` **once at start** and accepts it only as a whole, in this order:
 * 1. the folder exists (`missing` otherwise: doctor warns, the gateway runs without downloads);
 * 2. `latest.json` (≤ 64 KiB) and `latest.json.sig` (≤ 1 KiB) are regular files — `lstat`, then opened with
 *    `O_NOFOLLOW` and checked again on the open file (a link is never followed);
 * 3. the signature line parses, its key id is one of `keys` (else `signed with an unknown key <id>`, the updater's
 *    words), and the ed25519 signature verifies over the manifest's exact bytes;
 * 4. `parseManifest` accepts it and it names all five kinds (unknown keys and kinds are ignored: signed bytes);
 * 5. with `release` (the default folder only): the manifest is this release's;
 * 6. every file it names is a regular file in the folder of exactly its size and SHA-256 — read into memory.
 * A refusal is a reason (`gateway: no downloads (<reason>)`); nothing is ever served from a refused folder.
 *
 * `trustedDownloadKeys`: `RELEASE_KEYS`, plus `HALUGRAPH_UPDATE_KEYS` (test keys) only when running from the sources
 * or with `insecure_dev` — a bundled production gateway trusts `RELEASE_KEYS` alone. `defaultDownloadsDir`:
 * `<app>/dist/downloads` from the bundle (ornio: the release's own folder), none from the sources.
 *
 * The pages' views (`downloadsView`: the landing page, `/_/download`; `downloadsBlock`: the dashboard and admin pages'
 * data block) and `halugraph-cloud downloads --check <dir> [--release <R>]` (`runDownloads`, which `release.sh` runs
 * from the candidate release before anything is switched) use the same reader.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DESKTOP_TEXT,
  DOWNLOAD_PAGE_PATH,
  ed25519PublicKeyJwk,
  fillText,
  formatSize,
  INSTALL_SH_PATH,
  MACOS_PREVIEW,
  MANIFEST_MAX_BYTES,
  manifestFilePath,
  PACKAGE_KINDS,
  parseManifest,
  parseSignatureLine,
  parseUpdateKeys,
  SIGNATURE_MAX_BYTES,
  type DownloadsBlock,
  type Manifest,
  type ManifestFile,
  type ReleaseKey,
} from '../../shared/desktop';
import { RELEASE_KEYS } from '../../shared/releaseKeys';
import { runningFromSource } from '../entry';
import type { DownloadsView } from './pages';

export const MANIFEST_FILE = 'latest.json';
export const SIGNATURE_FILE = 'latest.json.sig';

/** A file of the set, with its bytes and the path the gateway serves it at. */
export interface DownloadFile extends ManifestFile {
  bytes: Buffer;
  /** `/_/dl/<16 hex>/<name>`, or `/install.sh` for the script. */
  path: string;
}

/** An accepted downloads folder, in memory. */
export interface Downloads {
  manifest: Manifest;
  manifestBytes: Buffer;
  signatureBytes: Buffer;
  /** The key that signed it. */
  keyId: string;
  /** The five files, in the manifest's order. */
  files: DownloadFile[];
}

export type DownloadsResult = { ok: true; downloads: Downloads } | { ok: false; reason: string; missing?: true };

/** `<app>/dist/downloads` when the gateway runs from the bundle; none from the sources. */
export function defaultDownloadsDir(appRoot: string, fromSource: boolean): string | null {
  return fromSource ? null : path.join(appRoot, 'dist', 'downloads');
}

/**
 * Where the gateway reads its downloads (spec §13.14 Downloads: Source): `given` (`--downloads-dir`; no release check —
 * development and tests run as `<version>-dev`), null (none), or by default `defaultDownloadsDir` — and then the
 * manifest must be this release (`version`).
 */
export function downloadsSource(o: { given: string | null | undefined; appRoot: string; fromSource: boolean; version: string }): { dir: string | null; release?: string } {
  if (o.given !== undefined) return { dir: o.given };
  const dir = defaultDownloadsDir(o.appRoot, o.fromSource);
  return dir === null ? { dir } : { dir, release: o.version };
}

/**
 * The keys a reader trusts (spec §13.14 Downloads): `RELEASE_KEYS`, and the test keys of `HALUGRAPH_UPDATE_KEYS` only
 * from the sources or with `insecure_dev`. A malformed variable adds nothing (`problem` says so, for the log).
 */
export function trustedDownloadKeys(o: { fromSource: boolean; insecureDev: boolean; env: Readonly<Record<string, string | undefined>> }): { keys: ReleaseKey[]; problem?: string } {
  if (!o.fromSource && !o.insecureDev) return { keys: [...RELEASE_KEYS] };
  const extra = parseUpdateKeys(o.env.HALUGRAPH_UPDATE_KEYS);
  if (extra === null) return { keys: [...RELEASE_KEYS], problem: 'HALUGRAPH_UPDATE_KEYS is not a list of base64 ed25519 public keys — ignored' };
  return { keys: [...RELEASE_KEYS, ...extra] };
}

/** Where the gateway serves a file of the set: `/install.sh` for the script, else `/_/dl/<16 hex>/<name>`. */
export function downloadPath(f: Pick<ManifestFile, 'kind' | 'name' | 'sha256'>): string {
  return f.kind === 'install-sh' ? INSTALL_SH_PATH : manifestFilePath(f);
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

type Read = { ok: true; bytes: Buffer } | { ok: false; reason: string };

/**
 * At most `max` bytes of the regular file `name` in `dir` (`tooLarge` past it): lstat, then opened `O_NOFOLLOW |
 * O_NONBLOCK` (a link swapped in is not followed, a FIFO is not waited on) and checked again on the open file.
 */
async function readRegular(dir: string, name: string, max: number, tooLarge: (size: number) => string): Promise<Read> {
  const file = path.join(dir, name);
  let st: fs.Stats;
  try {
    st = await fsp.lstat(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ENOENT' ? `${name} is missing` : `${name} cannot be read (${code ?? (e as Error).message})` };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: `${name} is a symbolic link` };
  if (!st.isFile()) return { ok: false, reason: `${name} is not a regular file` };
  if (st.size > max) return { ok: false, reason: tooLarge(st.size) };
  try {
    const h = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const fst = await h.stat();
      if (!fst.isFile()) return { ok: false, reason: `${name} is not a regular file` };
      if (fst.size > max) return { ok: false, reason: tooLarge(fst.size) };
      const buf = Buffer.alloc(Math.min(fst.size, max) + 1);
      let got = 0;
      for (;;) {
        const { bytesRead } = await h.read(buf, got, buf.length - got, got);
        if (bytesRead === 0) break;
        got += bytesRead;
        if (got === buf.length) break;
      }
      if (got > max) return { ok: false, reason: tooLarge(got) };
      return { ok: true, bytes: buf.subarray(0, got) };
    } finally {
      await h.close();
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === 'ELOOP' ? `${name} is a symbolic link` : `${name} cannot be read (${code ?? (e as Error).message})` };
  }
}

/** Whether `signature` by `key` verifies over `bytes` (never throws: a malformed key does not verify). */
function verifies(bytes: Buffer, signature: Uint8Array, key: ReleaseKey): boolean {
  try {
    return verify(null, bytes, createPublicKey({ key: ed25519PublicKeyJwk(key.publicKey), format: 'jwk' }), signature);
  } catch {
    return false;
  }
}

/** Read and check a downloads folder (see the module header). Never throws. */
export async function readDownloads(dir: string, o: { keys: readonly ReleaseKey[]; release?: string }): Promise<DownloadsResult> {
  const refuse = (reason: string): DownloadsResult => ({ ok: false, reason });
  try {
    let st: fs.Stats;
    try {
      st = await fsp.stat(dir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, missing: true, reason: `the folder ${dir} does not exist` };
      return refuse(`the folder ${dir} cannot be read (${code ?? (e as Error).message})`);
    }
    if (!st.isDirectory()) return refuse(`${dir} is not a folder`);

    const manifestRead = await readRegular(dir, MANIFEST_FILE, MANIFEST_MAX_BYTES, () => `${MANIFEST_FILE} is larger than 64 KiB`);
    if (!manifestRead.ok) return refuse(manifestRead.reason);
    const sigRead = await readRegular(dir, SIGNATURE_FILE, SIGNATURE_MAX_BYTES, () => `${SIGNATURE_FILE} is larger than 1 KiB`);
    if (!sigRead.ok) return refuse(sigRead.reason.endsWith(' is missing') ? `${SIGNATURE_FILE} is missing (the manifest is not signed: npm run sign-release)` : sigRead.reason);

    const sig = parseSignatureLine(sigRead.bytes.toString('utf8'));
    if (!sig.ok) return refuse(`${SIGNATURE_FILE}: ${sig.error}`);
    const key = o.keys.find((k) => k.id === sig.keyId);
    if (!key) return refuse(fillText(DESKTOP_TEXT.updateUnknownKey, { id: sig.keyId }));
    if (!verifies(manifestRead.bytes, sig.signature, key)) return refuse(`the signature of ${MANIFEST_FILE} does not verify (key ${key.id})`);

    const parsed = parseManifest(new Uint8Array(manifestRead.bytes), { need: PACKAGE_KINDS });
    if (!parsed.ok) return refuse(`${MANIFEST_FILE}: ${parsed.error}`);
    const manifest = parsed.manifest;
    if (o.release !== undefined && manifest.release !== o.release) return refuse(`the manifest is for ${manifest.release}, not for this release ${o.release}`);

    const files: DownloadFile[] = [];
    for (const f of manifest.files) {
      const read = await readRegular(dir, f.name, f.size, (size) => `${f.name} has ${size} bytes, the manifest says ${f.size}`);
      if (!read.ok) return refuse(read.reason);
      if (read.bytes.length !== f.size) return refuse(`${f.name} has ${read.bytes.length} bytes, the manifest says ${f.size}`);
      if (createHash('sha256').update(read.bytes).digest('hex') !== f.sha256) return refuse(`${f.name} does not match its SHA-256 in the manifest`);
      files.push({ ...f, bytes: read.bytes, path: downloadPath(f) });
    }
    return { ok: true, downloads: { manifest, manifestBytes: manifestRead.bytes, signatureBytes: sigRead.bytes, keyId: key.id, files } };
  } catch (e) {
    return refuse(`the downloads cannot be read (${(e as Error)?.message ?? String(e)})`);
  }
}

/** `<P>` without a trailing slash. */
const originOf = (publicUrl: string) => publicUrl.replace(/\/+$/, '');

/** What the landing page and `/_/download` show of an accepted set (`pages.ts`). */
export function downloadsView(d: Downloads, publicUrl: string, macosPreview: boolean = MACOS_PREVIEW): DownloadsView {
  const setup = d.files.find((f) => f.kind === 'windows-setup')!;
  return {
    release: d.manifest.release,
    windows: { href: setup.path, size: setup.size },
    installSh: `${originOf(publicUrl)}${INSTALL_SH_PATH}`,
    macosPreview,
    files: d.files.map((f) => ({ name: f.name, href: f.path, size: f.size, sha256: f.sha256, kind: f.kind })),
  };
}

/** The dashboard and admin pages' data block (spec §13.14 The sign-in page): the spec's keys, in its order. */
export function downloadsBlock(d: Downloads, publicUrl: string, macosPreview: boolean = MACOS_PREVIEW): DownloadsBlock {
  const setup = d.files.find((f) => f.kind === 'windows-setup')!;
  return { windows: { href: setup.path, size: setup.size }, installSh: `${originOf(publicUrl)}${INSTALL_SH_PATH}`, all: DOWNLOAD_PAGE_PATH, macosPreview };
}

/** `downloads: ok — <R>, seq <n>, key <id>, <name> <size>, …` or `downloads: refused — <reason>`. */
export function downloadsCheckLine(r: DownloadsResult): string {
  if (!r.ok) return `downloads: refused — ${r.reason}`;
  const d = r.downloads;
  return `downloads: ok — ${d.manifest.release}, seq ${d.manifest.seq}, key ${d.keyId}, ${d.files.map((f) => `${f.name} ${formatSize(f.size)}`).join(', ')}`;
}

const USAGE = [
  'usage: halugraph-cloud downloads --check <dir> [--release <R>]',
  '',
  'Reads <dir> (a dist/downloads/ folder: the desktop packages, install.sh and the signed latest.json) exactly as the',
  "gateway would (spec §13.14 Downloads): the signature by a trusted key, the manifest, every file's size and SHA-256;",
  'with --release, the manifest must be that release. Prints "downloads: ok — …" (exit 0) or "downloads: refused — <reason>"',
  '(exit 1). release.sh runs it from the candidate release before anything is switched.',
].join('\n');

export interface RunDownloadsOptions {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** The trusted keys (tests); default `trustedDownloadKeys` of this process (no cloud.yaml: never `insecure_dev`). */
  keys?: readonly ReleaseKey[];
}

/** `halugraph-cloud downloads --check <dir> [--release <R>]` → the exit code (0 ok, 1 refused, 2 usage). */
export async function runDownloads(argv: string[], o: RunDownloadsOptions = {}): Promise<number> {
  const out = o.stdout ?? ((l: string) => console.log(l));
  const err = o.stderr ?? ((l: string) => console.error(l));
  let dir: string | null = null;
  let release: string | undefined;
  const usage = (problem: string) => {
    err(`halugraph-cloud downloads: ${problem}`);
    err(USAGE);
    return 2;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      out(USAGE);
      return 0;
    }
    if (a === '--check' || a === '--release') {
      const v = argv[++i];
      if (v === undefined || v === '') return usage(`${a} wants a value`);
      if (a === '--check') dir = v;
      else release = v;
      continue;
    }
    return usage(`unknown argument ${JSON.stringify(a)}`);
  }
  if (dir === null) return usage('--check <dir> is required');
  let keys = o.keys;
  if (!keys) {
    const trusted = trustedDownloadKeys({ fromSource: runningFromSource(), insecureDev: false, env: process.env });
    if (trusted.problem) err(`halugraph-cloud downloads: ${trusted.problem}`);
    keys = trusted.keys;
  }
  const r = await readDownloads(path.resolve(dir), { keys, ...(release !== undefined ? { release } : {}) });
  out(downloadsCheckLine(r.ok ? r : { ok: false, reason: r.reason }));
  return r.ok ? 0 : 1;
}
