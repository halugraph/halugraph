/**
 * `halugraph update` (spec §14.7): the whole run against a loopback HTTP server, with test keys passed as arguments
 * (or, for a test-channel payload, `HALUGRAPH_UPDATE_URL` / `_KEYS`), an installed copy in a temp world, the system
 * `tar`, and injected clocks, limits and liveness. No test contacts halugraph.com: the one test that has to show the
 * recorded `https:` source being used injects `fetch` and refuses every request.
 *
 * The updater process `maybeStartBackgroundUpdate` starts for real (one test) runs a fixture that exits at once; its
 * pid is recorded and checked gone before the test ends.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DESKTOP_TEXT, DOWNLOAD_ORIGIN, UPDATE_INTERVAL_MS, desktopEntryExec, desktopLogName, fillText, osOf, shQuote, type DesktopOs } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import { CURRENT_FILE, INSTALL_JSON, UPDATE_LOCK, UPDATE_STATE_JSON, readCurrent, readInstallJson, readUpdateState } from './install';
import { pidAlive } from './lock';
import { maybeStartBackgroundUpdate, runUpdate, type RunUpdateOptions } from './update';
import {
  makeInstalled,
  makePackage,
  makeTestKey,
  makeWorld,
  snapshot,
  startDlServer,
  writePayload,
  type DlServer,
  type KitOs,
  type TestKey,
  type TestWorld,
} from './updateTestKit';

const OS: DesktopOs = osOf(process.platform);
const KIT: KitOs = OS;
const A = '0.1.0-1a4dd61';
const B = '0.1.1-2b5ee72';
const C = '0.1.2-3c6ff83';
const T0 = Date.parse('2026-10-03T12:00:00.000Z');

let w: TestWorld;
let server: DlServer;
let key: TestKey;
let work: string;
let appA: string;
beforeEach(async () => {
  w = await makeWorld();
  server = await startDlServer();
  key = makeTestKey();
  work = path.join(w.world, 'work');
  await fsp.mkdir(work);
  ({ appDir: appA } = await makeInstalled(w, {
    release: A,
    seq: 100,
    channel: 'test',
    os: KIT,
    install: { source: server.url },
  }));
});
afterEach(async () => {
  await server.close();
  await removeTree(w.world);
});

const v = (r: string) => path.join(w.base, 'versions', r);
const pkgPath = () => server.requests.filter((q) => q.path.startsWith('/_/dl/') && !q.path.startsWith('/_/dl/latest.json'));

interface Ran {
  code: number;
  out: string[];
  err: string[];
}

async function run(mode: RunUpdateOptions['mode'], over: Partial<RunUpdateOptions> = {}, now = T0): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runUpdate(
    // runReg: never the real uninstall key (a real-Windows run would otherwise write it)
    {
      mode,
      appDir: appA,
      env: w.env,
      keys: [key.key],
      liveInstances: async () => [],
      limit: () => () => undefined,
      exit: () => undefined,
      runReg: async () => undefined,
      crashGuard: () => () => undefined,
      ...over,
    },
    { out: (l) => out.push(l), err: (l) => err.push(l), now: () => now },
  );
  return { code, out, err };
}

/** Publish release `r` (a real archive of a payload) with `seq`. */
async function publish(
  r: string,
  seq: number,
  extra: {
    node?: number;
    channel?: 'test' | 'release';
    manifest?: Record<string, unknown>;
  } = {},
) {
  const pkg = await makePackage(work, {
    release: r,
    seq,
    channel: extra.channel ?? 'test',
    os: KIT,
  });
  server.publish({
    key,
    release: r,
    seq,
    node: extra.node,
    packages: [pkg],
    extra: extra.manifest,
  });
  return pkg;
}

describe('runUpdate — not an installed copy, --on / --off', () => {
  it('a checkout, a wip build or npm link: notInstalledUpdate, exit 1, nothing fetched', async () => {
    const checkout = path.join(w.world, 'checkout');
    await writePayload(checkout, { release: A, seq: 1 });
    const r = await run('now', { appDir: checkout });
    expect(r).toEqual({
      code: 1,
      out: [],
      err: [fillText(DESKTOP_TEXT.notInstalledUpdate, { P: DOWNLOAD_ORIGIN })],
    });
    expect(server.requests).toEqual([]);
  });

  it('--off / --on set autoUpdate and keep the keys this halugraph does not know', async () => {
    const file = path.join(w.base, INSTALL_JSON);
    const json = JSON.parse(await fsp.readFile(file, 'utf8'));
    await fsp.writeFile(file, JSON.stringify({ ...json, futureKey: { a: 1 } }));
    expect(await run('off')).toEqual({
      code: 0,
      out: [DESKTOP_TEXT.updateOff],
      err: [],
    });
    expect((await readInstallJson(w.base))?.autoUpdate).toBe(false);
    expect(JSON.parse(await fsp.readFile(file, 'utf8')).futureKey).toEqual({
      a: 1,
    });
    expect(await run('on')).toEqual({
      code: 0,
      out: [DESKTOP_TEXT.updateOn],
      err: [],
    });
    expect((await readInstallJson(w.base))?.autoUpdate).toBe(true);
    expect(server.requests).toEqual([]);
  });

  it('an unusable install.json: update failed, exit 1', async () => {
    await fsp.writeFile(path.join(w.base, INSTALL_JSON), JSON.stringify({ schema: 1, installer: 'install.sh', home: 'relative' }));
    const r = await run('now');
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/^halugraph: update failed — .*install\.json/);
  });
});

