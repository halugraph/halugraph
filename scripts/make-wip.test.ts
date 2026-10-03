/**
 * `npm run wip` (scripts/make-wip.mjs) with the desktop packages (spec §14.9, §14.10; installers WP8): a build's
 * `dist/downloads/` (test-key signed) is copied into the wip build, and the README gains "Try the desktop packages" —
 * the files and checksums, the Windows installer, the one-liner against `npm run dev:cloud -- --downloads-dir`, and
 * the manual update check: a second set (`--update-set`, same test key, higher `seq`) laid out as the `/_/dl/` tree a
 * plain static server serves on 127.0.0.1 (the gateway answers only its own host name, which Windows does not resolve
 * for `*.localhost`), `setx`, undone with `reg delete`. Runs go to a temp `--wip-root` with a fake `--dist`
 * (`--skip-build`), never to the repository's wip/ or dist/.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isLoopbackHttpUrl } from '../src/shared/desktop';
import { spawnNodeWatched } from '../src/server/testSpawn';
import { REPO, VERSION, fakeDist, fixturePackaging, put, removeTmpDirs, testKey, tmp } from './packageTestKit';

const SCRIPT = path.join(REPO, 'scripts', 'make-wip.mjs');
afterAll(removeTmpDirs);

interface DownloadsInfo {
  dir: string;
  release: string;
  seq: number;
  keyId: string | null;
  files: { kind: string; name: string; size: number; sha256: string }[];
}
interface WipModule {
  parseWipArgs(argv: string[]): { notes?: string; title: string; skipBuild: boolean; dist: string; wipRoot: string; testKey?: string; updateSet?: string };
  wipDownloads(dir: string): Promise<DownloadsInfo | null>;
  copyDownloads(info: DownloadsInfo, dest: string): Promise<string[]>;
  testPublicKey(file: string): { keyId: string; publicKey: string };
  downloadsSection(o: { ts: string; info: DownloadsInfo; publicKey?: string; update?: DownloadsInfo }): string;
  updateTree(info: DownloadsInfo, dest: string): Promise<string[]>;
  updateSetProblem(first: DownloadsInfo, second: DownloadsInfo): string | null;
}
const load = async () => (await import(pathToFileURL(SCRIPT).href)) as WipModule;
interface PackageModule {
  packageRelease(o: Record<string, unknown>): Promise<{ release: string }>;
}
const loadPackage = async () => (await import(pathToFileURL(path.join(REPO, 'scripts', 'package.mjs')).href)) as PackageModule;

/** A fake dist/ whose downloads/ was made by package.mjs (linux + macOS, test key). */
async function distWithDownloads(o: { sign?: boolean } = {}): Promise<{ dist: string; key: Awaited<ReturnType<typeof testKey>>; release: string }> {
  const { packageRelease } = await loadPackage();
  const dist = await fakeDist();
  const key = await testKey();
  const r = await packageRelease({
    dist,
    out: path.join(dist, 'downloads'),
    only: ['linux', 'macos'],
    seq: 4242,
    allowDirty: true,
    signingKey: o.sign === false ? undefined : key.file,
    packagingDir: await fixturePackaging(),
    log: () => {},
  });
  return { dist, key, release: r.release };
}

/** A second set from the same dist (the update of the manual check): another release name, `seq`, and key. */
async function secondSet(dist: string, o: { key: string; seq: number; releaseName: string }): Promise<string> {
  const { packageRelease } = await loadPackage();
  const out = path.join(await tmp(), 'second');
  await packageRelease({ dist, out, only: ['linux', 'macos'], seq: o.seq, releaseName: o.releaseName, allowDirty: true, signingKey: o.key, packagingDir: await fixturePackaging(), log: () => {} });
  return out;
}

async function runWip(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const child = spawnNodeWatched([SCRIPT, ...args], { cwd: REPO, env: { ...process.env, HALUGRAPH_NO_UPDATE: '1' } });
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (err += d));
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  return { code, out, err };
}

