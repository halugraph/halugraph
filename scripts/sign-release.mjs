#!/usr/bin/env node
/**
 * `npm run sign-release` (spec §14.9, §14.11; installers): the owner signs a release's update manifest — **at a
 * terminal, never an agent**. The release key is an ed25519 key, encrypted with a generated passphrase that is
 * stored nowhere; this script reads the passphrase from `/dev/tty` with echo off and refuses to run without a terminal
 * (an agent's shell has none). No flag, file or environment variable carries the passphrase. Tests, integration runs
 * and wip builds sign with an unencrypted test key through `npm run package -- --signing-key <file>` instead.
 *
 *   npm run sign-release -- --new-key                   once: ~/.config/halugraph/release-signing.key (0600, refuses
 *                                                       to overwrite), the passphrase printed once on the terminal,
 *                                                       the public key, its key id and the line for releaseKeys.ts
 *   npm run sign-release [-- --dir <dir>]               sign dist/downloads/latest.json (every file checked again,
 *                                                       a test-key set refused: an archive's channel "test", or a
 *                                                       .sig by another key; the key must be in RELEASE_KEYS) →
 *                                                       latest.json.sig; keeps
 *                                                       ~/.config/halugraph/manifests/<seq>-<R>.json
 *   npm run sign-release -- --resign <R> --out <dir>    a desktop rollback: the kept manifest of <R> with a new seq,
 *                                                       signed, into an empty <dir> (putting it on ornio is the
 *                                                       owner's step, DEPLOY.md)
 *
 * Tests: scripts/sign-release.test.ts (a temp HOME; a pseudo-terminal from util-linux script).
 */
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes as nodeRandomBytes, sign, verify } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync } from 'node:fs';
import { chmod, mkdir, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import tty from 'node:tty';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = await import(pathToFileURL(join(REPO, 'scripts', 'package.mjs')).href);
const D = await pkg.importShared('src/shared/desktop.ts');
const { RELEASE_KEYS } = await pkg.importShared('src/shared/releaseKeys.ts');

export const USAGE = 'usage: npm run sign-release -- [--dir <dir>] | --new-key | --resign <R> --out <dir>';
/** The refusal without a terminal (spec §14.9). */
export const NO_TERMINAL = 'signing needs you at a terminal — agents never sign releases';

export class UsageError extends Error {}

/** Where the key and the kept manifests live: `$HOME/.config/halugraph/`. */
export function keyPaths(home = homedir()) {
  const dir = join(home, '.config', 'halugraph');
  return { dir, key: join(dir, 'release-signing.key'), manifests: join(dir, 'manifests') };
}

/** The CLI's flags. Throws `UsageError`. */
export function parseSignArgs(argv) {
  const o = {};
  const value = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--new-key') o.newKey = true;
    else if (a === '--dir') o.dir = resolve(value(i++, a));
    else if (a === '--resign') o.release = value(i++, a);
    else if (a === '--out') o.out = resolve(value(i++, a));
    else throw new UsageError(`unknown option ${a}`);
  }
  if (o.newKey) {
    if (o.dir || o.release || o.out) throw new UsageError('--new-key takes no other option');
    return { mode: 'new-key' };
  }
  if (o.release !== undefined) {
    if (!D.RELEASE_NAME_RE.test(o.release)) throw new UsageError(`--resign ${JSON.stringify(o.release)} is not a release name`);
    if (!o.out) throw new UsageError('--resign needs --out <dir>');
    if (o.dir) throw new UsageError('--resign takes no --dir');
    return { mode: 'resign', release: o.release, out: o.out };
  }
  if (o.out) throw new UsageError('--out goes with --resign');
  return { mode: 'sign', dir: o.dir ?? join(REPO, 'dist', 'downloads') };
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** A passphrase of 26 base32 characters (130 bits) from `randomBytes` (default `crypto.randomBytes`). */
export function newPassphrase(randomBytes = nodeRandomBytes) {
  const bytes = randomBytes(17);
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      out += BASE32[(acc >> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}

const rawPublicKey = (key) => Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url');

/**
 * Make the release key (`--new-key`): an ed25519 key written as an encrypted PKCS#8 PEM (aes-256-cbc, `passphrase`)
 * to `keyPaths(home).key`, mode 0600, never over an existing file. Returns its id, public key and releaseKeys.ts line.
 */
export async function writeNewKey({ home, passphrase }) {
  const { dir, key: file } = keyPaths(home);
  if (existsSync(file)) throw new Error(`${file} already exists — it is not overwritten (one release key; to rotate keys see spec §14.11)`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase });
  const handle = await open(file, 'wx', 0o600);
  try {
    await handle.writeFile(pem);
  } finally {
    await handle.close();
  }
  await chmod(file, 0o600);
  const raw = rawPublicKey(privateKey);
  const keyId = D.keyIdOf(raw);
  const publicKey = raw.toString('base64');
  return { file, keyId, publicKey, releaseKeysLine: `  { id: '${keyId}', publicKey: '${publicKey}' },` };
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * `desktop/release.json` of a payload archive (`tar -xzOf <file> desktop/release.json`: the build machine's tar, as
 * `npm run package` uses it), shape-checked; throws naming the archive.
 */
function archiveRelease(file, name) {
  const r = spawnSync('tar', ['-xzOf', file, 'desktop/release.json'], { encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 120_000 });
  let rel = null;
  try {
    rel = r.status === 0 ? D.parseReleaseJson(JSON.parse(r.stdout)) : null;
  } catch {
    rel = null;
  }
  if (!rel) throw new Error(`${name} holds no readable desktop/release.json — run npm run package again`);
  return rel;
}

/**
 * `latest.json` of `dir` and its files, checked again: `{bytes, manifest}`. A test set is refused (S-SEC-3): an archive
 * whose `desktop/release.json` says `channel: "test"` (copies installed from it would honour `HALUGRAPH_UPDATE_URL` /
 * `_KEYS`), or a `latest.json.sig` already made with a key that is not a release key.
 */
async function checkedDownloads(dir, releaseKeys) {
  const file = join(dir, 'latest.json');
  let bytes;
  try {
    if (!lstatSync(file).isFile()) throw new Error('not a regular file');
    bytes = await readFile(file);
  } catch (err) {
    throw new Error(`${file} cannot be read (${err.message}) — run npm run package first`);
  }
  const parsed = D.parseManifest(bytes, { need: D.PACKAGE_KINDS });
  if (!parsed.ok) throw new Error(`${file}: ${parsed.error}`);
  for (const f of parsed.manifest.files) {
    const path = join(dir, f.name);
    let data;
    try {
      if (!lstatSync(path).isFile()) throw new Error('not a regular file');
      data = await readFile(path);
    } catch {
      throw new Error(`${f.name} is missing in ${dir} — run npm run package again`);
    }
    if (data.length !== f.size) throw new Error(`${f.name}: ${data.length} bytes, the manifest says ${f.size} — run npm run package again`);
    if (sha256(data) !== f.sha256) throw new Error(`${f.name}: its SHA-256 differs from the manifest's — run npm run package again`);
    if (f.name.endsWith('.tar.gz')) {
      const rel = archiveRelease(path, f.name);
      if (rel.release !== parsed.manifest.release) throw new Error(`${f.name}: its desktop/release.json names ${rel.release}, not ${parsed.manifest.release} — run npm run package again`);
      if (rel.channel === 'test') throw new Error(`${f.name} was packaged with a test key (its desktop/release.json says channel "test") — run npm run package again without --signing-key`);
    }
  }
  const sigFile = join(dir, 'latest.json.sig');
  if (existsSync(sigFile)) {
    const sig = D.parseSignatureLine(await readFile(sigFile, 'utf8').catch(() => ''));
    if (sig.ok && !releaseKeys.some((k) => k.id === sig.keyId))
      throw new Error(`latest.json.sig is signed with ${sig.keyId}, which is not a release key — this is a test set: run npm run package again without --signing-key`);
  }
  return { bytes, manifest: parsed.manifest };
}

/** The release key, opened with the passphrase; its id must be one of `releaseKeys`. */
async function openKey(home, passphrase, releaseKeys) {
  const { key: file } = keyPaths(home);
  if (!existsSync(file)) throw new Error(`no release key at ${file} — make it once with npm run sign-release -- --new-key`);
  const pem = await readFile(file, 'utf8');
  const secret = await passphrase(file);
  let key;
  try {
    key = createPrivateKey({ key: pem, format: 'pem', passphrase: secret });
  } catch {
    throw new Error(`the passphrase does not open ${file}`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${file} is not an ed25519 key`);
  const keyId = D.keyIdOf(rawPublicKey(key));
  if (!releaseKeys.some((k) => k.id === keyId))
    throw new Error(
      `the key ${keyId} is not in src/shared/releaseKeys.ts (RELEASE_KEYS): installed copies would refuse this signature — add the line --new-key printed, then build and package again`,
    );
  return { key, keyId };
}

async function writeAtomic(file, data, mode = 0o644) {
  const temp = `${file}.tmp-${process.pid}`;
  await writeFile(temp, data, { mode });
  await rename(temp, file);
}

function signLine(key, keyId, bytes) {
  const signature = sign(null, bytes, key);
  if (!verify(null, bytes, createPublicKey(key), signature)) throw new Error('the signature does not verify');
  return D.formatSignatureLine(keyId, signature);
}

async function keep(home, manifest, bytes) {
  const { manifests } = keyPaths(home);
  await mkdir(manifests, { recursive: true, mode: 0o700 });
  const file = join(manifests, `${manifest.seq}-${manifest.release}.json`);
  await writeAtomic(file, bytes);
  return file;
}

/**
 * Sign `<dir>/latest.json` (spec §14.9): every file checked again, then the passphrase (`passphrase(keyFile)`), the
 * key's id in `releaseKeys`, `latest.json.sig` written, and the manifest kept. Resolves `{keyId, release, seq, kept}`.
 */
export async function signRelease({ dir, home = homedir(), passphrase, releaseKeys = RELEASE_KEYS }) {
  const { bytes, manifest } = await checkedDownloads(dir, releaseKeys);
  const { key, keyId } = await openKey(home, passphrase, releaseKeys);
  await writeAtomic(join(dir, 'latest.json.sig'), signLine(key, keyId, bytes));
  const kept = await keep(home, manifest, bytes);
  return { keyId, release: manifest.release, seq: manifest.seq, kept };
}

/**
 * `--resign <R> --out <dir>` (spec §14.9): the kept manifest of `release` (its highest seq) with a new seq — now in
 * seconds, and above every kept manifest's — signed into the empty `out`. Resolves `{seq, keyId}`.
 */
export async function resign({ release, out, home = homedir(), passphrase, releaseKeys = RELEASE_KEYS, now = Date.now() }) {
  const { manifests } = keyPaths(home);
  let names = [];
  try {
    names = await readdir(manifests);
  } catch {
    // none kept
  }
  const kept = names.map((n) => /^(\d+)-(.+)\.json$/.exec(n)).filter(Boolean).map((m) => ({ seq: Number(m[1]), release: m[2], file: join(manifests, m[0]) }));
  const mine = kept.filter((k) => k.release === release).sort((a, b) => b.seq - a.seq)[0];
  if (!mine) throw new Error(`no kept manifest of ${release} in ${manifests} — only a release signed on this machine can be re-signed`);
  let outNames = [];
  try {
    outNames = await readdir(out);
  } catch {
    // made below
  }
  if (outNames.length) throw new Error(`${out} is not empty — --resign writes into an empty folder`);
  const parsed = D.parseManifest(await readFile(mine.file), { need: D.PACKAGE_KINDS });
  if (!parsed.ok) throw new Error(`${mine.file}: ${parsed.error}`);
  const seq = Math.max(Math.floor(now / 1000), ...kept.map((k) => k.seq + 1));
  const manifest = { ...parsed.manifest, seq };
  const bytes = Buffer.from(pkg.manifestText(manifest), 'utf8');
  const { key, keyId } = await openKey(home, passphrase, releaseKeys);
  await mkdir(out, { recursive: true });
  await writeAtomic(join(out, 'latest.json'), bytes);
  await writeAtomic(join(out, 'latest.json.sig'), signLine(key, keyId, bytes));
  await keep(home, manifest, bytes);
  return { seq, keyId };
}

// ---------------------------------------------------------------------------------------------------
// The terminal
// ---------------------------------------------------------------------------------------------------

/** The controlling terminal (`/dev/tty`), or null when there is none (an agent's shell, a service, Windows). */
function openTerminal() {
  if (process.platform === 'win32') return null;
  let rfd;
  let wfd;
  try {
    rfd = openSync('/dev/tty', 'r');
    wfd = openSync('/dev/tty', 'w');
    if (!tty.isatty(rfd)) throw new Error('not a terminal');
  } catch {
    for (const fd of [rfd, wfd]) if (fd !== undefined) closeSync(fd);
    return null;
  }
  const input = new tty.ReadStream(rfd);
  const output = new tty.WriteStream(wfd);
  return {
    write: (text) => new Promise((resolvePromise) => output.write(text, () => resolvePromise())),
    /** A line typed without echo (raw mode: Enter ends it, Backspace deletes, Ctrl+C / Ctrl+D cancel). */
    readHidden: (prompt) =>
      new Promise((resolvePromise, reject) => {
        let typed = '';
        const finish = (err) => {
          input.setRawMode(false);
          input.pause();
          input.removeListener('data', onData);
          output.write('\n', () => (err ? reject(err) : resolvePromise(typed)));
        };
        const onData = (chunk) => {
          for (const ch of chunk.toString('utf8')) {
            if (ch === '\r' || ch === '\n') return finish(null);
            if (ch === '\u0003' || (ch === '\u0004' && typed === '')) return finish(new Error('cancelled'));
            if (ch === '\u007f' || ch === '\b') typed = typed.slice(0, -1);
            else if (ch >= ' ') typed += ch;
          }
        };
        input.setRawMode(true); // before the prompt: whoever answers it at once is not echoed either
        output.write(prompt);
        input.on('data', onData);
        input.resume();
      }),
    close: () => {
      input.destroy();
      output.destroy();
    },
  };
}

async function main(argv) {
  let args;
  try {
    args = parseSignArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`sign-release: ${err.message}\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  const terminal = openTerminal();
  if (!terminal) {
    console.error(`sign-release: ${NO_TERMINAL}`);
    return 1;
  }
  try {
    const passphrase = (file) => terminal.readHidden(`passphrase for ${file}: `);
    if (args.mode === 'new-key') {
      const secret = newPassphrase();
      const r = await writeNewKey({ home: homedir(), passphrase: secret });
      await terminal.write(
        [
          `sign-release: wrote ${r.file} (encrypted, mode 0600). Back it up offline.`,
          `passphrase: ${secret}`,
          '  keep it in your password manager; it is stored nowhere and shown only this once',
          `public key: ${r.publicKey}`,
          `key id: ${r.keyId}`,
          'add this line to RELEASE_KEYS in src/shared/releaseKeys.ts:',
          r.releaseKeysLine,
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (args.mode === 'sign') {
      const r = await signRelease({ dir: args.dir, passphrase });
      await terminal.write(`sign-release: signed ${r.release} seq ${r.seq} with the key ${r.keyId}: ${join(args.dir, 'latest.json.sig')} (kept: ${r.kept})\n`);
      return 0;
    }
    const r = await resign({ release: args.release, out: args.out, passphrase });
    await terminal.write(
      `sign-release: re-signed ${args.release} as seq ${r.seq} with the key ${r.keyId} into ${args.out} — put latest.json and latest.json.sig into that release's dist/downloads/ on ornio (DEPLOY.md, an owner step)\n`,
    );
    return 0;
  } catch (err) {
    console.error(`sign-release: ${err.message}`);
    return 1;
  } finally {
    terminal.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`sign-release: ${err?.stack ?? err}`);
      process.exit(1);
    },
  );
}
