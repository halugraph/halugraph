/**
 * *(installers, spec §13.14 Downloads, §14.8)* Test-only: a `dist/downloads/` folder as `npm run package` and `npm run
 * sign-release` would leave it, signed with a **test key** (channel "test" — never the release key, spec §14.9), for the
 * gateway's tests (`downloads.test.ts`, `server.test.ts`, `../doctor.test.ts`, `../cli.test.ts`), the cloud e2e
 * (`e2e/cloud/cloud-downloads.spec.ts`) and the screenshots (`scripts/screenshots-cloud.mjs`).
 *
 * - `testReleaseKey(seed)`: a deterministic ed25519 key from a seed text (PKCS#8 of the SHA-256 of the seed), with its
 *   `ReleaseKey` (`{id, publicKey}`) — the same key every run, so nothing random enters a test.
 * - `writeTestDownloads(dir, o)`: the five files of spec §14.1 (deterministic bytes of the asked sizes), `latest.json`
 *   (one line, the spec's key order) and `latest.json.sig`; `o.manifest` edits the manifest object and
 *   `o.manifestText` its text **before** signing (a signed manifest with an extra key or kind, a missing kind …),
 *   `o.signWith` signs with another key, `o.unsigned` writes no signature.
 *
 * Never imported by production code.
 */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { formatSignatureLine, keyIdOf, PACKAGE_KINDS, packageFileName, type PackageKind, type ReleaseKey } from '../../shared/desktop';

export interface TestKey {
  privateKey: KeyObject;
  /** `{id, publicKey}`: `publicKey` the base64 of the 32 raw bytes (what `HALUGRAPH_UPDATE_KEYS` takes). */
  key: ReleaseKey;
}

/** PKCS#8 DER of an ed25519 private key without the 32-byte seed (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** A deterministic ed25519 key: its seed is the SHA-256 of `seed`. */
export function testReleaseKey(seed = 'halugraph downloads test key'): TestKey {
  const raw = createHash('sha256').update(seed, 'utf8').digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { x: string };
  const publicKey = Buffer.from(jwk.x, 'base64url').toString('base64');
  return { privateKey, key: { id: keyIdOf(publicKey), publicKey } };
}

/** `latest.json.sig` for `bytes`: `ed25519 <keyId> <base64>` + LF. */
export function signManifest(bytes: Uint8Array, k: TestKey): string {
  return formatSignatureLine(k.key.id, new Uint8Array(sign(null, bytes, k.privateKey)));
}

/** Small default sizes (fast tests); the e2e and the screenshots ask for realistic ones. */
export const TEST_PACKAGE_SIZES: Readonly<Record<PackageKind, number>> = { 'windows-setup': 3000, windows: 2900, macos: 2100, linux: 2000, 'install-sh': 120 };

/** Realistic sizes: about what spec §14.1 expects (the Windows note then says 3.4 MB). */
export const REALISTIC_PACKAGE_SIZES: Readonly<Record<PackageKind, number>> = { 'windows-setup': 3_412_345, windows: 3_356_789, macos: 2_101_234, linux: 2_098_765, 'install-sh': 14_321 };

/** Deterministic bytes of a package: a text header naming it, then a pattern; exactly `size` bytes. */
export function testPackageBytes(kind: PackageKind, release: string, size: number): Buffer {
  const head = kind === 'install-sh' ? `#!/bin/sh\n# halugraph ${release} test install.sh (not a real installer)\necho "halugraph test install.sh"\nexit 1\n` : `halugraph ${release} ${kind} — a test package, not a real one\n`;
  const out = Buffer.alloc(size, kind === 'install-sh' ? 0x23 /* # */ : 0);
  const k = PACKAGE_KINDS.indexOf(kind) + 1;
  if (kind !== 'install-sh') for (let i = 0; i < size; i++) out[i] = (i * 31 + k * 7) & 0xff;
  Buffer.from(head, 'utf8').copy(out, 0, 0, Math.min(size, Buffer.byteLength(head)));
  if (kind === 'install-sh' && size > 0) out[size - 1] = 0x0a;
  return out;
}

export interface TestDownloadsOptions {
  /** Default `0.7.0-abc1234`; `version` is the part before the last `-`. */
  release?: string;
  seq?: number;
  key?: TestKey;
  sizes?: Partial<Record<PackageKind, number>>;
  /** Replace a file's bytes (the manifest names these bytes). */
  bytes?: Partial<Record<PackageKind, Buffer>>;
  /** Edit the manifest object before it is written and signed. */
  manifest?: (m: Record<string, unknown>) => Record<string, unknown>;
  /** Edit the manifest's text before it is signed (e.g. pad it past 64 KiB). */
  manifestText?: (text: string) => string;
  /** Sign with this key instead (an unknown key, a key that does not match). */
  signWith?: TestKey;
  /** No `latest.json.sig` (an unsigned build). */
  unsigned?: boolean;
}

export interface TestDownloadFile {
  kind: PackageKind;
  name: string;
  size: number;
  sha256: string;
  bytes: Buffer;
}

export interface TestDownloads {
  dir: string;
  release: string;
  seq: number;
  key: TestKey;
  manifestBytes: Buffer;
  signature: string | null;
  files: TestDownloadFile[];
}

/** Write a downloads folder into `dir` (created when missing). */
export async function writeTestDownloads(dir: string, o: TestDownloadsOptions = {}): Promise<TestDownloads> {
  const release = o.release ?? '0.7.0-abc1234';
  const version = release.slice(0, release.lastIndexOf('-'));
  const seq = o.seq ?? 1_791_012_345;
  const key = o.key ?? testReleaseKey();
  await fs.mkdir(dir, { recursive: true });
  const files: TestDownloadFile[] = [];
  for (const kind of PACKAGE_KINDS) {
    const bytes = o.bytes?.[kind] ?? testPackageBytes(kind, release, o.sizes?.[kind] ?? TEST_PACKAGE_SIZES[kind]);
    const name = packageFileName(release, kind);
    await fs.writeFile(path.join(dir, name), bytes);
    files.push({ kind, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), bytes });
  }
  let manifest: Record<string, unknown> = {
    schema: 1,
    seq,
    release,
    version,
    commit: release.slice(release.lastIndexOf('-') + 1),
    node: 22,
    files: files.map((f) => ({ kind: f.kind, name: f.name, size: f.size, sha256: f.sha256 })),
  };
  if (o.manifest) manifest = o.manifest(manifest);
  let text = JSON.stringify(manifest);
  if (o.manifestText) text = o.manifestText(text);
  const manifestBytes = Buffer.from(text, 'utf8');
  await fs.writeFile(path.join(dir, 'latest.json'), manifestBytes);
  let signature: string | null = null;
  if (!o.unsigned) {
    signature = signManifest(manifestBytes, o.signWith ?? key);
    await fs.writeFile(path.join(dir, 'latest.json.sig'), signature);
  }
  return { dir, release, seq, key, manifestBytes, signature, files };
}
