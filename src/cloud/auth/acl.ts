/**
 * The ACL (spec §13.3): who may sign in, their role and their limits.
 *
 * * `parseAcl(text, limitsMax)` (pure): YAML under a strict schema — `version: 1` and `users:` only; each user
 *   `github` (required), `id`, `role` (`admin` | `user`, default `user`) and the overridable limits `quota_gb`,
 *   `cpus`, `memory_gb`, `pids`, `max_projects`, `max_running_projects`. Unknown keys, duplicate keys, the same user
 *   twice (by login ignoring case, or by id), an admin without `id`, a limit outside `limits_max` (never clamped) or
 *   below what wsd accepts (`ACL_LIMIT_MIN`), aliases, unknown tags, several documents and a `%YAML` directive other
 *   than 1.2 (YAML 1.1 reads `0123` as octal) are errors with `line:column`. An `id` is a plain decimal number.
 * * Standing denials (spec §13.3): `setRevocations` (fed by the revocation sweep, `revoke.ts`) names the ids a
 *   `users revoke` marker denies — pending, or applied against the ACL file that is still in place (same SHA-256,
 *   or one that cannot be read). `decide` denies them (`cloud-acl-denied`) for every caller: logins, every request,
 *   WebSocket rechecks, the workspace manager's limits and starts.
 * * `decideAcl(acl, identity, config)` (pure): an entry with `id` matches only that id — whatever the login, so a
 *   GitHub rename keeps access, and the pinned login used by another id is `cloud-acl-id-mismatch`; an entry without
 *   `id` matches the login ignoring case (a renamed user is denied until the ACL is updated); else
 *   `cloud-acl-denied`. Limits are `config.limits` with the entry's overrides, in bytes (`CloudLimits`).
 * * `createAclSource`: the file must be a regular file (not a symbolic link) of at most 1 MiB, owned by root (with
 *   `insecure_dev` also the current user) and not writable by group or others, and UTF-8. It is re-read on every
 *   `reload()` (every login attempt) and when its `(dev, ino, size, mtime, ctime, mode, uid)` changes (checked every
 *   10 s). An invalid file never allows anything: a login decides against the fresh load (→ `cloud-acl-invalid`),
 *   existing sessions against the last valid load. `onChange` hears every load whose result differs.
 *
 * Diagnostic codes (spec Appendix A.5): `cloud-acl-invalid`, `cloud-acl-denied`, `cloud-acl-id-mismatch`.
 */
import { constants as FS } from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import { isMap, isScalar, isSeq, LineCounter, parseDocument, visit, type Node as YamlNode, type Pair, type Scalar, type YAMLMap } from 'yaml';
import type { CloudLimits } from '../../shared/cloudApi';
import { normalizeLogin } from '../../shared/cloudNames';
import type { Acl, AclDecision, AclEntry, AclLoad, AclSource, Clock, CloudConfig, GithubIdentity, LimitsOverride } from '../contracts';
import { errCode, KeyedMutex } from './files';
import { realTimers, type Timers } from './timers';

export const ACL_MAX_BYTES = 1024 * 1024;
export const ACL_CHECK_INTERVAL_MS = 10_000;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

type LimitsMax = CloudConfig['limitsMax'];

interface LimitSpec {
  yaml: string;
  key: keyof LimitsOverride;
  integer: boolean;
}

const LIMITS: LimitSpec[] = [
  { yaml: 'quota_gb', key: 'quotaGb', integer: true },
  { yaml: 'cpus', key: 'cpus', integer: false },
  { yaml: 'memory_gb', key: 'memoryGb', integer: false },
  { yaml: 'pids', key: 'pids', integer: true },
  { yaml: 'max_projects', key: 'maxProjects', integer: true },
  { yaml: 'max_running_projects', key: 'maxRunningProjects', integer: true },
];
/**
 * The smallest overrides the ACL accepts: what wsd's `ensure_workspace` check accepts (wsd/protocol.ts — cpus ≥ 0.1,
 * memory ≥ 64 MiB, pids ≥ 64, projects ≥ 1; quota a whole GiB), so a valid ACL never names a workspace that cannot
 * start (`acl.test.ts` checks the minimums against wsd's parser).
 */
