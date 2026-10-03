/**
 * `npm run sign-release` (scripts/sign-release.mjs; spec §14.9, §14.11; installers WP8). The owner signs at a
 * terminal; agents never do, and these tests never touch the real key: every run gets a temp `HOME` (the key file is
 * `$HOME/.config/halugraph/release-signing.key`), and a guard checks that the real one is as it was. The terminal is a
 * pseudo-terminal from util-linux `script` (skipped, named, when it is missing); "no terminal" is a child in a new
 * session (setsid), which has no controlling terminal. Key ids that the CLI checks against `RELEASE_KEYS` (empty until
 * the owner's step S4) reach the refusal; the signing itself runs through the API with test keys passed in.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeRng } from '../src/shared/testHelpers';
import { keyIdOf, parseManifest, parseSignatureLine, shQuote, type Manifest } from '../src/shared/desktop';
import { spawnNodeWatched } from '../src/server/testSpawn';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'scripts', 'sign-release.mjs');
const PACKAGE = path.join(REPO, 'scripts', 'package.mjs');
const REFUSAL = 'signing needs you at a terminal — agents never sign releases';

interface Key {
  id: string;
  publicKey: string;
}
interface SignModule {
  NO_TERMINAL: string;
  keyPaths(home: string): { dir: string; key: string; manifests: string };
  newPassphrase(randomBytes?: (n: number) => Buffer): string;
  writeNewKey(o: { home: string; passphrase: string }): Promise<{ keyId: string; publicKey: string; releaseKeysLine: string; file: string }>;
  signRelease(o: { dir: string; home: string; passphrase: () => Promise<string>; releaseKeys: readonly Key[] }): Promise<{ keyId: string; release: string; seq: number; kept: string }>;
  resign(o: { release: string; out: string; home: string; passphrase: () => Promise<string>; releaseKeys: readonly Key[]; now: number }): Promise<{ seq: number; keyId: string }>;
  parseSignArgs(argv: string[]): { mode: 'new-key' | 'sign' | 'resign'; dir?: string; release?: string; out?: string };
}
const load = async () => (await import(pathToFileURL(SCRIPT).href)) as SignModule;
interface PackageModule {
  manifestText(m: Omit<Manifest, 'schema'>): string;
}
const loadPackage = async () => (await import(pathToFileURL(PACKAGE).href)) as PackageModule;

const SCRIPT_TOOL = spawnSync('script', ['--version'], { encoding: 'utf8' }).status === 0 && process.platform !== 'win32';
const ptySkip = SCRIPT_TOOL ? '' : ' — skipped: util-linux script (a pseudo-terminal) is not available here';

// ---- the real key stays as it was -------------------------------------------------------------------------------

const REAL_KEY = path.join(os.homedir(), '.config', 'halugraph', 'release-signing.key');
const realKeyState = () => {
  try {
    const st = fs.statSync(REAL_KEY);
    return `${st.size}:${st.mtimeMs}:${st.mode}`;
  } catch {
    return 'absent';
  }
};
const REAL_BEFORE = realKeyState();
const tmpDirs: string[] = [];
afterAll(async () => {
  for (const d of tmpDirs) await fsp.rm(d, { recursive: true, force: true });
  expect(realKeyState(), `${REAL_KEY} must never be touched by a test`).toBe(REAL_BEFORE);
});
async function tmp(prefix = 'hlg-sign-'): Promise<string> {
  const d = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

/** A temp HOME (never the real one). */
async function home(): Promise<string> {
  const h = path.join(await tmp('hlg-sign-home-'), 'home ü');
  await fsp.mkdir(h, { recursive: true });
  expect(path.resolve(h)).not.toBe(path.resolve(os.homedir()));
  return h;
}

/**
 * A downloads folder (five small files, the manifest) as `npm run package` writes it: the three archives are real
 * `.tar.gz` files holding `desktop/release.json` (`channel`: `release` unless a test set is wanted).
 */
