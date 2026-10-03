/**
 * The update manifest and the package download (spec §14.7 steps 2, 3 and 7, §14.8; installers).
 *
 * - `checkSourceUrl`: the source must be `https:`, or a loopback `http:` URL by §14.4's text rule
 *   (`isLoopbackHttpUrl`) — and that only for a test-channel payload.
 * - `fetchCapped`: Node's `fetch` with `redirect: 'error'`, `User-Agent: halugraph-updater/<R>`, an injected limit
 *   for the whole exchange, and the body read as a stream and **cut off** at the cap (a longer body fails; a
 *   `Content-Length` over the cap fails before reading).
 * - `verifyManifest`: `latest.json.sig` names its key id (`parseSignatureLine`); the id selects the key (unknown:
 *   `updateUnknownKey`); the ed25519 signature must verify over the manifest's exact bytes; then `parseManifest`.
 * - `downloadPackage`: reads the body into memory (at most the manifest's `size`, ≤ 16 MiB) with the SHA-256 computed
 *   on the way, then writes the destination (`<B>/versions/.<R>.download`) once; a short body or a mismatch writes
 *   nothing. The reader never waits for anything but the next chunk: a reader that awaited a disk write per chunk
 *   paused undici's parser, and a server that closes the connection right after the body (HTTP/1.0, python's
 *   http.server) then crashed Node 22 with an uncaught assertion (S-SEC-5).
 * Every failure is a one-line reason (the state's `error`, `updateFailed`); nothing here throws for a bad answer.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import fsp from 'node:fs/promises';
import {
  DESKTOP_TEXT,
  MANIFEST_MAX_BYTES,
  MANIFEST_PATH,
  SIGNATURE_MAX_BYTES,
  SIGNATURE_PATH,
  ed25519PublicKeyJwk,
  fillText,
  isLoopbackHttpUrl,
  parseManifest,
  parseSignatureLine,
  type Manifest,
  type ManifestFile,
  type PackageKind,
  type ReleaseKey,
} from '../../shared/desktop';

/** Each of `latest.json` and `latest.json.sig` (spec §14.7 step 2). */
export const MANIFEST_TIMEOUT_MS = 15_000;
/** The package download (step 7). */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/** `halugraph-updater/<R>` (`<R>` = the running release). */
export function updateUserAgent(release: string): string {
  return `halugraph-updater/${release}`;
}

/** null when `url` may be the update source for a payload of `channel`, else the reason. */
export function checkSourceUrl(url: string, channel: 'release' | 'test'): string | null {
  const refused = `the update source is not an https URL: ${url.slice(0, 200)}`;
  if (isLoopbackHttpUrl(url)) return channel === 'test' ? null : refused;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refused;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || !/^https:\/\//i.test(url)) return refused;
  return null;
}

/** `<source>/_/dl/…` (a trailing `/` of the source dropped). */
function sourceUrl(source: string, p: string): string {
  return source.replace(/\/+$/, '') + p;
}

export interface FetchOptions {
  /** The thing fetched, as reasons name it (`latest.json`, a package name). */
  what: string;
  /** The limit for the whole exchange, body included (injected; `MANIFEST_TIMEOUT_MS`, `DOWNLOAD_TIMEOUT_MS`). */
  timeoutMs: number;
  userAgent: string;
  /** The run's own abort (the 10-minute limit): fails with `stopped`. */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/** `status`: the HTTP status of an answer that was not 2xx. */
export type FetchResult = { ok: true; bytes: Uint8Array } | { ok: false; error: string; status?: number };

/**
 * Fetch `url` and hand each body chunk to `onChunk`; fails when the body passes `maxBytes` (cut while streaming),
 * on a redirect, an HTTP error, the limit or the run's abort.
 */
async function fetchStream(url: string, maxBytes: number, opts: FetchOptions, onChunk: (chunk: Uint8Array) => void): Promise<{ ok: true; total: number } | { ok: false; error: string; status?: number }> {
  const larger = { ok: false as const, error: `${opts.what} is larger than ${maxBytes} bytes` };
  const failed = (why: string) => ({ ok: false as const, error: `${opts.what} could not be fetched (${why})` });
  if (opts.signal?.aborted) return { ok: false, error: 'stopped' };
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([limit.signal, opts.signal]) : limit.signal;
  const why = (err: unknown): { ok: false; error: string } => {
    if (opts.signal?.aborted) return { ok: false, error: 'stopped' };
    if (limit.signal.aborted) return failed('no answer in time');
    const cause = (err as { cause?: { message?: string; code?: string } })?.cause;
    if (/redirect/i.test(cause?.message ?? '') || /redirect/i.test((err as Error)?.message ?? '')) return failed('a redirect, which is not followed');
    return failed(cause?.code ?? cause?.message ?? (err as Error)?.message ?? 'error');
  };
  try {
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)(url, { redirect: 'error', signal, headers: { 'user-agent': opts.userAgent, accept: '*/*' } });
    } catch (err) {
      return why(err);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ...failed(`HTTP ${res.status}`), status: res.status };
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      return larger;
    }
    if (!res.body) return { ok: true, total: 0 };
    const reader = res.body.getReader();
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return larger;
        }
        onChunk(value); // synchronous: the next read follows at once (see downloadPackage)
      }
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      return why(err);
    }
    return { ok: true, total };
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch `url` into memory, at most `maxBytes`. */
export async function fetchCapped(url: string, maxBytes: number, opts: FetchOptions): Promise<FetchResult> {
  const chunks: Uint8Array[] = [];
  const r = await fetchStream(url, maxBytes, opts, (c) => {
    chunks.push(c);
  });
  if (!r.ok) return r;
  return { ok: true, bytes: Buffer.concat(chunks) };
}

