/**
 * Fetching and verifying the update manifest and downloading a package (spec §14.7 steps 2, 3, 7; §14.8), against a
 * loopback HTTP server with test keys passed as arguments. Limits (timeouts) are injected; "cut while streaming" is
 * shown by order: the server sends one byte too many and then holds the connection open, so only a reader that stops
 * at the cap can answer before the (long) timeout.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT, MANIFEST_MAX_BYTES, fillText, formatSignatureLine, manifestFileUrl, type ManifestFile } from '../../shared/desktop';
import { pathToFileURL } from 'node:url';
import { removeTree, spawnNodeWatched } from '../testSpawn';
import { checkSourceUrl, downloadPackage, fetchCapped, fetchManifest, updateUserAgent, verifyManifest } from './manifest';
import { makeTestKey, manifestText, startDlServer, type DlServer } from './updateTestKit';

let server: DlServer;
let work: string;
beforeEach(async () => {
  server = await startDlServer();
  work = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-manifest ✨ '));
});
afterEach(async () => {
  await server.close();
  await removeTree(work);
});

const R = '0.1.1-2b5ee72';
const UA = updateUserAgent('0.1.0-1a4dd61');
const LONG = 20_000; // a limit no answer here gets near; a test that waits for it fails on its message
const file = (over: Partial<ManifestFile> = {}): ManifestFile => ({ kind: 'linux', name: `halugraph-${R}-linux.tar.gz`, size: 10, sha256: 'a'.repeat(64), ...over });

describe('checkSourceUrl', () => {
  it('https is accepted on both channels', () => {
    expect(checkSourceUrl('https://halugraph.com', 'release')).toBeNull();
    expect(checkSourceUrl('https://halugraph.com/', 'test')).toBeNull();
  });
  it('a loopback http URL only on the test channel (§14.4 rule)', () => {
    for (const u of ['http://127.0.0.1:4000', 'http://localhost:9', 'http://hlg.localhost:5173', 'http://[::1]:80']) {
      expect(checkSourceUrl(u, 'test')).toBeNull();
      expect(checkSourceUrl(u, 'release')).toMatch(/not an https URL/);
    }
  });
  it('anything else is refused', () => {
    for (const u of ['http://example.com', 'http://127.1:80', 'ftp://halugraph.com', 'https://user:pw@halugraph.com', 'halugraph.com', '', 'http://LOCALHOST/']) {
      expect(checkSourceUrl(u, 'test')).not.toBeNull();
    }
  });
});

describe('fetchCapped', () => {
  it('reads a body up to the cap, sending the updater User-Agent', async () => {
    server.routes.set('/a', { body: 'x'.repeat(100) });
    const r = await fetchCapped(`${server.url}/a`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA });
    expect(r.ok && Buffer.from(r.bytes).toString()).toBe('x'.repeat(100));
    expect(server.requests[0].userAgent).toBe(UA);
  });
  it('a body one byte over the cap is cut while streaming (the server then holds the connection)', async () => {
    server.routes.set('/a', { hold: 'x'.repeat(101) });
    const r = await fetchCapped(`${server.url}/a`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA });
    expect(r).toEqual({ ok: false, error: 'a is larger than 100 bytes' });
  });
  it('a Content-Length over the cap fails before reading', async () => {
    server.routes.set('/a', { body: 'x'.repeat(200), headers: { 'content-length': '200' } });
    expect(await fetchCapped(`${server.url}/a`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA })).toEqual({ ok: false, error: 'a is larger than 100 bytes' });
  });
  it('a redirect is never followed', async () => {
    server.routes.set('/b', { body: 'ok' });
    server.routes.set('/a', { redirect: `${server.url}/b` });
    expect(await fetchCapped(`${server.url}/a`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA })).toEqual({ ok: false, error: 'a could not be fetched (a redirect, which is not followed)' });
    expect(server.requests.map((q) => q.path)).toEqual(['/a']);
  });
  it('an HTTP error status fails', async () => {
    expect(await fetchCapped(`${server.url}/missing`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA })).toEqual({ ok: false, error: 'a could not be fetched (HTTP 404)', status: 404 });
  });
  it('a server that never answers fails at the injected limit', async () => {
    server.routes.set('/slow', () => undefined);
    expect(await fetchCapped(`${server.url}/slow`, 100, { what: 'a', timeoutMs: 200, userAgent: UA })).toEqual({ ok: false, error: 'a could not be fetched (no answer in time)' });
  });
  it('a body that stalls fails at the injected limit', async () => {
    server.routes.set('/stall', { hold: 'xx' });
    expect(await fetchCapped(`${server.url}/stall`, 100, { what: 'a', timeoutMs: 200, userAgent: UA })).toEqual({ ok: false, error: 'a could not be fetched (no answer in time)' });
  });
  it('a refused connection fails', async () => {
    const url = server.url;
    await server.close();
    const r = await fetchCapped(`${url}/a`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^a could not be fetched \(/);
    server = await startDlServer(); // for afterEach
  });
  it('an abort of the run stops it with "stopped"', async () => {
    server.routes.set('/slow', () => undefined);
    const ac = new AbortController();
    const p = fetchCapped(`${server.url}/slow`, 100, { what: 'a', timeoutMs: LONG, userAgent: UA, signal: ac.signal });
    ac.abort();
    expect(await p).toEqual({ ok: false, error: 'stopped' });
  });
});

describe('verifyManifest', () => {
  const key = makeTestKey();
  const other = makeTestKey();
  const text = manifestText({ release: R, seq: 200, files: [file()] });
  const bytes = Buffer.from(text);

  it('a manifest signed by a known key verifies and parses', () => {
    const r = verifyManifest(bytes, key.sigLine(bytes), [other.key, key.key], { need: ['linux'] });
    expect(r.ok && r.manifest.release).toBe(R);
    expect(r.ok && r.manifest.seq).toBe(200);
  });
  it('an unknown key id: updateUnknownKey', () => {
    expect(verifyManifest(bytes, other.sigLine(bytes), [key.key], { need: ['linux'] })).toEqual({ ok: false, error: fillText(DESKTOP_TEXT.updateUnknownKey, { id: other.key.id }) });
  });
  it('a signature by another key under a known id does not verify', () => {
    const forged = formatSignatureLine(key.key.id, other.sign(bytes));
    expect(verifyManifest(bytes, forged, [key.key], { need: ['linux'] })).toEqual({ ok: false, error: 'the signature does not match the manifest' });
  });
  it('a signature over other bytes does not verify', () => {
    const sig = key.sigLine(Buffer.from(text.replace('"seq":200', '"seq":201')));
    expect(verifyManifest(bytes, sig, [key.key], { need: ['linux'] })).toEqual({ ok: false, error: 'the signature does not match the manifest' });
  });
  it('a malformed signature line fails with its reason', () => {
    expect(verifyManifest(bytes, 'rsa abc def\n', [key.key], {})).toEqual({ ok: false, error: 'the signature is not ed25519 (rsa)' });
    expect(verifyManifest(bytes, '', [key.key], {}).ok).toBe(false);
  });
  it('no trusted keys at all (RELEASE_KEYS empty): an unknown key', () => {
    expect(verifyManifest(bytes, key.sigLine(bytes), [], {})).toEqual({ ok: false, error: fillText(DESKTOP_TEXT.updateUnknownKey, { id: key.key.id }) });
  });
  it('a verified manifest still goes through parseManifest: schema 2 → updateTooNew with <P>', () => {
    const t2 = Buffer.from(manifestText({ release: R, seq: 200, files: [file()], schema: 2 }));
    expect(verifyManifest(t2, key.sigLine(t2), [key.key], { origin: 'http://127.0.0.1:9' })).toEqual({ ok: false, error: fillText(DESKTOP_TEXT.updateTooNew, { P: 'http://127.0.0.1:9' }), tooNew: true });
  });
  it('unknown keys and kinds in a signed manifest are ignored', () => {
    const t = Buffer.from(manifestText({ release: R, seq: 200, files: [file(), { kind: 'freebsd', name: 'x', size: 1, sha256: 'b'.repeat(64) } as unknown as ManifestFile], extra: { mirrors: ['x'] } }));
    const r = verifyManifest(t, key.sigLine(t), [key.key], { need: ['linux'] });
    expect(r.ok && r.manifest.files.map((f) => f.kind)).toEqual(['linux']);
  });
  it("the manifest must name this OS's archive", () => {
    expect(verifyManifest(bytes, key.sigLine(bytes), [key.key], { need: ['windows'] })).toEqual({ ok: false, error: 'the manifest names no windows file' });
  });
});

describe('fetchManifest', () => {
  const key = makeTestKey();
  const opts = (over = {}) => ({ keys: [key.key], need: ['linux' as const], userAgent: UA, timeoutMs: LONG, ...over });

  it('fetches latest.json and latest.json.sig from <source>/_/dl/ and verifies them', async () => {
    const text = server.publish({ key, release: R, seq: 300, packages: [{ file: file(), bytes: new Uint8Array(10) }] });
    const r = await fetchManifest(`${server.url}/`, opts());
    expect(r.ok && r.manifest.seq).toBe(300);
    expect(r.ok && Buffer.from(r.bytes).toString()).toBe(text);
    expect(server.requests.map((q) => q.path)).toEqual(['/_/dl/latest.json', '/_/dl/latest.json.sig']);
    expect(server.requests.every((q) => q.userAgent === UA)).toBe(true);
  });
  it('no latest.json at all (404) is absent — the updater counts it as nothing new (S-SEC-11); another status is a plain failure', async () => {
    expect(await fetchManifest(server.url, opts())).toEqual({ ok: false, error: 'latest.json could not be fetched (HTTP 404)', absent: true });
    server.routes.set('/_/dl/latest.json', { body: 'x', status: 503 });
    expect(await fetchManifest(server.url, opts())).toEqual({ ok: false, error: 'latest.json could not be fetched (HTTP 503)' });
  });
  it('a missing signature fails', async () => {
    server.publish({ key, release: R, seq: 300, packages: [{ file: file(), bytes: new Uint8Array(10) }] });
    server.routes.delete('/_/dl/latest.json.sig');
    expect(await fetchManifest(server.url, opts())).toEqual({ ok: false, error: 'latest.json.sig could not be fetched (HTTP 404)' });
  });
  it('a manifest of 64 KiB + 1 is cut while streaming', async () => {
    server.routes.set('/_/dl/latest.json', { hold: 'x'.repeat(MANIFEST_MAX_BYTES + 1) });
    expect(await fetchManifest(server.url, opts())).toEqual({ ok: false, error: `latest.json is larger than ${MANIFEST_MAX_BYTES} bytes` });
  });
  it('a signature file over 1 KiB is cut while streaming', async () => {
    server.publish({ key, release: R, seq: 300, packages: [{ file: file(), bytes: new Uint8Array(10) }] });
    server.routes.set('/_/dl/latest.json.sig', { hold: 'x'.repeat(1025) });
    expect(await fetchManifest(server.url, opts())).toEqual({ ok: false, error: 'latest.json.sig is larger than 1024 bytes' });
  });
  it('a redirected manifest fails', async () => {
    server.routes.set('/_/dl/latest.json', { redirect: 'https://halugraph.invalid/_/dl/latest.json' });
    expect(await fetchManifest(server.url, opts())).toEqual({ ok: false, error: 'latest.json could not be fetched (a redirect, which is not followed)' });
  });
});

describe('downloadPackage', () => {
  const bytes = Buffer.from('the package bytes, exactly as signed');
  const good = (): ManifestFile => file({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const dest = () => path.join(work, `.${R}.download`);

  it('streams the file into the destination and checks its SHA-256', async () => {
    const f = good();
    server.routes.set(new URL(manifestFileUrl(server.url, f)).pathname, { body: bytes });
    expect(await downloadPackage(manifestFileUrl(server.url, f), f, dest(), { userAgent: UA, timeoutMs: LONG })).toEqual({ ok: true });
    expect(await fsp.readFile(dest())).toEqual(bytes);
    expect(server.requests[0].userAgent).toBe(UA);
  });
  it('a body longer than the manifest says is cut while streaming, and the file deleted', async () => {
    const f = good();
    server.routes.set(new URL(manifestFileUrl(server.url, f)).pathname, { hold: Buffer.concat([bytes, Buffer.from('!')]) });
    expect(await downloadPackage(manifestFileUrl(server.url, f), f, dest(), { userAgent: UA, timeoutMs: LONG })).toEqual({
      ok: false,
      error: `${f.name} is larger than the manifest says (${f.size} bytes)`,
    });
    expect(fs.existsSync(dest())).toBe(false);
  });
  it('a truncated body fails, and the file is deleted', async () => {
    const f = good();
    server.routes.set(new URL(manifestFileUrl(server.url, f)).pathname, { body: bytes.subarray(0, 5) });
    expect(await downloadPackage(manifestFileUrl(server.url, f), f, dest(), { userAgent: UA, timeoutMs: LONG })).toEqual({
      ok: false,
      error: `${f.name} is shorter than the manifest says (5 of ${f.size} bytes)`,
    });
    expect(fs.existsSync(dest())).toBe(false);
  });
  it('a SHA-256 mismatch fails, and the file is deleted', async () => {
    const f = { ...good(), sha256: 'f'.repeat(64) };
    server.routes.set(new URL(manifestFileUrl(server.url, f)).pathname, { body: bytes });
    expect(await downloadPackage(manifestFileUrl(server.url, f), f, dest(), { userAgent: UA, timeoutMs: LONG })).toEqual({ ok: false, error: `the SHA-256 of ${f.name} differs from the manifest's` });
    expect(fs.existsSync(dest())).toBe(false);
  });
  // S-SEC-5: a server that closes the connection at the end of the body (HTTP/1.0, python's http.server) while undici's
  // parser is paused by a slow reader made Node 22 throw an uncaught AssertionError (Parser.finish: !this.paused). In
  // a child process, so a crash shows as its exit, not as this worker's
  it('16 MB from a server that closes the connection after the body (HTTP/1.0), ten times: never a crash (S-SEC-5)', async () => {
    const script = path.join(work, 'close-after-body.ts');
    await fsp.writeFile(
      script,
      `import net from 'node:net';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { downloadPackage } from ${JSON.stringify(pathToFileURL(path.join(__dirname, 'manifest.ts')).href)};
const size = 16_000_000;
const body = Buffer.alloc(size, 7);
const sha256 = createHash('sha256').update(body).digest('hex');
const server = net.createServer((sock) => {
  sock.once('data', () => {
    sock.write('HTTP/1.0 200 OK\\r\\nContent-Length: ' + size + '\\r\\nConnection: close\\r\\n\\r\\n');
    sock.end(body);
  });
});
server.listen(0, '127.0.0.1', async () => {
  const url = 'http://127.0.0.1:' + (server.address() as net.AddressInfo).port + '/x';
  let ok = 0;
  for (let i = 0; i < 10; i++) {
    const r = await downloadPackage(url, { kind: 'linux', name: 'x.tar.gz', size, sha256 }, path.join(${JSON.stringify(work)}, 'x.download'), { userAgent: 't' });
    if (r.ok) ok++;
    else console.log(r.error);
  }
  console.log('ok ' + ok);
  server.close();
});
`,
    );
    const tsx = pathToFileURL(path.join(__dirname, '..', '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const child = spawnNodeWatched(['--import', tsx, script], { cwd: work });
    let out = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (out += d));
    const code = await new Promise<number | null>((resolve) => child.on('close', (c) => resolve(c)));
    expect(out.trim(), out).toBe('ok 10');
    expect(code).toBe(0);
  }, 120_000);

  it('404, a redirect and a stall fail and leave no file', async () => {
    const f = good();
    const url = manifestFileUrl(server.url, f);
    expect(await downloadPackage(url, f, dest(), { userAgent: UA, timeoutMs: LONG })).toEqual({ ok: false, error: `${f.name} could not be fetched (HTTP 404)` });
    server.routes.set(new URL(url).pathname, { redirect: `${server.url}/elsewhere` });
    expect(await downloadPackage(url, f, dest(), { userAgent: UA, timeoutMs: LONG })).toEqual({ ok: false, error: `${f.name} could not be fetched (a redirect, which is not followed)` });
    server.routes.set(new URL(url).pathname, { hold: bytes.subarray(0, 3) });
    expect(await downloadPackage(url, f, dest(), { userAgent: UA, timeoutMs: 200 })).toEqual({ ok: false, error: `${f.name} could not be fetched (no answer in time)` });
    expect(fs.existsSync(dest())).toBe(false);
  });
});