async function downloads(o: { release?: string; seq?: number; channel?: 'release' | 'test'; channelOf?: Partial<Record<string, 'release' | 'test'>> } = {}): Promise<{ dir: string; manifest: string }> {
  const { manifestText } = await loadPackage();
  const dir = path.join(await tmp('hlg-sign-dl-'), 'downloads');
  await fsp.mkdir(dir, { recursive: true });
  const release = o.release ?? '0.1.0-abc1234';
  const seq = o.seq ?? 1791012345;
  const files = (['windows-setup', 'windows', 'macos', 'linux', 'install-sh'] as const).map((kind) => {
    const name = kind === 'install-sh' ? 'install.sh' : `halugraph-${release}-${kind}.${kind === 'windows-setup' ? 'exe' : 'tar.gz'}`;
    let data = Buffer.from(`${kind} of ${release}\n`);
    if (name.endsWith('.tar.gz')) {
      const stage = path.join(dir, `.stage-${kind}`);
      fs.mkdirSync(path.join(stage, 'desktop'), { recursive: true });
      fs.writeFileSync(path.join(stage, 'desktop', 'release.json'), `${JSON.stringify({ release, seq, channel: o.channelOf?.[kind] ?? o.channel ?? 'release' }, null, 2)}\n`);
      const r = spawnSync('tar', ['-czf', path.join(dir, name), 'desktop'], { cwd: stage, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      fs.rmSync(stage, { recursive: true });
      data = fs.readFileSync(path.join(dir, name));
    } else fs.writeFileSync(path.join(dir, name), data);
    return { kind, name, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
  });
  const manifest = manifestText({ seq, release, version: release.split('-')[0], commit: release.split('-')[1], node: 22, files });
  fs.writeFileSync(path.join(dir, 'latest.json'), manifest);
  return { dir, manifest };
}

function verifies(manifest: Buffer, sigText: string, publicKey: string): boolean {
  const sig = parseSignatureLine(sigText);
  if (!sig.ok) return false;
  const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKey, 'base64').toString('base64url') }, format: 'jwk' });
  return sig.keyId === keyIdOf(publicKey) && crypto.verify(null, manifest, pub, Buffer.from(sig.signature));
}

// ---- running the CLI ---------------------------------------------------------------------------------------------

interface Run {
  code: number | null;
  out: string;
  err: string;
}

/** The CLI with no controlling terminal (a new session) — what an agent's shell is. */
async function runWithoutTerminal(args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  const child = spawnNodeWatched([SCRIPT, ...args], { env, detached: true, cwd: REPO });
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (err += d));
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  return { code, out, err };
}

/**
 * The CLI at a pseudo-terminal (`script -qefc`): each answer is typed after its prompt appeared (by order, not
 * time). Output of the terminal is `out` (the program's stdout and its /dev/tty writes are the same stream there).
 */