export const ACL_LIMIT_MIN: Readonly<Record<keyof LimitsOverride, number>> = {
  quotaGb: 1,
  cpus: 0.1,
  memoryGb: 64 / 1024,
  pids: 64,
  maxProjects: 1,
  maxRunningProjects: 1,
};
const USER_KEYS = ['github', 'id', 'role', ...LIMITS.map((l) => l.yaml)];
const TOP_KEYS = ['version', 'users'];

export type AclParse = { ok: true; acl: Acl } | { ok: false; error: string; line?: number; column?: number };

class SchemaError extends Error {
  constructor(
    message: string,
    readonly offset?: number,
  ) {
    super(message);
  }
}

const offsetOf = (n: YamlNode | null | undefined): number | undefined => n?.range?.[0];

export function parseAcl(text: string, limitsMax: LimitsMax): AclParse {
  const lc = new LineCounter();
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  const fail = (message: string, offset?: number): AclParse => {
    if (offset === undefined) return { ok: false, error: message };
    const { line, col } = lc.linePos(offset);
    return { ok: false, error: `${line}:${col}: ${message}`, line, column: col };
  };
  let doc;
  try {
    doc = parseDocument(src, { lineCounter: lc, uniqueKeys: true, strict: true, prettyErrors: false, version: '1.2' });
  } catch (e) {
    return fail(`the ACL is not valid YAML: ${(e as Error).message}`);
  }
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) return fail(problem.message.replace(/ at line \d+, column \d+:?[\s\S]*$/, ''), problem.pos[0]);
  if (doc.directives?.yaml.explicit && doc.directives.yaml.version !== '1.2')
    return fail(`the ACL is YAML 1.2: remove the %YAML ${doc.directives.yaml.version} directive (it changes what numbers mean)`, 0);
  let aliasAt: number | undefined;
  visit(doc, {
    Alias(_k, node) {
      aliasAt = offsetOf(node);
      return visit.BREAK;
    },
  });
  if (aliasAt !== undefined) return fail('aliases (*name) are not allowed in the ACL', aliasAt);
  if (doc.contents === null || (isScalar(doc.contents) && doc.contents.value === null)) return fail('the ACL is empty (it needs version: 1 and users:)');
  try {
    return { ok: true, acl: readAcl(doc.contents as YamlNode, limitsMax) };
  } catch (e) {
    if (e instanceof SchemaError) return fail(e.message, e.offset);
    throw e;
  }
}

function keyName(pair: Pair, allowed: string[]): string {
  const k = pair.key as YamlNode | null;
  if (!isScalar(k) || typeof k.value !== 'string') throw new SchemaError('every key must be a plain word', offsetOf(k) ?? offsetOf(pair.value as YamlNode));
  if (!allowed.includes(k.value)) throw new SchemaError(`unknown key ${JSON.stringify(k.value)} (allowed: ${allowed.join(', ')})`, offsetOf(k));
  return k.value;
}

