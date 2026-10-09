/**
 * *(installers, spec §13.14 Downloads, §14.8)* `readDownloads`: a `dist/downloads/` folder is accepted only as a whole —
 * a verified signature by a trusted key, a manifest that names all five kinds, every file a regular file of its size
 * and SHA-256, and (the default folder) this release; each refusal has a reason the gateway logs as `gateway: no
 * downloads (<reason>)`. `trustedDownloadKeys` (test keys only from the sources or with `insecure_dev`),
 * `defaultDownloadsDir`, the views the pages use, and `halugraph-cloud downloads --check`.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DOWNLOAD_PAGE_PATH, MACOS_PREVIEW, manifestFilePath, PACKAGE_KINDS, parseDownloadsBlock, type ReleaseKey } from '../../shared/desktop';
import { RELEASE_KEYS } from '../../shared/releaseKeys';
import { defaultDownloadsDir, downloadPath, downloadsSource, downloadsBlock, downloadsCheckLine, downloadsView, readDownloads, runDownloads, trustedDownloadKeys, type DownloadsResult } from './downloads';
import { REALISTIC_PACKAGE_SIZES, signManifest, testReleaseKey, writeTestDownloads, type TestDownloads, type TestDownloadsOptions } from './downloadsTestKit';

const KEY = testReleaseKey();
const OTHER = testReleaseKey('another test key');
const KEYS: readonly ReleaseKey[] = [KEY.key];

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg downloads ü-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

let n = 0;
async function folder(o: TestDownloadsOptions = {}): Promise<TestDownloads> {
  return writeTestDownloads(path.join(root, `set ${++n} ✨`), o);
}

function refused(r: DownloadsResult): string {
  if (r.ok) throw new Error('accepted, expected a refusal');
  return r.reason;
}

describe('readDownloads: a valid set', () => {
  it('is accepted: the manifest, the key id, every file with its bytes and its public path, in the manifest order', async () => {
    const t = await folder();
    const r = await readDownloads(t.dir, { keys: KEYS });
    if (!r.ok) throw new Error(r.reason);
    const d = r.downloads;
    expect(d.manifest.release).toBe('0.7.0-abc1234');
    expect(d.manifest.seq).toBe(t.seq);
    expect(d.keyId).toBe(KEY.key.id);
    expect(d.manifestBytes.equals(t.manifestBytes)).toBe(true);
    expect(d.signatureBytes.toString('utf8')).toBe(t.signature);
    expect(d.files.map((f) => f.kind)).toEqual([...PACKAGE_KINDS]);
    for (const f of d.files) {
      const want = t.files.find((x) => x.kind === f.kind)!;
      expect([f.name, f.size, f.sha256, f.bytes.equals(want.bytes)]).toEqual([want.name, want.size, want.sha256, true]);
      expect(f.path).toBe(f.kind === 'install-sh' ? '/install.sh' : manifestFilePath(f));
      expect(downloadPath(f)).toBe(f.path);
    }
    expect(d.files[0].path).toMatch(/^\/_\/dl\/[0-9a-f]{16}\/halugraph-0\.7\.0-abc1234-windows-setup\.exe$/);
  });

  it('the release check: only when asked (the default folder), and then it must be this release', async () => {
    const t = await folder({ release: '0.7.0-abc1234' });
    expect((await readDownloads(t.dir, { keys: KEYS, release: '0.7.0-abc1234' })).ok).toBe(true);
    expect(refused(await readDownloads(t.dir, { keys: KEYS, release: '0.7.1-def5678' }))).toBe('the manifest is for 0.7.0-abc1234, not for this release 0.7.1-def5678');
    expect((await readDownloads(t.dir, { keys: KEYS })).ok).toBe(true);
  });

  it('a manifest that grew (an extra key at each level, an extra kind) is accepted: its bytes are signed (spec §14.8 Growth)', async () => {
    const t = await folder({
      manifest: (m) => ({
        ...m,
        expires: '2027-01-01',
        files: [...(m.files as Record<string, unknown>[]).map((f) => ({ ...f, mirror: 'https://elsewhere.example/' })), { kind: 'windows-arm64', name: 'whatever.exe', size: 1, sha256: 'x' }],
      }),
    });
    const r = await readDownloads(t.dir, { keys: KEYS });
    expect(r.ok && r.downloads.files.map((f) => f.kind)).toEqual([...PACKAGE_KINDS]);
  });

  it('a trusted key among others: the signature names which', async () => {
    const t = await folder({ key: OTHER });
    expect((await readDownloads(t.dir, { keys: [KEY.key, OTHER.key] })).ok).toBe(true);
  });
});

describe('readDownloads: every refusal names its reason, and nothing is served', () => {
  it('no folder → missing (doctor warns), not a folder → refused', async () => {
    const missing = path.join(root, 'no such ✨ folder');
    const r = await readDownloads(missing, { keys: KEYS });
    expect(r).toEqual({ ok: false, missing: true, reason: `the folder ${missing} does not exist` });
    const file = path.join(root, `a file ${++n}`);
    await fs.writeFile(file, 'x');
    expect(await readDownloads(file, { keys: KEYS })).toEqual({ ok: false, reason: `${file} is not a folder` });
  });

  it('an empty folder: latest.json is missing', async () => {
    const dir = path.join(root, `empty ${++n}`);
    await fs.mkdir(dir);
    expect(refused(await readDownloads(dir, { keys: KEYS }))).toBe('latest.json is missing');
  });

  it('an unsigned build: latest.json.sig is missing, with the step that signs it', async () => {
    const t = await folder({ unsigned: true });
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe('latest.json.sig is missing (the manifest is not signed: npm run sign-release)');
  });

  it('a key that is not trusted: the reason names its key id (the updater\'s words)', async () => {
    const t = await folder({ signWith: OTHER });
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`signed with an unknown key ${OTHER.key.id}`);
    // no trusted key at all (RELEASE_KEYS is empty until the owner made the key)
    expect(refused(await readDownloads(t.dir, { keys: [] }))).toBe(`signed with an unknown key ${OTHER.key.id}`);
  });

  it('a bad signature: another manifest\'s, a flipped bit, a signature line naming the right key over other bytes', async () => {
    const t = await folder();
    const sigFile = path.join(t.dir, 'latest.json.sig');
    await fs.writeFile(sigFile, signManifest(Buffer.from('{"other":"bytes"}'), KEY));
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`the signature of latest.json does not verify (key ${KEY.key.id})`);
    const good = Buffer.from(t.signature!, 'utf8');
    const line = good.toString('utf8').trimEnd().split(' ');
    const sig = Buffer.from(line[2], 'base64');
    sig[10] ^= 1;
    await fs.writeFile(sigFile, `ed25519 ${line[1]} ${sig.toString('base64')}\n`);
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`the signature of latest.json does not verify (key ${KEY.key.id})`);
    // the manifest changed after signing
    await fs.writeFile(sigFile, good);
    await fs.writeFile(path.join(t.dir, 'latest.json'), Buffer.concat([t.manifestBytes, Buffer.from(' ')]));
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`the signature of latest.json does not verify (key ${KEY.key.id})`);
  });

  it('a malformed signature file: parseSignatureLine\'s reason; larger than 1 KiB', async () => {
    const t = await folder();
    const sigFile = path.join(t.dir, 'latest.json.sig');
    await fs.writeFile(sigFile, 'rsa 0123456789abcdef AAAA\n');
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe('latest.json.sig: the signature is not ed25519 (rsa)');
    await fs.writeFile(sigFile, 'x'.repeat(1025));
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe('latest.json.sig is larger than 1 KiB');
  });

  it('latest.json larger than 64 KiB (64 KiB + 1 byte, signed): refused before it is parsed', async () => {
    const t = await folder({ manifestText: (s) => s.slice(0, -1) + ',"pad":"' + 'p'.repeat(64 * 1024) + '"}' });
    expect(t.manifestBytes.length).toBeGreaterThan(64 * 1024);
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe('latest.json is larger than 64 KiB');
    // exactly at the limit: read (and refused later only for what it is)
    const at = await folder({ manifestText: (s) => s.slice(0, -1) + ',"pad":"' + 'p'.repeat(64 * 1024 - s.length - 9) + '"}' });
    expect(at.manifestBytes.length).toBe(64 * 1024);
    expect((await readDownloads(at.dir, { keys: KEYS })).ok).toBe(true);
  });

  it('a manifest parseManifest refuses: a kind missing (the gateway needs all five), a schema too new, not JSON', async () => {
    const noLinux = await folder({ manifest: (m) => ({ ...m, files: (m.files as { kind: string }[]).filter((f) => f.kind !== 'linux') }) });
    expect(refused(await readDownloads(noLinux.dir, { keys: KEYS }))).toBe('latest.json: the manifest names no linux file');
    const schema2 = await folder({ manifest: (m) => ({ ...m, schema: 2 }) });
    expect(refused(await readDownloads(schema2.dir, { keys: KEYS }))).toMatch(/^latest\.json: this halugraph is too old to read the update/);
    const garbage = await folder({ manifestText: () => 'not json' });
    expect(refused(await readDownloads(garbage.dir, { keys: KEYS }))).toBe('latest.json: the manifest is not JSON');
  });

  it('a file the manifest names: missing, another size, other bytes of the same size', async () => {
    const t = await folder();
    const linux = t.files.find((f) => f.kind === 'linux')!;
    const file = path.join(t.dir, linux.name);
    await fs.rm(file);
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`${linux.name} is missing`);
    await fs.writeFile(file, Buffer.concat([linux.bytes, Buffer.from('x')]));
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`${linux.name} has ${linux.size + 1} bytes, the manifest says ${linux.size}`);
    const other = Buffer.from(linux.bytes);
    other[other.length - 1] ^= 0xff;
    await fs.writeFile(file, other);
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`${linux.name} does not match its SHA-256 in the manifest`);
    await fs.writeFile(file, linux.bytes);
    expect((await readDownloads(t.dir, { keys: KEYS })).ok).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('symbolic links are never followed: latest.json, its signature, a package (POSIX symlinks; cloud mode is Linux-only)', async () => {
    for (const which of ['latest.json', 'latest.json.sig', 'package'] as const) {
      const t = await folder();
      const name = which === 'package' ? t.files.find((f) => f.kind === 'macos')!.name : which;
      const file = path.join(t.dir, name);
      const real = path.join(root, `real ${++n}`);
      await fs.rename(file, real);
      await fs.symlink(real, file);
      expect(refused(await readDownloads(t.dir, { keys: KEYS })), which).toBe(`${name} is a symbolic link`);
    }
  });

  it('a folder where a file should be: not a regular file', async () => {
    const t = await folder();
    const win = t.files.find((f) => f.kind === 'windows')!;
    await fs.rm(path.join(t.dir, win.name));
    await fs.mkdir(path.join(t.dir, win.name));
    expect(refused(await readDownloads(t.dir, { keys: KEYS }))).toBe(`${win.name} is not a regular file`);
  });
});

describe('trustedDownloadKeys (spec §13.14 Downloads: test keys from the sources or with insecure_dev only)', () => {
  const env = { HALUGRAPH_UPDATE_KEYS: `${KEY.key.publicKey}, ${OTHER.key.publicKey}` };
  it('a bundled production gateway trusts RELEASE_KEYS alone, whatever the environment says', () => {
    expect(trustedDownloadKeys({ fromSource: false, insecureDev: false, env })).toEqual({ keys: [...RELEASE_KEYS] });
  });
  it('from the sources, or with insecure_dev: RELEASE_KEYS plus HALUGRAPH_UPDATE_KEYS', () => {
    for (const o of [{ fromSource: true, insecureDev: false }, { fromSource: false, insecureDev: true }]) {
      expect(trustedDownloadKeys({ ...o, env })).toEqual({ keys: [...RELEASE_KEYS, KEY.key, OTHER.key] });
      expect(trustedDownloadKeys({ ...o, env: {} })).toEqual({ keys: [...RELEASE_KEYS] });
    }
  });
  it('a malformed HALUGRAPH_UPDATE_KEYS adds nothing and says so', () => {
    expect(trustedDownloadKeys({ fromSource: true, insecureDev: false, env: { HALUGRAPH_UPDATE_KEYS: 'not-a-key' } })).toEqual({
      keys: [...RELEASE_KEYS],
      problem: 'HALUGRAPH_UPDATE_KEYS is not a list of base64 ed25519 public keys — ignored',
    });
  });
});

describe('defaultDownloadsDir', () => {
  it('<app>/dist/downloads from the bundle; none from the sources (tests and dev:cloud name a folder)', () => {
    expect(defaultDownloadsDir('/opt/halugraph/releases/0.7.0-abc1234', false)).toBe(path.join('/opt/halugraph/releases/0.7.0-abc1234', 'dist', 'downloads'));
    expect(defaultDownloadsDir('/home/x/halugraph', true)).toBeNull();
  });
});

describe('downloadsSource (spec §13.14 Downloads: Source)', () => {
  it('the default folder from the bundle, checked to be this release; none from the sources; a named folder without the check', () => {
    expect(downloadsSource({ given: undefined, appRoot: '/opt/halugraph/releases/0.7.0-abc1234', fromSource: false, version: '0.7.0-abc1234' })).toEqual({
      dir: path.join('/opt/halugraph/releases/0.7.0-abc1234', 'dist', 'downloads'),
      release: '0.7.0-abc1234',
    });
    expect(downloadsSource({ given: undefined, appRoot: '/src', fromSource: true, version: '0.7.0-dev' })).toEqual({ dir: null });
    expect(downloadsSource({ given: '/tmp/dl', appRoot: '/opt/x', fromSource: false, version: '0.7.0-abc1234' })).toEqual({ dir: '/tmp/dl' });
    expect(downloadsSource({ given: null, appRoot: '/opt/x', fromSource: false, version: '0.7.0-abc1234' })).toEqual({ dir: null });
  });
});

describe('the views of the pages (spec §13.14: the landing page, /_/download, the dashboard pages\' data block)', () => {
  it('downloadsView: the Windows installer\'s path and size, install.sh on <P>, every file for the files table', async () => {
    const t = await folder({ sizes: REALISTIC_PACKAGE_SIZES });
    const r = await readDownloads(t.dir, { keys: KEYS });
    if (!r.ok) throw new Error(r.reason);
    const v = downloadsView(r.downloads, 'https://halugraph.com/');
    const setup = t.files[0];
    expect(v.release).toBe('0.7.0-abc1234');
    expect(v.windows).toEqual({ href: manifestFilePath(setup), size: 3_412_345 });
    expect(v.installSh).toBe('https://halugraph.com/install.sh');
    expect(v.macosPreview).toBe(MACOS_PREVIEW);
    expect(v.files.map((f) => [f.name, f.href, f.size, f.sha256])).toEqual(t.files.map((f) => [f.name, f.kind === 'install-sh' ? '/install.sh' : manifestFilePath(f), f.size, f.sha256]));
  });

  it('downloadsBlock: the spec\'s keys in its order, and what parseDownloadsBlock accepts', async () => {
    const t = await folder();
    const r = await readDownloads(t.dir, { keys: KEYS });
    if (!r.ok) throw new Error(r.reason);
    const b = downloadsBlock(r.downloads, 'http://hlg.localhost:4321');
    expect(Object.keys(b)).toEqual(['windows', 'installSh', 'all', 'macosPreview']);
    expect(b).toEqual({ windows: { href: manifestFilePath(t.files[0]), size: t.files[0].size }, installSh: 'http://hlg.localhost:4321/install.sh', all: DOWNLOAD_PAGE_PATH, macosPreview: MACOS_PREVIEW });
    expect(parseDownloadsBlock(JSON.parse(JSON.stringify(b)))).toEqual(b);
  });
});

describe('halugraph-cloud downloads --check <dir> [--release <R>] (spec §13.9, release.sh)', () => {
  const io = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, o: { stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), keys: KEYS } };
  };

  it('ok: one line with the release, seq, key and every file with its size; exit 0', async () => {
    const t = await folder({ sizes: REALISTIC_PACKAGE_SIZES });
    const x = io();
    expect(await runDownloads(['--check', t.dir], x.o)).toBe(0);
    expect(x.out).toEqual([
      `downloads: ok — 0.7.0-abc1234, seq ${t.seq}, key ${KEY.key.id}, halugraph-0.7.0-abc1234-windows-setup.exe 3.4 MB, halugraph-0.7.0-abc1234-windows.tar.gz 3.4 MB, halugraph-0.7.0-abc1234-macos.tar.gz 2.1 MB, halugraph-0.7.0-abc1234-linux.tar.gz 2.1 MB, install.sh 14 KB`,
    ]);
    expect(x.err).toEqual([]);
    const y = io();
    expect(await runDownloads(['--check', t.dir, '--release', '0.7.0-abc1234'], y.o)).toBe(0);
  });

  it('refused: the reason, exit 1 — a --release mismatch, an unknown key, a missing folder', async () => {
    const t = await folder();
    const x = io();
    expect(await runDownloads(['--check', t.dir, '--release', '0.8.0-0000000'], x.o)).toBe(1);
    expect(x.out).toEqual(['downloads: refused — the manifest is for 0.7.0-abc1234, not for this release 0.8.0-0000000']);
    const y = io();
    expect(await runDownloads(['--release', '0.7.0-abc1234', '--check', t.dir], { ...y.o, keys: [] })).toBe(1);
    expect(y.out).toEqual([`downloads: refused — signed with an unknown key ${KEY.key.id}`]);
    const z = io();
    const missing = path.join(root, 'nothing here');
    expect(await runDownloads(['--check', missing], z.o)).toBe(1);
    expect(z.out).toEqual([`downloads: refused — the folder ${missing} does not exist`]);
  });

  it('usage: no --check, a missing value, an unknown option → exit 2 with the usage; --help → exit 0', async () => {
    for (const argv of [[], ['--check'], ['--check', 'x', '--release'], ['--check', 'x', '--nope'], ['check', 'x']]) {
      const x = io();
      expect(await runDownloads(argv, x.o), argv.join(' ')).toBe(2);
      expect(x.err.join('\n'), argv.join(' ')).toMatch(/usage: halugraph-cloud downloads --check <dir> \[--release <R>\]/);
    }
    const h = io();
    expect(await runDownloads(['--help'], h.o)).toBe(0);
    expect(h.out.join('\n')).toMatch(/usage: halugraph-cloud downloads --check <dir>/);
  });

  it('downloadsCheckLine: the ok and refused forms', () => {
    expect(downloadsCheckLine({ ok: false, reason: 'latest.json is missing' })).toBe('downloads: refused — latest.json is missing');
  });
});