async function runAtTerminal(args: string[], env: NodeJS.ProcessEnv, answers: { after: RegExp; type: string }[] = []): Promise<Run> {
  const cmd = [process.execPath, SCRIPT, ...args].map(shQuote).join(' ');
  const child = spawn('script', ['-qefc', cmd, '/dev/null'], { env: { ...env, SHELL: '/bin/sh' }, cwd: REPO, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let next = 0;
  let typedAt = 0;
  child.stdout.on('data', (d) => {
    out += d;
    while (next < answers.length && answers[next].after.test(out.slice(typedAt))) {
      typedAt = out.length;
      child.stdin.write(`${answers[next].type}\r`);
      next++;
    }
  });
  child.stderr.on('data', (d) => (err += d));
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  clearTimeout(timer);
  child.stdin.end();
  return { code, out: out.replace(/\r\n/g, '\n'), err };
}

const testEnv = (h: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: h, LANG: 'C.UTF-8', HALUGRAPH_NO_UPDATE: '1' });

// ---- tests ---------------------------------------------------------------------------------------------------------

describe('scripts/sign-release.mjs — arguments', () => {
  it('parses --new-key, the default (--dir) and --resign <R> --out <dir>; refuses the rest', async () => {
    const { parseSignArgs } = await load();
    expect(parseSignArgs(['--new-key'])).toEqual({ mode: 'new-key' });
    expect(parseSignArgs([])).toEqual({ mode: 'sign', dir: path.join(REPO, 'dist', 'downloads') });
    expect(parseSignArgs(['--dir', 'x'])).toEqual({ mode: 'sign', dir: path.resolve('x') });
    expect(parseSignArgs(['--resign', '0.1.0-abc1234', '--out', 'o'])).toEqual({ mode: 'resign', release: '0.1.0-abc1234', out: path.resolve('o') });
    expect(() => parseSignArgs(['--resign', '0.1.0-abc1234'])).toThrow(/--resign needs --out/);
    expect(() => parseSignArgs(['--resign', '../x', '--out', 'o'])).toThrow(/release name/);
    expect(() => parseSignArgs(['--new-key', '--dir', 'x'])).toThrow(/--new-key/);
    expect(() => parseSignArgs(['--passphrase', 'x'])).toThrow(/unknown option --passphrase/);
  });

  it('no flag, file or environment variable carries the passphrase', () => {
    const text = fs.readFileSync(SCRIPT, 'utf8');
    expect(text).not.toMatch(/process\.env\.[A-Z_]*PASS/i);
    expect(text).not.toMatch(/--passphrase/);
  });
});

describe('scripts/sign-release.mjs — the key (API)', () => {
  it('newPassphrase: 26 base32 characters (130 bits) from the random bytes', async () => {
    const { newPassphrase } = await load();
    const rng = makeRng(42);
    const bytes = (n: number) => Buffer.from(Array.from({ length: n }, () => rng.int(256)));
    const a = newPassphrase(bytes);
    expect(a, 'seed 42').toMatch(/^[A-Z2-7]{26}$/);
    expect(newPassphrase()).toMatch(/^[A-Z2-7]{26}$/);
    expect(newPassphrase()).not.toBe(newPassphrase());
    expect(newPassphrase(() => Buffer.alloc(17, 0))).toBe('A'.repeat(26));
    expect(newPassphrase(() => Buffer.alloc(17, 255))).toBe('7'.repeat(26));
  });

  it('writeNewKey: an encrypted PKCS#8 PEM (aes-256-cbc), mode 0600, in $HOME/.config/halugraph; the passphrase opens it; never overwritten', async () => {
    const { writeNewKey, keyPaths } = await load();
    const h = await home();
    const r = await writeNewKey({ home: h, passphrase: 'CORRECTHORSEBATTERYSTAPLE7' });
    expect(r.file).toBe(keyPaths(h).key);
    expect(r.file).toBe(path.join(h, '.config', 'halugraph', 'release-signing.key'));
    const pem = fs.readFileSync(r.file, 'utf8');
    expect(pem).toMatch(/^-----BEGIN ENCRYPTED PRIVATE KEY-----\n/);
    if (process.platform !== 'win32') expect(fs.statSync(r.file).mode & 0o777).toBe(0o600);
    expect(() => crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: 'wrong' })).toThrow();
    const key = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase: 'CORRECTHORSEBATTERYSTAPLE7' });
    expect(key.asymmetricKeyType).toBe('ed25519');
    const raw = Buffer.from(crypto.createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url');
    expect(r.publicKey).toBe(raw.toString('base64'));
    expect(r.keyId).toBe(keyIdOf(raw));
    expect(r.releaseKeysLine).toBe(`  { id: '${r.keyId}', publicKey: '${r.publicKey}' },`);
    await expect(writeNewKey({ home: h, passphrase: 'X'.repeat(26) })).rejects.toThrow(/already exists.*not overwritten/);
    expect(fs.readFileSync(r.file, 'utf8')).toBe(pem);
  });
});