describe('runUpdate — the check', () => {
  it('equal seq: up to date, state current, nothing downloaded', async () => {
    await publish(A, 100);
    const r = await run('now');
    expect(r).toEqual({
      code: 0,
      out: [fillText(DESKTOP_TEXT.updateUpToDate, { R: A })],
      err: [],
    });
    expect(await readUpdateState(w.base)).toEqual({
      lastCheck: new Date(T0).toISOString(),
      result: 'current',
      seq: 100,
      failures: 0,
      release: A,
    });
    expect(pkgPath()).toEqual([]);
    expect(fs.existsSync(path.join(w.base, UPDATE_LOCK))).toBe(false);
  });

  it('a newer seq and release: downloaded, unpacked, current switched, state installed; the old version folder untouched', async () => {
    const before = await snapshot(appA);
    await publish(B, 200);
    const r = await run('now');
    expect(r).toEqual({
      code: 0,
      out: [fillText(DESKTOP_TEXT.updateInstalled, { R: B })],
      err: [],
    });
    expect(await readCurrent(w.base)).toBe(B);
    expect(await fsp.readFile(path.join(w.base, CURRENT_FILE), 'utf8')).toBe(`${B}\n`);
    expect(await readUpdateState(w.base)).toEqual({
      lastCheck: new Date(T0).toISOString(),
      result: 'installed',
      seq: 200,
      failures: 0,
      release: B,
    });
    expect(fs.existsSync(path.join(v(B), 'dist', 'ui', 'index.html'))).toBe(true);
    expect(await snapshot(appA)).toEqual(before); // never writes into an existing version folder
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, B]); // no .download / .partial left
    expect(server.requests.map((q) => q.userAgent)).toEqual(server.requests.map(() => `halugraph-updater/${A}`));
    expect(pkgPath()).toHaveLength(1);
    if (OS === 'linux') expect(await fsp.readFile(path.join(w.base, 'halugraph'), 'utf8')).toContain(`# ${B}`);
    expect(fs.existsSync(path.join(w.base, UPDATE_LOCK))).toBe(false);
  });

  it('a lower seq with an older release (a replay, or a server rollback) is kept out; --auto logs updateNotNewer', async () => {
    await publish(B, 200);
    await run('now');
    await publish(A, 150);
    const r = await run('auto', { env: { ...w.env, HALUGRAPH_NO_UPDATE: '' } }, T0 + UPDATE_INTERVAL_MS);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`halugraph: ${fillText(DESKTOP_TEXT.updateNotNewer, { served: A, current: B })}`);
    expect(await readCurrent(w.base)).toBe(B);
    expect((await readUpdateState(w.base))?.seq).toBe(200);
  });

  it("a fresh install's floor is its payload's seq (no update-state.json): an older signed manifest is not newer", async () => {
    await publish(C, 99);
    const r = await run('now');
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateUpToDate, { R: A })]);
    expect(await readCurrent(w.base)).toBe(A);
    expect(pkgPath()).toEqual([]);
  });

  it('the floor is never below the seq of the payload current names (a re-install of a newer release with an old state file)', async () => {
    await fsp.writeFile(
      path.join(w.base, UPDATE_STATE_JSON),
      JSON.stringify({
        lastCheck: new Date(T0 - 1000).toISOString(),
        result: 'current',
        seq: 50,
        failures: 0,
      }),
    );
    await publish(C, 99);
    await run('now');
    expect(await readCurrent(w.base)).toBe(A);
  });

  it("the floor holds the state's seq: after a desktop rollback (--resign A at seq 400, A's payload says 100), a replay of B's old manifest (seq 300) keeps the copy on A", async () => {
    const pkgA = await makePackage(work, { release: A, seq: 100, channel: 'test', os: KIT });
    await publish(B, 300);
    expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
    // the owner's rollback: A's kept manifest re-signed with a new seq, the same package (its payload still says 100)
    server.publish({ key, release: A, seq: 400, packages: [pkgA] });
    expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: A })]);
    expect(await readCurrent(w.base)).toBe(A);
    expect((await readUpdateState(w.base))?.seq).toBe(400);
    expect(fs.existsSync(path.join(v(B), 'desktop', 'release.json'))).toBe(true); // the one replaced is kept: a replay could switch to it
    // B's old signed manifest served again: only the state's seq (400) is above it — the running and current payloads say 100
    await publish(B, 300);
    const replay = await run('auto', { env: { ...w.env, HALUGRAPH_NO_UPDATE: '' } }, T0 + UPDATE_INTERVAL_MS);
    expect(replay.code).toBe(0);
    expect(replay.out).toContain(`halugraph: ${fillText(DESKTOP_TEXT.updateNotNewer, { served: B, current: A })}`);
    expect(await readCurrent(w.base)).toBe(A);
    expect((await readUpdateState(w.base))?.seq).toBe(400);
  });

  it('an equal seq naming another release is not newer either (replays compare by seq only)', async () => {
    await publish(B, 200);
    await run('now');
    await publish(C, 200);
    const r = await run('now');
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateUpToDate, { R: B })]);
    expect(await readCurrent(w.base)).toBe(B);
  });

  it('a higher seq with the same release: only the seq is recorded', async () => {
    await publish(A, 300);
    const r = await run('now');
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateUpToDate, { R: A })]);
    expect((await readUpdateState(w.base))?.seq).toBe(300);
    expect(pkgPath()).toEqual([]);
  });

  it('an installed but not current release with a higher seq: switched without a download', async () => {
    await writePayload(v(B), { release: B, seq: 200, os: KIT });
    await publish(B, 250);
    const r = await run('now');
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
    expect(await readCurrent(w.base)).toBe(B);
    expect(pkgPath()).toEqual([]);
  });

  it('an incomplete version folder of the release is replaced by a fresh download', async () => {
    await writePayload(v(B), {
      release: B,
      seq: 200,
      os: KIT,
      omit: ['dist/ui/index.html'],
    });
    await publish(B, 250);
    const r = await run('now');
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
    expect(fs.existsSync(path.join(v(B), 'dist', 'ui', 'index.html'))).toBe(true);
    expect(pkgPath()).toHaveLength(1);
  });

  it('an incomplete version folder a running halugraph uses is never replaced: failed', async () => {
    await writePayload(v(B), {
      release: B,
      seq: 200,
      os: KIT,
      omit: ['dist/ui/index.html'],
    });
    const before = await snapshot(v(B));
    await publish(B, 250);
    const r = await run('now', { liveInstances: async () => [{ app: v(B) }] });
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/^halugraph: update failed — .*is incomplete/);
    expect(await snapshot(v(B))).toEqual(before);
    expect(await readCurrent(w.base)).toBe(A);
  });

  it('the Node of this copy is older than the manifest needs: updateNeedsNode, nothing downloaded', async () => {
    await publish(B, 200, { node: 999 });
    const r = await run('now');
    expect(r).toEqual({
      code: 1,
      out: [],
      err: [
        fillText(DESKTOP_TEXT.updateFailed, {
          reason: fillText(DESKTOP_TEXT.updateNeedsNode, { n: 999 }),
        }),
      ],
    });
    expect((await readUpdateState(w.base))?.error).toBe(fillText(DESKTOP_TEXT.updateNeedsNode, { n: 999 }));
    expect(pkgPath()).toEqual([]);
  });

  it('unknown keys in the manifest are ignored', async () => {
    await publish(B, 200, {
      manifest: { mirrors: ['https://elsewhere'], notes: { en: 'x' } },
    });
    expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
  });
});