describe('scripts/make-wip.mjs — the desktop packages', () => {
  it('parseWipArgs: --notes --title --skip-build, and the test flags --dist --wip-root --test-key', async () => {
    const { parseWipArgs } = await load();
    expect(parseWipArgs([])).toEqual({ title: 'work in progress', skipBuild: false, dist: path.join(REPO, 'dist'), wipRoot: path.join(REPO, 'wip') });
    expect(parseWipArgs(['--notes', 'n.md', '--title', 'T', '--skip-build', '--dist', 'd', '--wip-root', 'w', '--test-key', 'k'])).toEqual({
      notes: 'n.md',
      title: 'T',
      skipBuild: true,
      dist: path.resolve('d'),
      wipRoot: path.resolve('w'),
      testKey: path.resolve('k'),
    });
    expect(() => parseWipArgs(['--bogus'])).toThrow();
    expect(parseWipArgs(['--update-set', 'u']).updateSet).toBe(path.resolve('u'));
  });

  it('wipDownloads: none without dist/downloads; the release, seq, key id and files of a test-signed set; a missing or changed file is refused', async () => {
    const { wipDownloads } = await load();
    expect(await wipDownloads(path.join(await tmp(), 'nothing'))).toBeNull();
    const { dist, key, release } = await distWithDownloads();
    const info = (await wipDownloads(path.join(dist, 'downloads')))!;
    expect(info.release).toBe(release);
    expect(info.seq).toBe(4242);
    expect(info.keyId).toBe(key.id);
    expect(info.files.map((f) => f.kind)).toEqual(['macos', 'linux', 'install-sh']);
    fs.appendFileSync(path.join(dist, 'downloads', 'install.sh'), '#\n');
    await expect(wipDownloads(path.join(dist, 'downloads'))).rejects.toThrow(/install\.sh/);
    fs.rmSync(path.join(dist, 'downloads', 'install.sh'));
    await expect(wipDownloads(path.join(dist, 'downloads'))).rejects.toThrow(/install\.sh is missing/);
  }, 120_000);

  it('copyDownloads: exactly the manifest\'s files, latest.json and latest.json.sig (nothing stray)', async () => {
    const { wipDownloads, copyDownloads } = await load();
    const { dist } = await distWithDownloads();
    await put(path.join(dist, 'downloads', 'stray.txt'), 'x');
    const info = (await wipDownloads(path.join(dist, 'downloads')))!;
    const dest = path.join(await tmp(), 'wip app', 'dist', 'downloads');
    const copied = await copyDownloads(info, dest);
    expect(fs.readdirSync(dest).sort()).toEqual([...info.files.map((f) => f.name), 'latest.json', 'latest.json.sig'].sort());
    expect(copied.sort()).toEqual(fs.readdirSync(dest).sort());
    for (const f of info.files) expect(fs.readFileSync(path.join(dest, f.name)).equals(fs.readFileSync(path.join(dist, 'downloads', f.name)))).toBe(true);
  }, 120_000);

  it('downloadsSection: the files with sizes and SHA-256, the Windows installer, the one-liner against dev:cloud, the update check without a second set (how to make one) with the test public key', async () => {
    const { wipDownloads, downloadsSection, testPublicKey } = await load();
    const { dist, key, release } = await distWithDownloads();
    const info = (await wipDownloads(path.join(dist, 'downloads')))!;
    expect(testPublicKey(key.file)).toEqual({ keyId: key.id, publicKey: key.publicKey });
    const text = downloadsSection({ ts: '20261003-120000', info, publicKey: key.publicKey });
    expect(text).toMatch(/^## Try the desktop packages$/m);
    for (const f of info.files) expect(text).toContain(`| \`${f.name}\` | ${f.size} bytes | \`${f.sha256}\` |`);
    expect(text).toContain(`release \`${release}\`, seq 4242`);
    expect(text).toContain(`key id \`${key.id}\``);
    // C-F3: the development gateway serves a test-key set only when HALUGRAPH_UPDATE_KEYS names the key
    expect(text).toContain(`HALUGRAPH_UPDATE_KEYS=${key.publicKey} npm run dev:cloud -- --downloads-dir wip/20261003-120000/halugraph/dist/downloads`);
    expect(text).toMatch(/HALUGRAPH_UPDATE_KEYS=\S+ npm run dev:cloud -- --downloads-dir \/tmp\/hlg-second/);
    expect(text).not.toMatch(/^npm run dev:cloud/m);
    expect(text).toContain('curl -fsSL http://hlg.localhost:<port>/install.sh | HALUGRAPH_DOWNLOAD_URL=http://hlg.localhost:<port> sh');
    // the gateway answers only its own host name (127.0.0.1 → 421), and Windows does not resolve *.localhost: the update
    // check serves the second set as plain files on 127.0.0.1, so no ssh -L to the gateway
    expect(text).not.toContain('ssh -L');
    expect(text).toContain('--update-set');
    // (the Windows lines — setx, reg delete — come with an update set: the next test)
    expect(text).not.toContain('setx');
    expect(text).toContain(`HALUGRAPH_UPDATE_URL=http://hlg.localhost:<port> HALUGRAPH_UPDATE_KEYS=${key.publicKey} halugraph update`);
    expect(text).toContain('halugraph uninstall --yes');
    expect(text).toMatch(/--release-name \S+ --seq \d+ --signing-key/);
    // this set has no Windows installer (--only linux,macos): the section says so instead of naming one
    expect(text).toContain('no Windows installer');
    // without the public key the section says where it is
    expect(downloadsSection({ ts: 't', info })).toContain('--test-key');
    // an unsigned set: the development gateway would refuse it
    expect(downloadsSection({ ts: 't', info: { ...info, keyId: null } })).toMatch(/not signed/);
  }, 120_000);

  it('updateTree: the second set as the /_/dl/ tree a static server serves (latest.json, .sig, <sha256[0:16]>/<name>); updateSetProblem: same key, higher seq, another release', async () => {
    const { wipDownloads, updateTree, updateSetProblem, downloadsSection } = await load();
    const { dist, key, release } = await distWithDownloads();
    const first = (await wipDownloads(path.join(dist, 'downloads')))!;
    const second = (await wipDownloads(await secondSet(dist, { key: key.file, seq: 5000, releaseName: `${VERSION}-wip2` })))!;
    expect(updateSetProblem(first, second)).toBeNull();
    const dest = path.join(await tmp(), 'wip app', 'update-test');
    const written = await updateTree(second, dest);
    const want = ['_/dl/latest.json', '_/dl/latest.json.sig', ...second.files.map((f) => `_/dl/${f.sha256.slice(0, 16)}/${f.name}`)].sort();
    expect(written.sort()).toEqual(want);
    for (const f of second.files) expect(fs.readFileSync(path.join(dest, '_', 'dl', f.sha256.slice(0, 16), f.name)).equals(fs.readFileSync(path.join(second.dir, f.name)))).toBe(true);
    expect(fs.readFileSync(path.join(dest, '_', 'dl', 'latest.json')).equals(fs.readFileSync(path.join(second.dir, 'latest.json')))).toBe(true);
    // refusals: a lower or equal seq (the updater would keep the first: a replay), the same release, another key, unsigned
    expect(updateSetProblem(second, first)).toMatch(/seq/);
    expect(updateSetProblem(first, { ...second, seq: first.seq })).toMatch(/seq/);
    expect(updateSetProblem(first, { ...second, release })).toMatch(/release/);
    expect(updateSetProblem(first, { ...second, keyId: 'f'.repeat(16) })).toMatch(/key/);
    expect(updateSetProblem(first, { ...second, keyId: null })).toMatch(/not signed/);
    // the README: the static server on 127.0.0.1 (Windows and Linux), the URL and key with setx, undone with reg delete
    const text = downloadsSection({ ts: '20261003-120000', info: first, publicKey: key.publicKey, update: second });
    expect(text).toContain(`release \`${VERSION}-wip2\`, seq 5000`);
    expect(text).toContain('py -m http.server 8765 --bind 127.0.0.1 --directory "wip\\20261003-120000\\halugraph\\update-test"');
    expect(text).toContain('python3 -m http.server 8765 --bind 127.0.0.1 --directory wip/20261003-120000/halugraph/update-test');
    expect(text).toContain('setx HALUGRAPH_UPDATE_URL http://127.0.0.1:8765');
    expect(text).toContain(`setx HALUGRAPH_UPDATE_KEYS ${key.publicKey}`);
    expect(text).toContain(`HALUGRAPH_UPDATE_URL=http://127.0.0.1:8765 HALUGRAPH_UPDATE_KEYS=${key.publicKey} halugraph update`);
    expect(text).toContain('reg delete HKCU\\Environment /v HALUGRAPH_UPDATE_URL /f');
    // C-F5: a start checks at most once a day (a failed first check counts), so the icon route needs the state file gone
    // or `halugraph update`; with two sets the first release's folder stays (the one current replaced)
    expect(text).toContain('del "%LOCALAPPDATA%\\Programs\\halugraph\\update-state.json"');
    expect(text).toMatch(/the first release's folder stays/);
    expect(text).toContain('/SOURCE=http://127.0.0.1:8765');
    expect(text).not.toMatch(/old version folder goes/);
  }, 180_000);

  it('the Windows lines name the installer by its wip path, with backslashes', async () => {
    const { downloadsSection } = await load();
    const name = `halugraph-${VERSION}-x-windows-setup.exe`;
    const info: DownloadsInfo = { dir: '/x', release: `${VERSION}-x`, seq: 9, keyId: 'a'.repeat(16), files: [{ kind: 'windows-setup', name, size: 1, sha256: 'b'.repeat(64) }] };
    expect(downloadsSection({ ts: '20261003-120000', info, publicKey: 'K' })).toContain(`wip\\20261003-120000\\halugraph\\dist\\downloads\\${name}`);
  });

  it('with an update set, the Windows install command passes /SOURCE= the very loopback URL the static server serves and setx names (C-F5); without one, no /SOURCE', async () => {
    const { downloadsSection } = await load();
    const ts = '20261003-120000';
    const name = `halugraph-${VERSION}-x-windows-setup.exe`;
    const info: DownloadsInfo = { dir: '/x', release: `${VERSION}-x`, seq: 9, keyId: 'a'.repeat(16), files: [{ kind: 'windows-setup', name, size: 1, sha256: 'b'.repeat(64) }] };
    const update: DownloadsInfo = { ...info, release: `${VERSION}-y`, seq: 10 };
    const batLines = (text: string) => [...text.matchAll(/^```bat\n([\s\S]*?)^```$/gm)].flatMap((m) => m[1].split('\n').filter(Boolean));
    const exe = `wip\\${ts}\\halugraph\\dist\\downloads\\${name}`;
    const lines = batLines(downloadsSection({ ts, info, publicKey: 'K', update }));
    // the plain install, then the one for the update check: the installer's own command lines, not the prose around them
    const installs = lines.filter((l) => l.startsWith(exe));
    expect(installs).toEqual([exe, `${exe} /SOURCE=http://127.0.0.1:8765`]);
    const source = installs[1].slice(`${exe} /SOURCE=`.length);
    expect(isLoopbackHttpUrl(source)).toBe(true); // a test-key copy takes only a loopback source (spec §14.7)
    const serve = /^py -m http\.server (\d+) --bind (\S+) /.exec(lines.find((l) => l.startsWith('py -m http.server ')) ?? '');
    expect(serve).not.toBeNull();
    expect(source).toBe(`http://${serve![2]}:${serve![1]}`);
    expect(lines).toContain(`setx HALUGRAPH_UPDATE_URL ${source}`);
    expect(batLines(downloadsSection({ ts, info, publicKey: 'K' })).filter((l) => l.startsWith(exe))).toEqual([exe]);
    expect(downloadsSection({ ts, info, publicKey: 'K' })).not.toContain('/SOURCE=');
  });

  it('a whole run (--skip-build --dist <fake> --wip-root <tmp> --test-key): the build, dist/downloads copied, the README section, the index', async () => {
    const { dist, key } = await distWithDownloads();
    const root = path.join(await tmp(), 'wip');
    const notes = path.join(await tmp(), 'notes.md');
    await put(notes, 'Desktop packages, test build.\n');
    const r = await runWip(['--skip-build', '--dist', dist, '--wip-root', root, '--notes', notes, '--title', 'Desktop packages', '--test-key', key.file]);
    expect(r.code, r.err).toBe(0);
    const ts = fs.readdirSync(root).find((n) => /^\d{8}-\d{6}$/.test(n))!;
    const readme = fs.readFileSync(path.join(root, ts, 'README.md'), 'utf8');
    expect(readme.split('\n')[0]).toBe(`# halugraph wip build ${ts} — Desktop packages`);
    expect(readme).toContain('Desktop packages, test build.');
    expect(readme).toContain('## Try the desktop packages');
    expect(readme).toContain(`HALUGRAPH_UPDATE_KEYS=${key.publicKey} halugraph update`);
    const app = path.join(root, ts, 'halugraph');
    expect(fs.existsSync(path.join(app, 'update-test'))).toBe(false);
    expect(fs.existsSync(path.join(app, 'dist', 'server', 'cli.mjs'))).toBe(true);
    expect(fs.readdirSync(path.join(app, 'dist', 'downloads')).sort()).toEqual(fs.readdirSync(path.join(dist, 'downloads')).sort());
    expect(fs.readFileSync(path.join(root, 'README.md'), 'utf8')).toContain(`- [${ts}](${ts}/README.md) — halugraph wip build ${ts} — Desktop packages`);
    // nothing of this run in the repository's wip/
    expect(fs.existsSync(path.join(REPO, 'wip', ts, 'README.md')) && fs.readFileSync(path.join(REPO, 'wip', ts, 'README.md'), 'utf8').includes('Desktop packages, test build.')).toBe(false);
  }, 180_000);

  it('a whole run with --update-set: the second set as wip/<ts>/halugraph/update-test/_/dl/…; one that would not update (a lower seq) stops the run', async () => {
    const { dist, key } = await distWithDownloads();
    const second = await secondSet(dist, { key: key.file, seq: 9000, releaseName: `${VERSION}-wip2` });
    const root = path.join(await tmp(), 'wip');
    const r = await runWip(['--skip-build', '--dist', dist, '--wip-root', root, '--test-key', key.file, '--update-set', second]);
    expect(r.code, r.err).toBe(0);
    const ts = fs.readdirSync(root).find((n) => /^\d{8}-\d{6}$/.test(n))!;
    const tree = path.join(root, ts, 'halugraph', 'update-test', '_', 'dl');
    expect(fs.readFileSync(path.join(tree, 'latest.json')).equals(fs.readFileSync(path.join(second, 'latest.json')))).toBe(true);
    expect(fs.readFileSync(path.join(root, ts, 'README.md'), 'utf8')).toContain('py -m http.server 8765 --bind 127.0.0.1');
    const old = await secondSet(dist, { key: key.file, seq: 100, releaseName: `${VERSION}-wip0` });
    const bad = await runWip(['--skip-build', '--dist', dist, '--wip-root', path.join(await tmp(), 'wip'), '--update-set', old]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/make-wip: --update-set: .*seq/);
  }, 240_000);

  it('a run without dist/downloads has no desktop section; a broken dist/downloads stops the run', async () => {
    const dist = await fakeDist();
    const root = path.join(await tmp(), 'wip');
    const r = await runWip(['--skip-build', '--dist', dist, '--wip-root', root]);
    expect(r.code, r.err).toBe(0);
    const ts = fs.readdirSync(root).find((n) => /^\d{8}-\d{6}$/.test(n))!;
    expect(fs.readFileSync(path.join(root, ts, 'README.md'), 'utf8')).not.toContain('Try the desktop packages');
    expect(fs.existsSync(path.join(root, ts, 'halugraph', 'dist', 'downloads'))).toBe(false);
    await put(path.join(dist, 'downloads', 'latest.json'), '{not json\n');
    const bad = await runWip(['--skip-build', '--dist', dist, '--wip-root', path.join(await tmp(), 'wip')]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/make-wip: .*downloads.*latest\.json/);
  }, 180_000);

  it('the generator quotes every documented USERPROFILE argument (scripts/doc-commands.test.ts) — sanity: no unquoted one in the new section', async () => {
    const { downloadsSection } = await load();
    const info: DownloadsInfo = { dir: '/x', release: `${VERSION}-x`, seq: 9, keyId: 'a'.repeat(16), files: [] };
    const text = downloadsSection({ ts: 't', info, publicKey: 'K' });
    expect(text).not.toMatch(/\bhalugraph(?:\.cmd|\.js)?['")}]*\s+(?:init\s+)?(?:%USERPROFILE%|\$env:USERPROFILE)/);
    expect(spawnSync('node', ['--check', SCRIPT]).status).toBe(0);
  });
});