function readAcl(root: YamlNode, limitsMax: LimitsMax): Acl {
  if (!isMap(root)) throw new SchemaError('the ACL must be a mapping with version: 1 and users:', offsetOf(root));
  let version: YamlNode | undefined;
  let users: YamlNode | null | undefined;
  for (const pair of root.items) {
    const k = keyName(pair, TOP_KEYS);
    if (k === 'version') version = (pair.value ?? undefined) as YamlNode | undefined;
    else users = (pair.value ?? null) as YamlNode | null;
  }
  if (version === undefined) throw new SchemaError('version: 1 is missing', offsetOf(root));
  if (!isScalar(version) || version.value !== 1) throw new SchemaError('version must be 1', offsetOf(version));
  if (users === undefined) throw new SchemaError('users: is missing (use users: [] for nobody)', offsetOf(root));
  if (!isSeq(users)) throw new SchemaError('users must be a list (use users: [] for nobody)', offsetOf(users ?? undefined) ?? offsetOf(root));
  const out: AclEntry[] = [];
  const byLogin = new Map<string, true>();
  const byId = new Map<number, true>();
  for (const item of users.items as (YamlNode | null)[]) {
    const entry = readUser(item, limitsMax, offsetOf(users));
    const lower = entry.github.toLowerCase();
    if (byLogin.has(lower)) throw new SchemaError(`the user ${JSON.stringify(entry.github)} is listed twice (logins are compared ignoring case)`, offsetOf(item));
    byLogin.set(lower, true);
    if (entry.id !== undefined) {
      if (byId.has(entry.id)) throw new SchemaError(`id ${entry.id} is listed twice`, offsetOf(item));
      byId.set(entry.id, true);
    }
    out.push(entry);
  }
  return { version: 1, users: out };
}

function readUser(item: YamlNode | null, limitsMax: LimitsMax, fallback: number | undefined): AclEntry {
  if (!isMap(item)) throw new SchemaError('each user must be a mapping like "- github: <login>"', offsetOf(item) ?? fallback);
  const map = item as YAMLMap;
  let github: string | undefined;
  let id: number | undefined;
  let role: AclEntry['role'] = 'user';
  const overrides: LimitsOverride = {};
  for (const pair of map.items) {
    const k = keyName(pair, USER_KEYS);
    const v = pair.value as YamlNode | null;
    const at = offsetOf(v) ?? offsetOf(pair.key as YamlNode);
    const value = isScalar(v) ? v.value : undefined;
    if (k === 'github') {
      if (typeof value !== 'string') throw new SchemaError('github must be a string (quote a login that looks like a number: github: "123")', at);
      if (normalizeLogin(value) === null) throw new SchemaError(`${JSON.stringify(value)} is not a GitHub login`, at);
      github = value;
    } else if (k === 'id') {
      const source = isScalar(v) && v.type === 'PLAIN' ? (v as Scalar & { source?: unknown }).source : undefined;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || typeof source !== 'string' || !/^[1-9][0-9]*$/.test(source))
        throw new SchemaError('id must be the numeric GitHub id (a plain whole number ≥ 1, no leading zeros)', at);
      id = value;
    } else if (k === 'role') {
      if (value !== 'admin' && value !== 'user') throw new SchemaError('role must be admin or user', at);
      role = value;
    } else {
      const spec = LIMITS.find((l) => l.yaml === k)!;
      const max = limitsMax[spec.key];
      const min = ACL_LIMIT_MIN[spec.key];
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new SchemaError(`${k} must be a number between ${min} and ${max}`, at);
      if (spec.integer && !Number.isInteger(value)) throw new SchemaError(`${k} must be a whole number between ${min} and ${max}`, at);
      if (value < min || value > max)
        throw new SchemaError(`${k} must be between ${min} and ${max} (wsd's minimum, limits_max of cloud.yaml); it is ${value}`, at);
      overrides[spec.key] = value;
    }
  }
  if (github === undefined) throw new SchemaError('a user needs github: <login>', offsetOf(item));
  if (role === 'admin' && id === undefined) throw new SchemaError(`the admin ${JSON.stringify(github)} needs an id (admins are pinned by their numeric GitHub id)`, offsetOf(item));
  return id === undefined ? { github, role, overrides } : { github, id, role, overrides };
}

/** `config.limits` with the ACL's overrides, in bytes. */
export function effectiveLimits(config: Pick<CloudConfig, 'limits'>, o: LimitsOverride): CloudLimits {
  const l = { ...config.limits, ...o };
  return {
    quotaBytes: Math.round(l.quotaGb * GIB),
    cpus: l.cpus,
    memoryBytes: Math.round(l.memoryGb * GIB),
    pids: l.pids,
    maxProjects: l.maxProjects,
    maxRunningProjects: l.maxRunningProjects,
    maxAttachmentBytes: Math.round(config.limits.maxAttachmentMb * MIB),
  };
}