describe('runUpdate — failures change nothing but the state', () => {
  async function expectFailed(r: Ran, reason: RegExp | string): Promise<void> {
    expect(r.code).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err).toHaveLength(1);
    const m = /^halugraph: update failed — (.*)$/.exec(r.err[0]);
    expect(m).not.toBeNull();
    if (typeof reason === 'string') expect(m![1]).toBe(reason);
    else expect(m![1]).toMatch(reason);
    expect(await readCurrent(w.base)).toBe(A);
    const state = await readUpdateState(w.base);
    expect(state?.result).toBe('failed');
    expect(state?.error).toBe(m![1]);
    expect(state?.seq).toBe(100);
    expect(fs.readdirSync(path.join(w.base, 'versions'))).toEqual([A]);
    expect(fs.existsSync(path.join(w.base, UPDATE_LOCK))).toBe(false);
  }

  it('a signature by an unknown key', async () => {
    const other = makeTestKey();
    const pkg = await makePackage(work, { release: B, seq: 200, os: KIT });
    server.publish({ key: other, release: B, seq: 200, packages: [pkg] });
    await expectFailed(await run('now'), fillText(DESKTOP_TEXT.updateUnknownKey, { id: other.key.id }));
  });

  it('a bad signature (another key under the trusted id)', async () => {
    await publish(B, 200);
    const other = makeTestKey();
    const text = Buffer.from((server.routes.get('/_/dl/latest.json') as { body: Uint8Array }).body);
    server.routes.set('/_/dl/latest.json.sig', {
      body: `ed25519 ${key.key.id} ${Buffer.from(other.sign(text)).toString('base64')}\n`,
    });
    await expectFailed(await run('now'), 'the signature does not match the manifest');
  });

  it('a missing signature, and a malformed one', async () => {
    await publish(B, 200);
    server.routes.delete('/_/dl/latest.json.sig');
    await expectFailed(await run('now'), 'latest.json.sig could not be fetched (HTTP 404)');
    server.routes.set('/_/dl/latest.json.sig', { body: 'not a signature\n' });
    await expectFailed(await run('now'), /^the signature/);
  });

  it('failures count in a row, and a success resets them', async () => {
    server.routes.clear();
    server.routes.set('/_/dl/latest.json', { body: 'busy', status: 503 });
    await run('now');
    await run('now');
    expect((await readUpdateState(w.base))?.failures).toBe(2);
    await publish(A, 100);
    await run('now');
    expect(await readUpdateState(w.base)).toMatchObject({
      result: 'current',
      failures: 0,
    });
    expect((await readUpdateState(w.base))?.error).toBeUndefined();
  });

  it('no latest.json at all (404: a release that went out without downloads, release.sh --no-downloads) is "nothing new", not a failure (S-SEC-11)', async () => {
    server.routes.clear();
    await run('now');
    const r = await run('now');
    expect(r).toEqual({ code: 0, out: [fillText(DESKTOP_TEXT.updateUpToDate, { R: A })], err: [] });
    expect(await readUpdateState(w.base)).toMatchObject({ result: 'current', failures: 0, seq: 100, release: A });
    expect((await readUpdateState(w.base))?.error).toBeUndefined();
    const auto = await run('auto', { env: { ...w.env, HALUGRAPH_NO_UPDATE: '' } }, T0 + 2 * UPDATE_INTERVAL_MS);
    expect(auto.out).toEqual([`halugraph: ${server.url} serves no update (latest.json: HTTP 404)`, fillText(DESKTOP_TEXT.updateUpToDate, { R: A })]);
    // a missing signature beside a manifest is still a failure (above), and so is any other HTTP error
    server.routes.set('/_/dl/latest.json', { body: 'oops', status: 500 });
    await expectFailed(await run('now'), 'latest.json could not be fetched (HTTP 500)');
  });

  it('a redirect is refused', async () => {
    server.routes.set('/_/dl/latest.json', {
      redirect: 'https://halugraph.invalid/',
    });
    await expectFailed(await run('now'), 'latest.json could not be fetched (a redirect, which is not followed)');
  });

  it('a package whose SHA-256 differs: the .download is deleted', async () => {
    const pkg = await publish(B, 200);
    const route = [...server.routes.keys()].find((k) => k.endsWith(pkg.file.name))!;
    const bytes = Buffer.from(pkg.bytes);
    bytes[bytes.length - 1] ^= 0xff;
    server.routes.set(route, { body: bytes });
    await expectFailed(await run('now'), `the SHA-256 of ${pkg.file.name} differs from the manifest's`);
  });

  it('a truncated package', async () => {
    const pkg = await publish(B, 200);
    const route = [...server.routes.keys()].find((k) => k.endsWith(pkg.file.name))!;
    server.routes.set(route, { body: pkg.bytes.subarray(0, 10) });
    await expectFailed(await run('now'), `${pkg.file.name} is shorter than the manifest says (10 of ${pkg.file.size} bytes)`);
  });

  it('a slow server against the injected limit', async () => {
    server.routes.set('/_/dl/latest.json', () => undefined);
    await expectFailed(await run('now', { timeouts: { manifestMs: 200 } }), 'latest.json could not be fetched (no answer in time)');
  });

  it('a manifest of a larger schema: updateTooNew', async () => {
    const pkg = await makePackage(work, { release: B, seq: 200, os: KIT });
    server.publish({
      key,
      release: B,
      seq: 200,
      packages: [pkg],
      extra: { schema: 2 },
    });
    await expectFailed(await run('now'), fillText(DESKTOP_TEXT.updateTooNew, { P: server.url }));
  });

  it.skipIf(process.platform === 'win32')(
    'an archive holding a link is refused, and its folder removed (POSIX: making the link needs no privilege)',
    async () => {
      const dir = path.join(work, 'evil');
      await writePayload(dir, { release: B, seq: 200, os: KIT });
      await fsp.symlink('/etc/passwd', path.join(dir, 'templates', 'link'));
      const { makeArchive } = await import('./updateTestKit');
      const out = path.join(work, `halugraph-${B}-${OS}.tar.gz`);
      const { size, sha256, bytes } = makeArchive(dir, out);
      server.publish({
        key,
        release: B,
        seq: 200,
        packages: [
          {
            file: {
              kind: OS,
              name: `halugraph-${B}-${OS}.tar.gz`,
              size,
              sha256,
            },
            bytes,
          },
        ],
      });
      await expectFailed(await run('now'), 'the package holds a link, a device or a pipe: templates/link');
    },
  );

  it('a package whose launcher fails --version is refused', async () => {
    const pkg = await makePackage(work, {
      release: B,
      seq: 200,
      os: KIT,
      launcher: 'process.exit(2);\n',
    });
    server.publish({ key, release: B, seq: 200, packages: [pkg] });
    await expectFailed(await run('now'), 'bin/halugraph.js --version failed (exit 2)');
  });

  it('a stable-file template without a value fails before current changes (the checked folder stays for the next try)', async () => {
    const stable: Record<string, string> = OS === 'windows' ? {} : { 'desktop/halugraph': '#!/bin/sh\n@@NO_SUCH@@\n' };
    const pkg = await makePackage(work, { release: B, seq: 200, os: KIT, extra: stable, omit: OS === 'windows' ? ['desktop/halugraph.exe'] : [] });
    server.publish({ key, release: B, seq: 200, packages: [pkg] });
    const r = await run('now');
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(OS === 'windows' ? /lacks halugraph\.exe/ : /@@NO_SUCH@@/);
    expect(await readCurrent(w.base)).toBe(A);
    expect((await readUpdateState(w.base))?.result).toBe('failed');
  });
});