export type ManifestCheck = { ok: true; manifest: Manifest } | { ok: false; error: string };

/** Verify `latest.json`'s exact bytes against `latest.json.sig` with the key its id names, then parse it (§14.8). */
export function verifyManifest(bytes: Uint8Array, sigText: string, keys: readonly ReleaseKey[], opts: { need?: readonly PackageKind[]; origin?: string }): ManifestCheck {
  const sig = parseSignatureLine(sigText);
  if (!sig.ok) return sig;
  const key = keys.find((k) => k.id === sig.keyId);
  if (!key) return { ok: false, error: fillText(DESKTOP_TEXT.updateUnknownKey, { id: sig.keyId }) };
  let good = false;
  try {
    good = verify(null, bytes, createPublicKey({ key: ed25519PublicKeyJwk(key.publicKey), format: 'jwk' }), sig.signature);
  } catch {
    good = false;
  }
  if (!good) return { ok: false, error: 'the signature does not match the manifest' };
  return parseManifest(bytes, { need: opts.need, origin: opts.origin });
}

export interface ManifestFetchOptions {
  keys: readonly ReleaseKey[];
  need: readonly PackageKind[];
  userAgent: string;
  /** Each request's limit (default `MANIFEST_TIMEOUT_MS`). */
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/**
 * Fetch `<source>/_/dl/latest.json` and `.sig` and verify them; `bytes` are the manifest's exact bytes. `absent`: the
 * source serves no manifest at all (`latest.json` answered 404 — a release that went out without downloads), which
 * the updater counts as nothing new rather than a failure (S-SEC-11).
 */
export async function fetchManifest(
  source: string,
  opts: ManifestFetchOptions,
): Promise<{ ok: true; manifest: Manifest; bytes: Uint8Array } | { ok: false; error: string; absent?: true }> {
  const common = { timeoutMs: opts.timeoutMs ?? MANIFEST_TIMEOUT_MS, userAgent: opts.userAgent, signal: opts.signal, fetch: opts.fetch };
  const m = await fetchCapped(sourceUrl(source, MANIFEST_PATH), MANIFEST_MAX_BYTES, { ...common, what: 'latest.json' });
  if (!m.ok) return m.status === 404 ? { ok: false, error: m.error, absent: true } : { ok: false, error: m.error };
  const s = await fetchCapped(sourceUrl(source, SIGNATURE_PATH), SIGNATURE_MAX_BYTES, { ...common, what: 'latest.json.sig' });
  if (!s.ok) return { ok: false, error: s.error };
  let sigText: string;
  try {
    sigText = new TextDecoder('utf-8', { fatal: true }).decode(s.bytes);
  } catch {
    return { ok: false, error: 'the signature file is not UTF-8' };
  }
  const v = verifyManifest(m.bytes, sigText, opts.keys, { need: opts.need, origin: source.replace(/\/+$/, '') });
  if (!v.ok) return v;
  return { ok: true, manifest: v.manifest, bytes: m.bytes };
}

export interface DownloadOptions {
  userAgent: string;
  /** Default `DOWNLOAD_TIMEOUT_MS`. */
  timeoutMs?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/**
 * Download `url` into `dest` (replaced), at most `file.size` bytes, and check its size and SHA-256 against `file`.
 * On any failure `dest` is deleted.
 */
export async function downloadPackage(url: string, file: ManifestFile, dest: string, opts: DownloadOptions): Promise<{ ok: true } | { ok: false; error: string }> {
  const hash = createHash('sha256');
  const chunks: Uint8Array[] = [];
  const r = await fetchStream(url, file.size, { what: file.name, timeoutMs: opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS, userAgent: opts.userAgent, signal: opts.signal, fetch: opts.fetch }, (chunk) => {
    hash.update(chunk);
    chunks.push(chunk);
  });
  const fail = async (error: string) => {
    await fsp.rm(dest, { force: true }).catch(() => undefined);
    return { ok: false as const, error };
  };
  if (!r.ok) return fail(r.error === `${file.name} is larger than ${file.size} bytes` ? `${file.name} is larger than the manifest says (${file.size} bytes)` : r.error);
  if (r.total !== file.size) return fail(`${file.name} is shorter than the manifest says (${r.total} of ${file.size} bytes)`);
  if (hash.digest('hex') !== file.sha256) return fail(`the SHA-256 of ${file.name} differs from the manifest's`);
  try {
    await fsp.writeFile(dest, Buffer.concat(chunks));
  } catch (err) {
    return fail(`cannot write ${dest} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
  }
  return { ok: true };
}