describe('scripts/sign-release.mjs — signing (API, test keys passed in)', () => {
  async function keyed(): Promise<{ h: string; key: Key; passphrase: string }> {
    const { writeNewKey } = await load();
    const h = await home();
    const passphrase = 'TESTPASSPHRASEONLYFORTESTS';
    const r = await writeNewKey({ home: h, passphrase });
    return { h, key: { id: r.keyId, publicKey: r.publicKey }, passphrase };
  }

  it('signs latest.json (its exact bytes) with the key id, keeps a copy as manifests/<seq>-<R>.json', async () => {
    const { signRelease, keyPaths } = await load();
    const { h, key, passphrase } = await keyed();
    const { dir, manifest } = await downloads();
    const r = await signRelease({ dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] });
    expect(r).toMatchObject({ keyId: key.id, release: '0.1.0-abc1234', seq: 1791012345 });
    const sig = fs.readFileSync(path.join(dir, 'latest.json.sig'), 'utf8');
    expect(sig).toMatch(/^ed25519 [0-9a-f]{16} [A-Za-z0-9+/]{86}==\n$/);
    expect(verifies(Buffer.from(manifest), sig, key.publicKey)).toBe(true);
    expect(r.kept).toBe(path.join(keyPaths(h).manifests, '1791012345-0.1.0-abc1234.json'));
    expect(fs.readFileSync(r.kept, 'utf8')).toBe(manifest);
  });

  it('checks every file again before asking for the passphrase: a changed file is refused, naming it', async () => {
    const { signRelease } = await load();
    const { h, key, passphrase } = await keyed();
    const { dir } = await downloads();
    fs.appendFileSync(path.join(dir, 'install.sh'), '# changed\n');
    let asked = false;
    const err = await signRelease({
      dir,
      home: h,
      passphrase: async () => {
        asked = true;
        return passphrase;
      },
      releaseKeys: [key],
    }).catch((e: Error) => e.message);
    expect(err).toMatch(/install\.sh: \d+ bytes, the manifest says \d+/);
    expect(asked).toBe(false);
    expect(fs.existsSync(path.join(dir, 'latest.json.sig'))).toBe(false);
    fs.rmSync(path.join(dir, `halugraph-0.1.0-abc1234-linux.tar.gz`));
    expect(await signRelease({ dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] }).catch((e: Error) => e.message)).toMatch(/linux\.tar\.gz is missing/);
  });

  it('refuses a test-channel set before asking for the passphrase (S-SEC-3): installed copies would honour HALUGRAPH_UPDATE_URL / _KEYS', async () => {
    const { signRelease } = await load();
    const { h, key, passphrase } = await keyed();
    let asked = false;
    const ask = async () => ((asked = true), passphrase);
    for (const set of [{ channel: 'test' as const }, { channelOf: { macos: 'test' as const } }]) {
      const { dir } = await downloads(set);
      const err = await signRelease({ dir, home: h, passphrase: ask, releaseKeys: [key] }).catch((e: Error) => e.message);
      expect(err).toMatch(/halugraph-0\.1\.0-abc1234-(windows|macos|linux)\.tar\.gz was packaged with a test key \(its desktop\/release\.json says channel "test"\) — run npm run package again without --signing-key/);
      expect(fs.existsSync(path.join(dir, 'latest.json.sig'))).toBe(false);
    }
    expect(asked).toBe(false);
  });

  it('refuses a set already signed with a key that is not a release key (a test set), and an archive whose release.json names another release', async () => {
    const { signRelease } = await load();
    const { h, key, passphrase } = await keyed();
    const { dir } = await downloads();
    fs.writeFileSync(path.join(dir, 'latest.json.sig'), `ed25519 ${'0123456789abcdef'} ${Buffer.alloc(64).toString('base64')}\n`);
    expect(await signRelease({ dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] }).catch((e: Error) => e.message)).toMatch(
      /latest\.json\.sig is signed with 0123456789abcdef, which is not a release key — this is a test set: run npm run package again without --signing-key/,
    );
    const other = await downloads();
    const m = JSON.parse(other.manifest);
    const swapped = (await downloads({ release: '0.2.0-def5678' })).dir;
    // the linux archive of another release, renamed into this set (its manifest entry rewritten to match its bytes)
    const bytes = fs.readFileSync(path.join(swapped, 'halugraph-0.2.0-def5678-linux.tar.gz'));
    fs.writeFileSync(path.join(other.dir, 'halugraph-0.1.0-abc1234-linux.tar.gz'), bytes);
    for (const f of m.files) if (f.kind === 'linux') Object.assign(f, { size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
    fs.writeFileSync(path.join(other.dir, 'latest.json'), `${JSON.stringify(m)}\n`);
    expect(await signRelease({ dir: other.dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] }).catch((e: Error) => e.message)).toMatch(
      /halugraph-0\.1\.0-abc1234-linux\.tar\.gz: its desktop\/release\.json names 0\.2\.0-def5678, not 0\.1\.0-abc1234/,
    );
  });

  it('refuses a manifest without all five files, a wrong passphrase, a key that is not in RELEASE_KEYS, and a missing key file', async () => {
    const { signRelease } = await load();
    const { h, key, passphrase } = await keyed();
    const partial = await downloads();
    const m = JSON.parse(partial.manifest);
    m.files = m.files.filter((f: { kind: string }) => f.kind !== 'windows');
    fs.writeFileSync(path.join(partial.dir, 'latest.json'), `${JSON.stringify(m)}\n`);
    expect(await signRelease({ dir: partial.dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] }).catch((e: Error) => e.message)).toMatch(/names no windows file/);
    const { dir } = await downloads();
    expect(await signRelease({ dir, home: h, passphrase: async () => 'wrong', releaseKeys: [key] }).catch((e: Error) => e.message)).toMatch(/the passphrase does not open/);
    const other = await signRelease({ dir, home: h, passphrase: async () => passphrase, releaseKeys: [] }).catch((e: Error) => e.message);
    expect(other).toContain(`the key ${key.id} is not in src/shared/releaseKeys.ts (RELEASE_KEYS)`);
    expect(fs.existsSync(path.join(dir, 'latest.json.sig'))).toBe(false);
    expect(await signRelease({ dir, home: await home(), passphrase: async () => passphrase, releaseKeys: [key] }).catch((e: Error) => e.message)).toMatch(
      /no release key at .*--new-key/,
    );
  });

  it('--resign: the kept manifest of <R> with a seq above every kept one (and now), signed into an empty --out', async () => {
    const { signRelease, resign } = await load();
    const { h, key, passphrase } = await keyed();
    const a = await downloads({ release: '0.1.0-aaaaaaa', seq: 100 });
    await signRelease({ dir: a.dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] });
    const b = await downloads({ release: '0.1.0-bbbbbbb', seq: 200 });
    await signRelease({ dir: b.dir, home: h, passphrase: async () => passphrase, releaseKeys: [key] });
    const out = path.join(await tmp(), 'rollback');
    const r = await resign({ release: '0.1.0-aaaaaaa', out, home: h, passphrase: async () => passphrase, releaseKeys: [key], now: 150_000 });
    expect(r.seq).toBe(201);
    const bytes = fs.readFileSync(path.join(out, 'latest.json'));
    const parsed = parseManifest(bytes, { need: ['windows-setup', 'windows', 'macos', 'linux', 'install-sh'] });
    expect(parsed.ok).toBe(true);
    const m = (parsed as { manifest: Manifest }).manifest;
    expect(m.seq).toBe(201);
    expect(m.release).toBe('0.1.0-aaaaaaa');
    expect(m.files).toEqual((parseManifest(a.manifest) as { manifest: Manifest }).manifest.files);
    expect(verifies(bytes, fs.readFileSync(path.join(out, 'latest.json.sig'), 'utf8'), key.publicKey)).toBe(true);
    // now later than every kept seq: now wins
    const out2 = path.join(await tmp(), 'rollback');
    expect((await resign({ release: '0.1.0-aaaaaaa', out: out2, home: h, passphrase: async () => passphrase, releaseKeys: [key], now: 9_000_000_000_000 })).seq).toBe(9_000_000_000);
    // a non-empty --out and an unknown release are refused
    expect(await resign({ release: '0.1.0-aaaaaaa', out, home: h, passphrase: async () => passphrase, releaseKeys: [key], now: 1 }).catch((e: Error) => e.message)).toMatch(/is not empty/);
    expect(
      await resign({ release: '0.1.0-ccccccc', out: path.join(await tmp(), 'x'), home: h, passphrase: async () => passphrase, releaseKeys: [key], now: 1 }).catch((e: Error) => e.message),
    ).toMatch(/no kept manifest of 0\.1\.0-ccccccc/);
  });
});