describe('runUpdate — the test channel', () => {
  it('a test-channel payload honours HALUGRAPH_UPDATE_URL and HALUGRAPH_UPDATE_KEYS', async () => {
    await fsp.writeFile(
      path.join(w.base, INSTALL_JSON),
      JSON.stringify({
        ...(await readInstallJson(w.base)),
        source: 'https://halugraph.invalid',
      }),
    );
    await publish(B, 200);
    const r = await run('now', {
      keys: undefined,
      env: {
        ...w.env,
        HALUGRAPH_UPDATE_URL: server.url,
        HALUGRAPH_UPDATE_KEYS: key.key.publicKey,
      },
    });
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
  });

  it('a release-channel payload ignores both: it asks its recorded https source only, with RELEASE_KEYS', async () => {
    await writePayload(appA, {
      release: A,
      seq: 100,
      channel: 'release',
      os: KIT,
    });
    await fsp.writeFile(
      path.join(w.base, INSTALL_JSON),
      JSON.stringify({
        ...(await readInstallJson(w.base)),
        source: 'https://halugraph.invalid',
      }),
    );
    await publish(B, 200);
    const asked: string[] = [];
    const refuse = (async (url: string | URL | Request) => {
      asked.push(String(url));
      throw new TypeError('fetch failed (refused by the test)');
    }) as typeof fetch;
    const r = await run('now', {
      keys: undefined,
      fetch: refuse,
      env: {
        ...w.env,
        HALUGRAPH_UPDATE_URL: server.url,
        HALUGRAPH_UPDATE_KEYS: key.key.publicKey,
      },
    });
    expect(r.code).toBe(1);
    expect(asked).toEqual(['https://halugraph.invalid/_/dl/latest.json']);
    expect(server.requests).toEqual([]);
  });

  it('a release-channel payload refuses a loopback http source', async () => {
    await writePayload(appA, {
      release: A,
      seq: 100,
      channel: 'release',
      os: KIT,
    });
    await publish(B, 200);
    const r = await run('now');
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/not an https URL/);
    expect(server.requests).toEqual([]);
  });

  it('a malformed HALUGRAPH_UPDATE_KEYS fails', async () => {
    await publish(B, 200);
    const r = await run('now', {
      env: { ...w.env, HALUGRAPH_UPDATE_KEYS: 'not-a-key' },
    });
    expect(r.code).toBe(1);
    expect(r.err[0]).toMatch(/HALUGRAPH_UPDATE_KEYS/);
  });
});