export function decideAcl(acl: Acl, identity: GithubIdentity, config: Pick<CloudConfig, 'limits'>): AclDecision {
  const byId = acl.users.find((e) => e.id !== undefined && e.id === identity.id);
  if (byId) return { allowed: true, role: byId.role, limits: effectiveLimits(config, byId.overrides) };
  const lower = identity.login.toLowerCase();
  const byLogin = acl.users.find((e) => e.github.toLowerCase() === lower);
  if (byLogin && byLogin.id === undefined) return { allowed: true, role: byLogin.role, limits: effectiveLimits(config, byLogin.overrides) };
  if (byLogin)
    return {
      allowed: false,
      code: 'cloud-acl-id-mismatch',
      reason: `the ACL pins ${byLogin.github} to the GitHub id ${byLogin.id}, but this login now belongs to the id ${identity.id}`,
    };
  return { allowed: false, code: 'cloud-acl-denied', reason: `${identity.login} is not in the ACL` };
}

// ---------------------------------------------------------------------------------------------------------------

export interface AclSourceOptions {
  path: string;
  config: CloudConfig;
  clock: Clock;
  log: (line: string) => void;
  checkIntervalMs?: number;
  timers?: Timers;
}

type FileRead = { ok: true; bytes: Buffer; key: string } | { ok: false; error: string; key: string; bytes?: Buffer };

function statKey(st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint; uid: bigint }): string {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode, st.uid].join(':');
}

/** Open and check the ACL file (see the module header). */
export async function readAclFile(path: string, insecureDev: boolean, currentUid = process.getuid?.()): Promise<FileRead> {
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(path, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    const code = errCode(e);
    if (code === 'ENOENT') return { ok: false, error: `${path}: the ACL file does not exist`, key: 'missing' };
    if (code === 'ELOOP') return { ok: false, error: `${path}: is a symbolic link; the ACL must be a regular file`, key: `error:${code}` };
    if (code === 'EACCES') return { ok: false, error: `${path}: cannot be read (permission denied)`, key: `error:${code}` };
    return { ok: false, error: `${path}: cannot be opened (${code ?? (e as Error).message})`, key: `error:${code}` };
  }
  try {
    const st = await fh.stat({ bigint: true });
    const key = statKey(st);
    if (!st.isFile()) return { ok: false, error: `${path}: not a regular file`, key };
    if (st.size > BigInt(ACL_MAX_BYTES)) return { ok: false, error: `${path}: larger than 1 MiB`, key };
    const uid = Number(st.uid);
    if (uid !== 0 && !(insecureDev && currentUid !== undefined && uid === currentUid))
      return { ok: false, error: `${path}: owned by uid ${uid}; the ACL must be owned by root (chown root:halugraph)`, key };
    if ((Number(st.mode) & 0o022) !== 0) return { ok: false, error: `${path}: writable by group or others (chmod 0640)`, key };
    const buf = Buffer.alloc(ACL_MAX_BYTES + 1);
    let n = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, null);
      if (bytesRead === 0) break;
      n += bytesRead;
      if (n > ACL_MAX_BYTES) return { ok: false, error: `${path}: larger than 1 MiB`, key };
    }
    return { ok: true, bytes: buf.subarray(0, n), key };
  } finally {
    await fh.close();
  }
}

/** A `users revoke` marker as the ACL source sees it (`revoke.ts` feeds them). */
export interface StandingRevocation {
  /** Applied by the gateway (else pending: denies whatever the file). */
  handled: boolean;
  /** SHA-256 of the ACL file when it was applied (null: none could be read). */
  aclSha256: string | null;
}

export interface LocalAclSource extends AclSource {
  checkNow(): Promise<void>;
  /** Replace the standing `users revoke` denials (by GitHub id). */
  setRevocations(m: ReadonlyMap<number, StandingRevocation>): void;
}