describe('scripts/sign-release.mjs — the CLI at a terminal, and without one', () => {
  it('without a terminal every mode refuses with the text of spec §14.9, and writes nothing', async () => {
    const h = await home();
    const { dir } = await downloads();
    for (const args of [['--new-key'], ['--dir', dir], ['--resign', '0.1.0-abc1234', '--out', path.join(h, 'out')]]) {
      const r = await runWithoutTerminal(args, testEnv(h));
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.err).toContain(REFUSAL);
    }
    expect(fs.readdirSync(h)).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'latest.json.sig'))).toBe(false);
  });

  it.skipIf(!SCRIPT_TOOL)(`--new-key at a terminal: prints the passphrase once, the public key, the key id and the releaseKeys line; the printed passphrase opens the key; a second --new-key is refused${ptySkip}`, async () => {
    const h = await home();
    const r = await runAtTerminal(['--new-key'], testEnv(h));
    expect(r.code, r.out + r.err).toBe(0);
    const pass = /passphrase: ([A-Z2-7]{26})\n/.exec(r.out);
    expect(pass, r.out).not.toBeNull();
    expect(r.out).toContain('keep it in your password manager; it is stored nowhere');
    const id = /key id: ([0-9a-f]{16})\n/.exec(r.out)![1];
    const line = /^ {2}\{ id: '([0-9a-f]{16})', publicKey: '([A-Za-z0-9+/]{43}=)' \},$/m.exec(r.out);
    expect(line).not.toBeNull();
    expect(line![1]).toBe(id);
    const file = path.join(h, '.config', 'halugraph', 'release-signing.key');
    const key = crypto.createPrivateKey({ key: fs.readFileSync(file, 'utf8'), format: 'pem', passphrase: pass![1] });
    expect(keyIdOf(Buffer.from(crypto.createPublicKey(key).export({ format: 'jwk' }).x!, 'base64url'))).toBe(id);
    const again = await runAtTerminal(['--new-key'], testEnv(h));
    expect(again.code).toBe(1);
    expect(again.out + again.err).toMatch(/already exists.*not overwritten/);
  }, 120_000);

  it.skipIf(!SCRIPT_TOOL)(`signing at a terminal: the passphrase is asked on /dev/tty without echo; a wrong one is refused; the right one reaches the RELEASE_KEYS check, which refuses a key not listed there${ptySkip}`, async () => {
    const { writeNewKey } = await load();
    const h = await home();
    const passphrase = 'TESTPASSPHRASEONLYFORTESTS';
    const k = await writeNewKey({ home: h, passphrase });
    const { dir } = await downloads();
    const wrong = await runAtTerminal(['--dir', dir], testEnv(h), [{ after: /passphrase for .*: $/, type: 'NOTTHEPASSPHRASE' }]);
    expect(wrong.code, wrong.out + wrong.err).toBe(1);
    expect(wrong.out).not.toContain('NOTTHEPASSPHRASE'); // no echo
    expect(wrong.out + wrong.err).toContain('the passphrase does not open');
    const right = await runAtTerminal(['--dir', dir], testEnv(h), [{ after: /passphrase for .*: $/, type: passphrase }]);
    expect(right.out).not.toContain(passphrase);
    expect(right.code, right.out + right.err).toBe(1);
    expect(right.out + right.err).toContain(`the key ${k.keyId} is not in src/shared/releaseKeys.ts (RELEASE_KEYS)`);
    expect(fs.existsSync(path.join(dir, 'latest.json.sig'))).toBe(false);
  }, 120_000);
});