describe('runUpdate — the lock', () => {
  it('held by a live pid: updateRunning, exit 0, no request, the lock untouched', async () => {
    const lock = JSON.stringify({
      pid: 4242,
      startedAt: new Date(T0 - 60_000).toISOString(),
    });
    await fsp.writeFile(path.join(w.base, UPDATE_LOCK), lock);
    await publish(B, 200);
    expect(await run('now', { isAlive: () => true })).toEqual({
      code: 0,
      out: [DESKTOP_TEXT.updateRunning],
      err: [],
    });
    expect(server.requests).toEqual([]);
    expect(await fsp.readFile(path.join(w.base, UPDATE_LOCK), 'utf8')).toBe(lock);
  });

  it('held by a dead pid, or 31 minutes old: taken', async () => {
    await fsp.writeFile(
      path.join(w.base, UPDATE_LOCK),
      JSON.stringify({
        pid: 4242,
        startedAt: new Date(T0 - 60_000).toISOString(),
      }),
    );
    await publish(B, 200);
    expect((await run('now', { isAlive: () => false })).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
    await fsp.writeFile(
      path.join(w.base, UPDATE_LOCK),
      JSON.stringify({
        pid: 4242,
        startedAt: new Date(T0 - 31 * 60_000).toISOString(),
      }),
    );
    await publish(C, 300);
    expect((await run('now', { isAlive: () => true })).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: C })]);
  });
});

describe('runUpdate --auto', () => {
  const autoEnv = () => ({ ...w.env, HALUGRAPH_NO_UPDATE: '' });

  it('does nothing while autoUpdate is off, HALUGRAPH_NO_UPDATE is on, or the last check is younger than 24 h', async () => {
    await publish(B, 200);
    const base0 = await snapshot(w.base);
    expect(await run('auto', { env: w.env })).toEqual({
      code: 0,
      out: [],
      err: [],
    }); // HALUGRAPH_NO_UPDATE=1
    await fsp.writeFile(
      path.join(w.base, UPDATE_STATE_JSON),
      JSON.stringify({
        lastCheck: new Date(T0 - UPDATE_INTERVAL_MS + 1).toISOString(),
        result: 'current',
        seq: 100,
        failures: 0,
      }),
    );
    expect(await run('auto', { env: autoEnv() })).toEqual({
      code: 0,
      out: [],
      err: [],
    });
    await fsp.rm(path.join(w.base, UPDATE_STATE_JSON));
    await run('off');
    expect(await run('auto', { env: autoEnv() })).toEqual({
      code: 0,
      out: [],
      err: [],
    });
    expect(server.requests).toEqual([]);
    await run('on');
    expect(await snapshot(w.base)).toEqual(base0);
  });

  it('runs when due; `halugraph update` (now) runs whatever autoUpdate says', async () => {
    await publish(B, 200);
    const r = await run('auto', { env: autoEnv() });
    expect(r.out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
    await run('off');
    await publish(C, 300);
    expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: C })]);
  });

  it('ends itself at the limit during the download: the lock is removed, no .download is left, nothing else changes', async () => {
    const pkg = await publish(B, 200);
    const route = [...server.routes.keys()].find((k) => k.endsWith(pkg.file.name))!;
    let held!: () => void;
    const heldP = new Promise<void>((resolve) => (held = resolve));
    server.routes.set(route, {
      hold: pkg.bytes.subarray(0, 64),
      onHeld: () => held(),
    });
    const before = await snapshot(w.base);
    let fire!: () => void;
    let limitGuardRemoved = false;
    const exits: number[] = [];
    const out: string[] = [];
    const p = runUpdate(
      {
        mode: 'auto',
        appDir: appA,
        env: autoEnv(),
        keys: [key.key],
        liveInstances: async () => [],
        limit: (f) => ((fire = f), () => undefined),
        exit: (c) => exits.push(c),
        crashGuard: () => () => (limitGuardRemoved = true),
      },
      { out: (l) => out.push(l), err: (l) => out.push(l), now: () => T0 },
    );
    await heldP;
    // (S-SEC-5) the body is read into memory: the .download is written only once it is complete and checked
    expect(fs.existsSync(path.join(w.base, 'versions', `.${B}.download`))).toBe(false);
    expect(fs.existsSync(path.join(w.base, UPDATE_LOCK))).toBe(true);
    fire();
    expect(await p).toBe(1);
    expect(exits).toEqual([1]);
    expect(limitGuardRemoved).toBe(true);
    expect(await snapshot(w.base)).toEqual(before);
  });

  it('ends itself at the limit during the checks: the .partial is removed', async () => {
    await publish(B, 200);
    let inCheck!: () => void;
    const inCheckP = new Promise<void>((resolve) => (inCheck = resolve));
    const before = await snapshot(w.base);
    let fire!: () => void;
    const exits: number[] = [];
    const p = runUpdate(
      {
        mode: 'auto',
        appDir: appA,
        env: autoEnv(),
        keys: [key.key],
        liveInstances: async () => [],
        limit: (f) => ((fire = f), () => undefined),
        exit: (c) => exits.push(c),
        runVersion: (_dir, signal) =>
          new Promise((resolve) => {
            inCheck();
            signal?.addEventListener('abort', () => resolve('stopped'));
          }),
      },
      { out: () => undefined, err: () => undefined, now: () => T0 },
    );
    await inCheckP;
    expect(fs.existsSync(path.join(w.base, 'versions', `.${B}.partial`))).toBe(true);
    fire();
    expect(await p).toBe(1);
    expect(exits).toEqual([1]);
    expect(await snapshot(w.base)).toEqual(before);
  });

  it('a limit that fires before any work: nothing fetched or written, the lock removed, exit(1)', async () => {
    await publish(B, 200);
    const before = await snapshot(w.base);
    const exits: number[] = [];
    const r = await run('auto', { env: autoEnv(), limit: (f) => (f(), () => undefined), exit: (c) => exits.push(c) });
    expect(r.code).toBe(1);
    expect(exits).toEqual([1]);
    expect(server.requests).toEqual([]);
    expect(await snapshot(w.base)).toEqual(before);
  });

  it('an uncaught exception during the run (S-SEC-5: an undici assertion thrown from a socket handler) ends it as failed: state written, lock released, exit(1); the guard is removed after a normal run', async () => {
    await publish(B, 200);
    let held!: () => void;
    const heldP = new Promise<void>((resolve) => (held = resolve));
    let crash!: (err: unknown) => void;
    let guardRemoved = false;
    const exits: number[] = [];
    const err: string[] = [];
    const realFetch = globalThis.fetch;
    const p = runUpdate(
      {
        mode: 'now',
        appDir: appA,
        env: w.env,
        keys: [key.key],
        liveInstances: async () => [],
        limit: () => () => undefined,
        exit: (c) => exits.push(c),
        runReg: async () => undefined,
        crashGuard: (h) => ((crash = h), () => (guardRemoved = true)),
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).includes('/_/dl/latest.json')) return realFetch(url, init);
          held();
          return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
        }) as typeof fetch,
      },
      { out: () => undefined, err: (l) => err.push(l), now: () => T0 },
    );
    await heldP;
    expect(fs.existsSync(path.join(w.base, UPDATE_LOCK))).toBe(true);
    crash(new Error('assert(!this.paused)'));
    expect(await p).toBe(1);
    expect(exits).toEqual([1]);
    expect(guardRemoved).toBe(true);
    expect(fs.existsSync(path.join(w.base, UPDATE_LOCK))).toBe(false);
    expect(fs.readdirSync(path.join(w.base, 'versions'))).toEqual([A]);
    const state = await readUpdateState(w.base);
    expect(state).toMatchObject({ result: 'failed', failures: 1, release: A });
    expect(state?.error).toBe('the update stopped: assert(!this.paused)');
    expect(err).toEqual([fillText(DESKTOP_TEXT.updateFailed, { reason: 'the update stopped: assert(!this.paused)' })]);
    expect(await readCurrent(w.base)).toBe(A);
    // a normal run removes its guard
    let removed = false;
    await run('now', { crashGuard: () => () => (removed = true) });
    expect(removed).toBe(true);
  });

  it('the limit that never fires is cancelled when the run ends', async () => {
    await publish(A, 100);
    let cancelled = false;
    await run('auto', {
      env: autoEnv(),
      limit: () => () => (cancelled = true),
    });
    expect(cancelled).toBe(true);
  });
});