/** Whether a revoke marker still denies against the ACL file with `sha256` (undefined: it cannot be read). */
export function revocationStands(r: StandingRevocation, sha256: string | undefined): boolean {
  return !r.handled || sha256 === undefined || r.aclSha256 === sha256;
}

export function createAclSource(o: AclSourceOptions): LocalAclSource {
  const timers = o.timers ?? realTimers;
  let current: AclLoad = { ok: false, error: `${o.path}: not loaded yet`, loadedAt: o.clock.now() };
  let lastValid: (AclLoad & { ok: true }) | null = null;
  let lastKey: string | null = null;
  let signature: string | null = null;
  const listeners = new Set<(load: AclLoad) => void>();
  const mutex = new KeyedMutex();
  let closed = false;
  let revoked: ReadonlyMap<number, StandingRevocation> = new Map();

  async function load(): Promise<AclLoad> {
    const now = o.clock.now();
    const file = await readAclFile(o.path, o.config.insecureDev);
    lastKey = file.key;
    if (!file.ok) return { ok: false, error: file.error, loadedAt: now };
    const sha256 = createHash('sha256').update(file.bytes).digest('hex');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
    } catch {
      return { ok: false, error: `${o.path}: is not UTF-8 text`, sha256, loadedAt: now };
    }
    const parsed = parseAcl(text, o.config.limitsMax);
    if (!parsed.ok) return { ok: false, error: parsed.line === undefined ? `${o.path}: ${parsed.error}` : `${o.path}:${parsed.error}`, sha256, loadedAt: now };
    return { ok: true, acl: parsed.acl, sha256, loadedAt: now };
  }

  function reload(): Promise<AclLoad> {
    return mutex.run('acl', async () => {
      const next = await load();
      current = next;
      if (next.ok) lastValid = next;
      const sig = next.ok ? `ok:${next.sha256}` : `invalid:${next.sha256 ?? ''}:${next.error}`;
      if (sig !== signature) {
        signature = sig;
        o.log(next.ok ? `acl: loaded ${o.path} (${next.acl.users.length} users, sha256 ${next.sha256})` : `acl: invalid (sha256 ${next.sha256 ?? 'none'}): ${next.error}`);
        for (const cb of [...listeners]) {
          try {
            cb(next);
          } catch (e) {
            o.log(`acl: a change listener failed: ${(e as Error).message}`);
          }
        }
      }
      return next;
    });
  }

  async function checkNow(): Promise<void> {
    if (closed) return;
    let key: string;
    try {
      key = statKey(await fsp.lstat(o.path, { bigint: true }));
    } catch (e) {
      key = errCode(e) === 'ENOENT' ? 'missing' : `error:${errCode(e)}`;
    }
    if (key !== lastKey) await reload();
  }

  const handle = timers.setInterval(() => checkNow().catch((e) => o.log(`acl: check failed: ${(e as Error).message}`)), o.checkIntervalMs ?? ACL_CHECK_INTERVAL_MS);

  return {
    reload,
    checkNow,
    current: () => current,
    lastValid: () => lastValid,
    setRevocations(m) {
      revoked = new Map(m);
    },
    decide(identity: GithubIdentity, l?: AclLoad): AclDecision {
      const use = l ?? lastValid;
      if (!use || !use.ok) return { allowed: false, code: 'cloud-acl-invalid', reason: 'the ACL is invalid; every login is denied until it is fixed' };
      const d = decideAcl(use.acl, identity, o.config);
      const r = revoked.get(identity.id);
      if (d.allowed && r && revocationStands(r, (l ?? current).sha256))
        return { allowed: false, code: 'cloud-acl-denied', reason: `${identity.login} was revoked with halugraph-cloud users revoke (until the ACL file changes)` };
      return d;
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    close() {
      closed = true;
      timers.clearInterval(handle);
      listeners.clear();
    },
  };
}