describe('runUpdate — <B> reached through a symbolic link (S-SEC-4)', () => {
  // POSIX only: the stable files rendered with <B> exist on Linux and macOS (Windows copies its files as they are)
  it.skipIf(OS === 'windows')('the stable files are rendered with install.json’s base — the <B> install.sh wrote — not the canonical path: uninstall still knows its command and app entry', async () => {
    const elsewhere = path.join(w.world, 'elsewhere', 'share');
    await fsp.mkdir(path.dirname(elsewhere), { recursive: true });
    await fsp.rename(w.data, elsewhere);
    await fsp.symlink(elsewhere, w.data);
    const real = path.join(elsewhere, 'halugraph');
    const file = path.join(w.base, INSTALL_JSON);
    await fsp.writeFile(file, `${JSON.stringify({ ...JSON.parse(await fsp.readFile(file, 'utf8')), base: w.base }, null, 2)}\n`);
    await publish(B, 200);
    const r = await run('now', { appDir: path.join(real, 'versions', A) });
    expect(r.err).toEqual([]);
    expect(await readCurrent(real)).toBe(B);
    const launcher = await fsp.readFile(path.join(real, 'halugraph'), 'utf8');
    expect(launcher).toContain(`# ${B}`);
    expect(launcher).toContain(`B=${shQuote(w.base)}`);
    expect(await fsp.readFile(path.join(real, 'uninstall.sh'), 'utf8')).toContain(`B=${shQuote(w.base)}`);
    if (OS === 'linux') {
      const entry = await fsp.readFile(path.join(w.data, 'applications', 'halugraph.desktop'), 'utf8');
      expect(entry).toContain(`Comment=${B}`); // refreshed: it carried this <B>'s Exec line
      expect(entry).toContain(`Exec=${desktopEntryExec(`${w.base}/halugraph`)} --desktop`);
    }
  });

  it.skipIf(OS === 'windows')('a base that names another folder is not used (the canonical <B> renders)', async () => {
    const file = path.join(w.base, INSTALL_JSON);
    await fsp.writeFile(file, `${JSON.stringify({ ...JSON.parse(await fsp.readFile(file, 'utf8')), base: path.join(w.world, 'not-this') }, null, 2)}\n`);
    await publish(B, 200);
    expect((await run('now')).code).toBe(0);
    expect(await fsp.readFile(path.join(w.base, 'halugraph'), 'utf8')).toContain(`B=${shQuote(fs.realpathSync(w.base))}`);
  });
});

describe('runUpdate — the clean-up after a switch', () => {
  it("removes an old version folder; keeps current, the one replaced, a live instance's and one holding a project", async () => {
    await writePayload(v('0.0.8-aaaaaaa'), {
      release: '0.0.8-aaaaaaa',
      seq: 10,
      os: KIT,
    });
    await writePayload(v('0.0.9-bbbbbbb'), {
      release: '0.0.9-bbbbbbb',
      seq: 20,
      os: KIT,
    });
    await writePayload(v('0.0.7-ccccccc'), {
      release: '0.0.7-ccccccc',
      seq: 5,
      os: KIT,
    });
    await fsp.writeFile(path.join(v('0.0.7-ccccccc'), '.hlg'), 'name: oops\n');
    await publish(B, 200);
    await run('now', {
      liveInstances: async () => [{ app: v('0.0.9-bbbbbbb') }, { app: path.join(w.world, 'some checkout') }],
    });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, '0.0.7-ccccccc', '0.0.9-bbbbbbb', B].sort());
  });

  it('keeps the version folder this updater itself runs from', async () => {
    await publish(B, 200);
    await run('now'); // runs from A; current = B
    await publish(C, 300);
    await run('now'); // still from A: keep = [C, B], and A is this process's own
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, B, C].sort());
    await publish('0.1.3-4d7aa94', 400);
    await run('now', { appDir: v(C) }); // from C now: A goes
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([C, '0.1.3-4d7aa94'].sort());
  });

  it('keeps every version folder while a live instance has no app', async () => {
    await writePayload(v('0.0.8-aaaaaaa'), {
      release: '0.0.8-aaaaaaa',
      seq: 10,
      os: KIT,
    });
    await publish(B, 200);
    await run('now', { liveInstances: async () => [{}] });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, '0.0.8-aaaaaaa', B].sort());
  });

  it('keeps every version folder when the live instances cannot be listed', async () => {
    await writePayload(v('0.0.8-aaaaaaa'), {
      release: '0.0.8-aaaaaaa',
      seq: 10,
      os: KIT,
    });
    await publish(B, 200);
    await run('now', {
      liveInstances: async () => Promise.reject(new Error('registry unreadable')),
    });
    expect(fs.readdirSync(path.join(w.base, 'versions')).sort()).toEqual([A, '0.0.8-aaaaaaa', B].sort());
  });

  it("Windows: the uninstall entry's DisplayVersion is set (best effort), through the injected runner", async () => {
    await publish(B, 200);
    const cmds: { file: string; args: string[] }[] = [];
    await run('now', {
      runReg: async (c) => void cmds.push(c),
      platform: process.platform,
    });
    if (process.platform === 'win32')
      expect(cmds.map((c) => c.args.slice(0, 2))).toEqual([['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\halugraph']]);
    else expect(cmds).toEqual([]);
  });
});

describe('maybeStartBackgroundUpdate', () => {
  interface Spawned {
    file: string;
    args: readonly string[];
    opts: Record<string, unknown>;
  }
  const fakeSpawn = (log: Spawned[]) =>
    ((file: string, args: readonly string[], opts: Record<string, unknown>) => {
      log.push({ file, args, opts });
      return { on: () => undefined, unref: () => undefined, pid: 1 };
    }) as unknown as typeof import('node:child_process').spawn;
  const env = () => ({ ...w.env, HALUGRAPH_NO_UPDATE: '' });

  it("spawns `node <app>/bin/halugraph.js update --auto` when due: detached, windowsHide, output to the day's desktop log, outside the version folder", async () => {
    const log: Spawned[] = [];
    expect(
      await maybeStartBackgroundUpdate(appA, env(), T0, {
        spawn: fakeSpawn(log),
      }),
    ).toBe(true);
    expect(log).toHaveLength(1);
    expect(log[0].file).toBe(process.execPath);
    expect(log[0].args).toEqual([path.join(await fsp.realpath(appA), 'bin', 'halugraph.js'), 'update', '--auto']);
    expect(log[0].opts).toMatchObject({
      detached: true,
      windowsHide: true,
      cwd: await fsp.realpath(w.base),
    });
    const stdio = log[0].opts.stdio as unknown[];
    expect(stdio[0]).toBe('ignore');
    expect(typeof stdio[1]).toBe('number');
    expect(fs.existsSync(path.join(w.hh, 'desktop', 'logs', desktopLogName(new Date(T0))))).toBe(true);
  });

  it('does not spawn when not due: HALUGRAPH_NO_UPDATE, autoUpdate off, a recent check, not an installed copy', async () => {
    const log: Spawned[] = [];
    expect(
      await maybeStartBackgroundUpdate(appA, w.env, T0, {
        spawn: fakeSpawn(log),
      }),
    ).toBe(false);
    await fsp.writeFile(
      path.join(w.base, UPDATE_STATE_JSON),
      JSON.stringify({
        lastCheck: new Date(T0 - 1000).toISOString(),
        result: 'current',
        seq: 100,
        failures: 0,
      }),
    );
    expect(
      await maybeStartBackgroundUpdate(appA, env(), T0, {
        spawn: fakeSpawn(log),
      }),
    ).toBe(false);
    await fsp.rm(path.join(w.base, UPDATE_STATE_JSON));
    await run('off');
    expect(
      await maybeStartBackgroundUpdate(appA, env(), T0, {
        spawn: fakeSpawn(log),
      }),
    ).toBe(false);
    await run('on');
    const checkout = path.join(w.world, 'checkout');
    await writePayload(checkout, { release: A, seq: 1 });
    expect(
      await maybeStartBackgroundUpdate(checkout, env(), T0, {
        spawn: fakeSpawn(log),
      }),
    ).toBe(false);
    expect(log).toEqual([]);
  });

  it('a real spawn: the child runs detached with the log as its output (the fixture exits at once; its pid is checked gone)', async () => {
    const marker = path.join(w.world, 'argv.json');
    await fsp.writeFile(
      path.join(appA, 'bin', 'halugraph.js'),
      `import { writeFileSync } from 'node:fs';\nconsole.log('updater ran');\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n`,
    );
    let pid = 0;
    const realSpawn = (await import('node:child_process')).spawn;
    const recording = ((file: string, args: readonly string[], opts: import('node:child_process').SpawnOptions) => {
      const c = realSpawn(file, args, opts);
      pid = c.pid ?? 0;
      return c;
    }) as typeof realSpawn;
    expect(await maybeStartBackgroundUpdate(appA, env(), T0, { spawn: recording })).toBe(true);
    expect(pid).toBeGreaterThan(0);
    for (let i = 0; i < 400 && (!fs.existsSync(marker) || pidAlive(pid)); i++) await new Promise((r) => setTimeout(r, 25));
    expect(JSON.parse(await fsp.readFile(marker, 'utf8'))).toEqual({
      argv: ['update', '--auto'],
      cwd: await fsp.realpath(w.base),
    });
    expect(pidAlive(pid)).toBe(false);
    expect(await fsp.readFile(path.join(w.hh, 'desktop', 'logs', desktopLogName(new Date(T0))), 'utf8')).toContain('updater ran');
  });
});

const WIN = process.platform === 'win32';
// Windows only (its locks, System32\tar.exe, cmd.exe, the registry). Elsewhere the suite is skipped and says why
// (never a silent skip); the rules it relies on are covered on every OS through their `platform` arguments
// (versions.test.ts, unpack.test.ts).
describe.skipIf(!WIN)(
  WIN
    ? 'real Windows (spec §14.10 Updates)'
    : 'real Windows (spec §14.10 Updates) — skipped: this is not Windows and no Windows machine is reachable; run it there with scripts/win-test.mjs --key installers-wp3',
  () => {
    it('unpacks with %SystemRoot%\\System32\\tar.exe, never into a running version; cleanup skips the folder in use and removes it once that stops', async () => {
      const { spawn } = await import('node:child_process');
      // a process whose working folder is version A holds it on Windows (as a server's loaded .node files do)
      const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: appA, stdio: 'ignore', windowsHide: true });
      try {
        const before = await snapshot(appA);
        await publish(B, 200);
        expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
        expect(await readCurrent(w.base)).toBe(B);
        expect(await snapshot(appA)).toEqual(before);
        await publish(C, 300);
        expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: C })]);
        // A is neither current (C) nor the one replaced (B), but in use: kept
        expect(fs.existsSync(appA)).toBe(true);
      } finally {
        holder.kill();
        await new Promise((r) => holder.once('close', r));
      }
      await publish('0.1.3-4d7aa94', 400);
      await run('now');
      expect(fs.existsSync(appA)).toBe(false);
    });

    it('replaces the stable halugraph.exe while a copy of it runs (renamed aside), and halugraph.cmd while cmd.exe runs it', async () => {
      const { spawn } = await import('node:child_process');
      // a running "halugraph.exe": a copy of node.exe waiting
      await fsp.copyFile(process.execPath, path.join(w.base, 'halugraph.exe'));
      const running = spawn(path.join(w.base, 'halugraph.exe'), ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
      try {
        await publish(B, 200);
        expect((await run('now')).out).toEqual([fillText(DESKTOP_TEXT.updateInstalled, { R: B })]);
        expect(await fsp.readFile(path.join(w.base, 'halugraph.exe'), 'utf8')).toBe(`MZ launcher ${B}\n`);
        expect(fs.readdirSync(w.base).some((n) => /^halugraph\.exe\.old-\d+$/.test(n))).toBe(true);
      } finally {
        running.kill();
        await new Promise((r) => running.once('close', r));
      }
      // the cmd file: a batch that runs node on its last line, replaced while cmd waits in it
      const cmdFile = path.join(w.base, 'bin', 'halugraph.cmd');
      const started = path.join(w.world, 'started');
      const gate = path.join(w.world, 'gate');
      const script = path.join(w.world, 'wait.cjs');
      await fsp.writeFile(
        script,
        "const fs = require('fs'); fs.writeFileSync(process.argv[2], ''); const t = setInterval(() => { if (fs.existsSync(process.argv[3])) { clearInterval(t); process.exit(7); } }, 20);\n",
      );
      await fsp.writeFile(cmdFile, `@echo off\r\n"${process.execPath}" "${script}" "${started}" "${gate}" & exit /b\r\n`);
      const cmd = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', cmdFile], { stdio: 'ignore', windowsHide: true });
      for (let i = 0; i < 400 && !fs.existsSync(started); i++) await new Promise((r) => setTimeout(r, 25)); // cmd is inside the file now
      await publish(C, 300);
      await run('now');
      await fsp.writeFile(gate, '');
      const code = await new Promise<number | null>((r) => cmd.once('close', r));
      expect(code).toBe(7);
      expect(await fsp.readFile(cmdFile, 'utf8')).toBe(`@echo off\r\nrem ${C}\r\n`);
    });

    it('sets DisplayVersion on a test uninstall key (HKCU\\Software\\halugraph-test\\…)', async () => {
      const { spawnSync } = await import('node:child_process');
      const leaf = path.basename(w.world).replace(/[^A-Za-z0-9]/g, '');
      const keyName = `HKCU\\Software\\halugraph-test\\${leaf}\\Uninstall\\halugraph`;
      await fsp.writeFile(
        path.join(w.base, INSTALL_JSON),
        JSON.stringify({
          ...(await readInstallJson(w.base)),
          uninstallKey: keyName,
        }),
      );
      try {
        await publish(B, 200);
        await run('now', { runReg: undefined });
        const q = spawnSync('reg.exe', ['query', keyName, '/v', 'DisplayVersion'], { encoding: 'utf8', windowsHide: true });
        expect(q.stdout).toContain(B);
      } finally {
        spawnSync('reg.exe', ['delete', `HKCU\\Software\\halugraph-test\\${leaf}`, '/f'], { windowsHide: true });
      }
    });
  },
);
