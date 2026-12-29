/**
 * The ACL (spec §13.3): who may sign in, their role and their limits.
 *
 * * `parseAcl(text, limitsMax, kind)` (pure): YAML under a strict schema — `version: 1` and `users:` only. The kind
 *   follows `auth:` of cloud.yaml (spec §13.3 "Two ways to sign in"; default `github`), and an entry of the other kind
 *   makes the file invalid (with what to write instead):
 *   * `github`: each user `github` (required), `id`, `role`;
 *   * `password` (the ACL is also the password file): each user `login` (required; `LOGIN_RE`, it becomes a URL) and
 *     `password` (a scrypt hash, `passwords.ts`: format and bounds checked here; absent: that user cannot sign in
 *     yet), `role`; admins need no id;
 *   and in both the overridable limits `quota_gb`, `cpus`, `memory_gb`, `pids`, `max_projects`,
 *   `max_running_projects`, *(spec §13.4 Resources)* the bandwidth caps `net_down_mbit` / `net_up_mbit` (whole Mbit/s,
 *   1 up to `limits_max`; a configuration built in code without them in `limits_max` is bounded by wsd's 10000), and
 *   *(spec §13.13)* `publish` (`true` | `false` only — YAML 1.2, so `yes` / `on` are not
 *   booleans — kept as written in `AclEntry.publish`; `publishing.access` of cloud.yaml says what it means,
 *   `mayPublish` in src/cloud/publishAccess.ts). `role` is `admin` | `user` (default `user`). Unknown keys, duplicate keys, the same user
 *   twice (by login ignoring case, or by id), a GitHub admin without `id`, a limit outside `limits_max` (never
 *   clamped) or below what wsd accepts (`ACL_LIMIT_MIN`), aliases, unknown tags, several documents and a `%YAML`
 *   directive other than 1.2 (YAML 1.1 reads `0123` as octal) are errors with `line:column`. An `id` is a plain
 *   decimal number. **No error quotes any part of a password line** (a hash, or a password pasted by mistake — the
 *   errors reach the journal, the admin page, `acl check` and the audit): a YAML problem on a line that names
 *   `password` (or continues one, or holds a `password` value) says only that the line is not valid YAML, and a
 *   schema error there leaves out what it would quote; a tag anywhere is "tags (!name) are not allowed" (the YAML
 *   library's tag messages quote the text after `!`); an unknown key that is not a plain word is not shown. On **any**
 *   line the library's words are passed on only when they quote nothing (`SAFE_YAML_MESSAGES`); the others — a block
 *   scalar header with extra characters, an unknown `%` directive, a bad escape, text the lexer cannot read — get a
 *   fixed text that keeps `line:column` (`yamlProblemText`: "… (not shown)"), and an invalid login that is not one plain
 *   word is not shown: a password under a misspelled key (`passwd: |…`), on a line of its own or after the login
 *   never reaches an error.
 * * *(M7, zip; spec §13.15)* `zipLimits(config)`: the two site-wide limits of project archives (`max_zip_upload_mb`,
 *   `download_gb_per_day`) in bytes for `GET /_/api/me` — never in a decision's limits (they go to wsd, whose
 *   `ensure_workspace` takes exactly its own keys) and never ACL keys (an entry naming one is invalid).
 * * *(halugraph AI, spec §13.3, §13.17)* Both kinds also take `ai_daily_usd`: a YAML number 0 … 1000 with at
 *   most 2 decimals (US dollars per UTC day; 0 = off for this user) or the word `default` (cloud.yaml's
 *   `ai.daily_usd_per_user`); `"5"`, `true` and `Default` are refused. Kept as written in `AclEntry.aiDailyUsd`;
 *   `aiBudgetFor` (src/cloud/aiAccess.ts) says what it means with `ai.access`. A budget, not a limit: never sent to
 *   wsd, never part of the fingerprint (a revoke stands when it is added or changed).
 * * Standing denials (spec §13.3): `setRevocations` (fed by the revocation sweep, `revoke.ts`) names the ids a
 *   `users revoke` marker denies — pending, or applied while the user's own entry is what it was then
 *   (`aclEntryFingerprint`: what the entry says, not its comments; an ACL that cannot be read or is invalid changes
 *   nothing), so an edit of anyone else's entry — another user's `acl passwd` — never lifts it. `decide` denies them
 *   (`cloud-acl-denied`) for every caller: logins, every request, WebSocket rechecks, the workspace manager's limits
 *   and starts.
 * * `decideAcl(acl, identity, config)` (pure): an entry with `id` matches only that id — whatever the login, so a
 *   GitHub rename keeps access, and the pinned login used by another id is `cloud-acl-id-mismatch`; an entry without
 *   `id` matches the login ignoring case (a renamed user is denied until the ACL is updated); else
 *   `cloud-acl-denied`. A password entry matches a password user (an id of the password range, 2^50 + n) by login
 *   ignoring case, and a GitHub entry only a GitHub user — so after a switch of `auth:` no old session of the other
 *   kind keeps access under the same login. Limits are `config.limits` with the entry's overrides, in bytes
 *   (`CloudLimits`); an allowed decision carries the entry's `publish` key as written and *(halugraph AI)*
 *   `aiDailyMicroUsd` — its `ai_daily_usd` in micro-USD, or `default` — each absent when the entry has none.
 * * `createAclSource`: the file must be a regular file (not a symbolic link) of at most 1 MiB, owned by root (with
 *   `insecure_dev` also the current user), not writable by group or others — with `auth: password` (a password file)
 *   not readable by others either — and UTF-8. It is re-read on every
 *   `reload()` (every login attempt) and when its `(dev, ino, size, mtime, ctime, mode, uid)` changes (checked every
 *   10 s). Reloads are single flight: one read at a time, and the callers that come during a read share the next one
 *   (made after their call), so a burst of attempts never queues reads. An invalid file never allows anything: a login decides against the fresh load (→ `cloud-acl-invalid`),
 *   existing sessions against the last valid load. `onChange` hears every load whose result differs.
 *   *(spec §13.3 Sign-up with a CD-Key)* A change of the accounts reaches the last valid load also while acl.yaml is invalid
 *   (`onChange` then hears the invalid load again): a deletion, a new password or a block never waits for its repair.
 *
 * Diagnostic codes (spec Appendix A.5): `cloud-acl-invalid`, `cloud-acl-denied`, `cloud-acl-id-mismatch`.
 */
import { constants as FS } from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import { isMap, isScalar, isSeq, LineCounter, parseDocument, visit, type Node as YamlNode, type Pair, type Scalar, type YAMLMap } from 'yaml';
import type { CloudLimits } from '../../shared/cloudApi';
import { normalizeLogin } from '../../shared/cloudNames';
import type { Acl, AclDecision, AclEntry, AclLoad, AclSource, Clock, CloudConfig, GithubIdentity, LimitsOverride, SignupAccountView, SignupConfig, SignupView } from '../contracts';
import { ACL_AI_DAILY_USD_MAX, ACL_LIMIT_MIN, ACL_LIMITS, aiDailyUsdProblem, NET_MBIT_BOUND } from '../aclLimits';
import { downloadBytesPerDay, zipUploadMaxBytes } from '../config';
import { errCode } from './files';
import { isPasswordUserId, parsePasswordHash, PASSWORD_ID_BASE } from './passwords';
import { viewOf, type AccountsReader } from './signupStore';
import { realTimers, type Timers } from './timers';

export { ACL_AI_DAILY_USD_MAX, ACL_LIMIT_MIN };

export const ACL_MAX_BYTES = 1024 * 1024;
export const ACL_CHECK_INTERVAL_MS = 10_000;

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

type LimitsMax = CloudConfig['limitsMax'];

/** Which entries an ACL holds (cloud.yaml `auth:`, spec §13.3). */
export type AclKind = CloudConfig['auth'];

const LIMIT_KEYS = ACL_LIMITS.map((l) => l.yaml);
const USER_KEYS: Record<AclKind, string[]> = {
  github: ['github', 'id', 'role', 'publish', 'ai_daily_usd', ...LIMIT_KEYS],
  password: ['login', 'password', 'role', 'publish', 'ai_daily_usd', ...LIMIT_KEYS],
};
/** The keys of the other kind, and what to say about them. */
const OTHER_KIND: Record<AclKind, Record<string, string>> = {
  github: {
    login: 'login: and password: are for auth: password (cloud.yaml); with auth: github name each user with github: <login>',
    password: 'login: and password: are for auth: password (cloud.yaml); with auth: github name each user with github: <login>',
  },
  password: {
    github: 'github: is for auth: github; this ACL is a password file (auth: password in cloud.yaml): name each user with login: and password:',
    id: 'id: is for GitHub users (auth: github); with auth: password a user is its login',
  },
};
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

/** What a YAML problem on a password line says instead of the library's text (which may quote the line). */
const PASSWORD_LINE_PROBLEM = 'password: not valid YAML here (the value is not shown); write the hash made by halugraph-cloud acl passwd';
const TAG_PROBLEM = 'tags (!name) are not allowed in the ACL';
const TAG_CODES = new Set(['TAG_RESOLVE_FAILED', 'BAD_TAG', 'BAD_COLLECTION_TYPE']);

/** The token types the YAML library names in its messages (`yaml` CST `tokenType`, and the CST node types). */
const TOKEN_TYPE =
  '(?:byte-order-mark|doc-mode|doc-start|doc-end|flow-error-end|scalar|space|comment|newline|seq-item-ind|explicit-key-ind|' +
  'map-value-ind|flow-map-start|flow-map-end|flow-seq-start|flow-seq-end|comma|directive-line|alias|anchor|tag|' +
  'single-quoted-scalar|double-quoted-scalar|block-scalar-header|block-scalar|block-map|block-seq|flow-collection|document|directive|error)';
/**
 * The YAML library's messages that never quote the source (each a fixed text, or one that names only a token type, a
 * flow collection's kind or an indicator character). Every other message — "Block scalar header includes extra
 * characters: |<text>", "Unknown directive %<text>", "Invalid escape sequence \<text>", "Not a YAML token: <text>" … —
 * is replaced by a fixed text (`yamlProblemText`), so a password pasted under a misspelled key (`passwd: |…`) or on
 * a line of its own (`%…`) never reaches the journal, the admin page, `acl check`, doctor or the audit.
 */
const SAFE_YAML_MESSAGES: readonly RegExp[] = [
  /^Map keys must be unique$/,
  /^Implicit keys need to be on a single line$/,
  /^Implicit keys of flow sequence pairs need to be on a single line$/,
  /^Implicit map keys need to be followed by map values$/,
  /^Nested mappings are not allowed in compact mappings$/,
  /^A block sequence may not be used as an implicit map key$/,
  /^All (mapping|sequence) items must start at the same column$/,
  /^Sequence item without - indicator$/,
  /^Tabs are not allowed as indentation$/,
  /^Missing closing ("|')quote$/,
  /^Comments must be separated from other tokens by white space characters$/,
  /^A node can have at most one (anchor|tag)$/,
  /^(Anchor|Alias) cannot be an empty string$/,
  /^(Anchor|Alias) ending in : is ambiguous$/,
  /^An alias node must not specify any properties$/,
  /^Missing directives-end(\/doc-start)? indicator line$/,
  /^Block collection cannot start on same line with directives-end marker$/,
  /^Unexpected doc-end without preceding document$/,
  /^Unexpected block-seq-ind on same line with key$/,
  /^Source contains multiple documents; please use YAML\.parseAllDocuments\(\)$/,
  /^Block collections are not allowed within flow collections$/,
  /^Block scalar values in collections must be indented$/,
  /^Block scalars with more-indented leading empty lines must use an explicit indentation indicator$/,
  /^Block scalar lines must not be less indented than their (explicit indentation indicator|first line)$/,
  /^Block scalar header not found$/,
  /^Flow end indicator should be more indented than parent$/,
  /^Flow (map|sequence) (must end|in block collection must be sufficiently indented and end) with a [\]}]$/,
  /^(Unexpected ,|Unexpected empty item|Missing space after :) in flow (map|sequence)$/,
  /^Missing (,|, or :) between flow (map|sequence) items$/,
  /^Unexpected [,?:-] in (flow map|flow sequence|collection)$/,
  /^Plain value cannot start with (a tab character|flow indicator character ,|directive indicator character %|block scalar indicator [|>]|reserved character [@`])$/,
  new RegExp(`^Unexpected ${TOKEN_TYPE} (at node end|token)$`),
  // the parser's own errors add the token's text: shown only when it is one indicator character
  new RegExp(`^Unexpected ${TOKEN_TYPE} token in YAML (stream|document)(: "[\\]\\[{},:?|>-]")?$`),
  new RegExp(`^Expected a flow scalar value, but found: ${TOKEN_TYPE}$`),
  new RegExp(`^Unsupported token (\\(type: ${TOKEN_TYPE}\\)|${TOKEN_TYPE})$`),
  /^The : indicator must be at most 1024 chars after the start of an implicit (block mapping|flow sequence) key$/,
  /^Map comment with trailing content$/,
  /^With stringKeys, all keys must be strings$/,
];

/** What a YAML problem says: the library's own words when they quote nothing (`SAFE_YAML_MESSAGES`), else a fixed text. */
export function yamlProblemText(code: string, message: string): string {
  if (SAFE_YAML_MESSAGES.some((re) => re.test(message))) return message;
  if (code === 'BAD_DIRECTIVE') return 'a directive the ACL does not take (not shown): it allows only %YAML 1.2';
  if (code === 'BAD_DQ_ESCAPE') return 'an escape sequence (\\…) that is not valid in a double-quoted string (not shown)';
  if (code === 'UNEXPECTED_TOKEN' && message.startsWith('Block scalar header')) return 'a block scalar header (| or >) with extra characters (not shown)';
  const what = /^[A-Z][A-Z_]{0,39}$/.test(code) ? code.toLowerCase().replace(/_/g, ' ') : 'a problem';
  return `not valid YAML here (${what}; the text is not shown)`;
}

/**
 * The lines of `src` (1-based) that may hold a password: every line that names `password` (any case, any style), and
 * the lines that continue it (more indented, until the indentation is back at the key's), plus the lines of every
 * `password` value the document holds. An error on them never quotes the source (a password pasted by mistake).
 */
function passwordLines(src: string, lc: LineCounter, doc: ReturnType<typeof parseDocument> | null): Set<number> {
  const lines = src.split('\n');
  const out = new Set<number>();
  const indent = (l: string) => /^[ \t]*/.exec(l)![0].length;
  for (let i = 0; i < lines.length; i++) {
    if (!/password/i.test(lines[i])) continue;
    out.add(i + 1);
    const at = indent(lines[i]);
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || indent(lines[j]) > at); j++) out.add(j + 1);
  }
  if (doc)
    visit(doc, {
      Pair(_k, pair) {
        const k = pair.key as YamlNode | null;
        const v = pair.value as YamlNode | null;
        if (!isScalar(k) || typeof k.value !== 'string' || !/password/i.test(k.value)) return;
        const from = offsetOf(k);
        const to = v?.range?.[2] ?? v?.range?.[1];
        if (from === undefined) return;
        const last = lc.linePos(Math.max(from, to ?? from)).line;
        for (let l = lc.linePos(from).line; l <= last; l++) out.add(l);
      },
    });
  return out;
}

export function parseAcl(text: string, limitsMax: LimitsMax, kind: AclKind = 'github'): AclParse {
  const lc = new LineCounter();
  const src = text.startsWith('﻿') ? text.slice(1) : text;
  let doc: ReturnType<typeof parseDocument> | null = null;
  let secretLines: Set<number> | null = null;
  const fail = (message: string, offset?: number): AclParse => {
    if (offset === undefined) return { ok: false, error: message };
    const { line, col } = lc.linePos(offset);
    return { ok: false, error: `${line}:${col}: ${message}`, line, column: col };
  };
  /** Whether a problem from `from` to `to` touches a password line (worked out only when there is a problem). */
  const onSecretLine = (from: number, to: number = from): boolean => {
    const lines = (secretLines ??= passwordLines(src, lc, doc));
    const last = lc.linePos(Math.max(from, to)).line;
    for (let l = lc.linePos(from).line; l <= last; l++) if (lines.has(l)) return true;
    return false;
  };
  try {
    doc = parseDocument(src, { lineCounter: lc, uniqueKeys: true, strict: true, prettyErrors: false, version: '1.2' });
  } catch {
    // the message may quote the text
    return fail('the ACL is not valid YAML');
  }
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) {
    // the library's messages may quote the source: never a tag, never a password line
    if (TAG_CODES.has(problem.code) || /\btags?\b/i.test(problem.message)) return fail(TAG_PROBLEM, problem.pos[0]);
    if (onSecretLine(problem.pos[0], problem.pos[1])) return fail(PASSWORD_LINE_PROBLEM, problem.pos[0]);
    return fail(yamlProblemText(problem.code, problem.message.replace(/ at line \d+, column \d+:?[\s\S]*$/, '')), problem.pos[0]);
  }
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
    return { ok: true, acl: readAcl(doc.contents as YamlNode, limitsMax, kind) };
  } catch (e) {
    if (!(e instanceof SchemaError)) throw e;
    // what a message quotes from a password line (a flow mapping on one line) is left out
    if (e.message.includes('"') && e.offset !== undefined && onSecretLine(e.offset)) return fail(e.message.replace(/"(?:[^"\\]|\\.)*"/g, '(not shown)'), e.offset);
    return fail(e.message, e.offset);
  }
}

function keyName(pair: Pair, allowed: string[]): string {
  const k = pair.key as YamlNode | null;
  if (!isScalar(k) || typeof k.value !== 'string') throw new SchemaError('every key must be a plain word', offsetOf(k) ?? offsetOf(pair.value as YamlNode));
  if (!allowed.includes(k.value)) {
    // a key that is no plain word is not quoted (it may be a password pasted on its own line)
    if (!/^(<<|[A-Za-z][A-Za-z_-]{0,39})$/.test(k.value)) throw new SchemaError(`unknown key (not shown: keys here are plain words; allowed: ${allowed.join(', ')})`, offsetOf(k));
    throw new SchemaError(`unknown key ${JSON.stringify(k.value)} (allowed: ${allowed.join(', ')})`, offsetOf(k));
  }
  return k.value;
}

function readAcl(root: YamlNode, limitsMax: LimitsMax, kind: AclKind): Acl {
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
    const entry = readUser(item, limitsMax, offsetOf(users), kind);
    const name = entryLogin(entry);
    const lower = name.toLowerCase();
    if (byLogin.has(lower)) throw new SchemaError(`the user ${JSON.stringify(name)} is listed twice (logins are compared ignoring case)`, offsetOf(item));
    byLogin.set(lower, true);
    if (entry.id !== undefined) {
      if (byId.has(entry.id)) throw new SchemaError(`id ${entry.id} is listed twice`, offsetOf(item));
      byId.set(entry.id, true);
    }
    out.push(entry);
  }
  return { version: 1, users: out };
}

/** The login an entry names (GitHub's or a password user's). */
export function entryLogin(e: AclEntry): string {
  return e.github ?? e.login ?? '';
}

/**
 * A login that is not valid, as an error shows it: quoted when it is one plain word (a typo), else not shown — a
 * password pasted after the login (`login: alice hunter2`, from a list of "user password" lines) never reaches an error.
 */
function shownLogin(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}$/.test(value) ? JSON.stringify(value) : 'the value (not shown: a login is one word)';
}

function readUser(item: YamlNode | null, limitsMax: LimitsMax, fallback: number | undefined, kind: AclKind): AclEntry {
  const first = kind === 'password' ? 'login' : 'github';
  if (!isMap(item)) throw new SchemaError(`each user must be a mapping like "- ${first}: <login>"`, offsetOf(item) ?? fallback);
  const map = item as YAMLMap;
  let github: string | undefined;
  let login: string | undefined;
  let password: string | undefined;
  let id: number | undefined;
  let role: AclEntry['role'] = 'user';
  let publish: boolean | undefined;
  let aiDailyUsd: number | 'default' | undefined;
  const overrides: LimitsOverride = {};
  for (const pair of map.items) {
    const key = pair.key as YamlNode | null;
    if (isScalar(key) && typeof key.value === 'string' && Object.hasOwn(OTHER_KIND[kind], key.value)) throw new SchemaError(OTHER_KIND[kind][key.value], offsetOf(key));
    const k = keyName(pair, USER_KEYS[kind]);
    const v = pair.value as YamlNode | null;
    const at = offsetOf(v) ?? offsetOf(pair.key as YamlNode);
    const value = isScalar(v) ? v.value : undefined;
    if (k === 'login') {
      if (typeof value !== 'string') throw new SchemaError('login must be a string (quote a login that looks like a number: login: "123")', at);
      if (normalizeLogin(value) === null)
        throw new SchemaError(`${shownLogin(value)} is not a valid login (lower-case letters, digits and hyphens, at most 39, it becomes a URL)`, at);
      login = value;
    } else if (k === 'password') {
      // the message never quotes the value (a hash, or a password pasted by mistake)
      const parsed = parsePasswordHash(isScalar(v) ? value : undefined);
      if (!parsed.ok) throw new SchemaError(parsed.error, at);
      password = value as string;
    } else if (k === 'github') {
      if (typeof value !== 'string') throw new SchemaError('github must be a string (quote a login that looks like a number: github: "123")', at);
      if (normalizeLogin(value) === null) throw new SchemaError(`${shownLogin(value)} is not a GitHub login`, at);
      github = value;
    } else if (k === 'id') {
      const source = isScalar(v) && v.type === 'PLAIN' ? (v as Scalar & { source?: unknown }).source : undefined;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || typeof source !== 'string' || !/^[1-9][0-9]*$/.test(source))
        throw new SchemaError('id must be the numeric GitHub id (a plain whole number ≥ 1, no leading zeros)', at);
      id = value;
    } else if (k === 'role') {
      if (value !== 'admin' && value !== 'user') throw new SchemaError('role must be admin or user', at);
      role = value;
    } else if (k === 'publish') {
      // YAML 1.2: only true / false (yes, on, 1, "true" are not)
      if (typeof value !== 'boolean') throw new SchemaError('publish must be true or false', at);
      publish = value;
    } else if (k === 'ai_daily_usd') {
      aiDailyUsd = readAiDailyUsd(value, at);
    } else {
      const spec = ACL_LIMITS.find((l) => l.yaml === k)!;
      const max = limitsMax[spec.key] ?? NET_MBIT_BOUND;
      const min = ACL_LIMIT_MIN[spec.key];
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new SchemaError(`${k} must be a number between ${min} and ${max}`, at);
      if (spec.integer && !Number.isInteger(value)) throw new SchemaError(`${k} must be a whole number between ${min} and ${max}`, at);
      if (value < min || value > max)
        throw new SchemaError(`${k} must be between ${min} and ${max} (wsd's minimum, limits_max of cloud.yaml); it is ${value}`, at);
      overrides[spec.key] = value;
    }
  }
  // the optional keys as written: absent when the entry has none
  const withOptional = (e: AclEntry): AclEntry => ({ ...e, ...(publish === undefined ? {} : { publish }), ...(aiDailyUsd === undefined ? {} : { aiDailyUsd }) });
  if (kind === 'password') {
    if (login === undefined) throw new SchemaError('a user needs login: <name> (and password: <hash>, made by halugraph-cloud acl passwd)', offsetOf(item));
    return withOptional(password === undefined ? { login, role, overrides } : { login, password, role, overrides });
  }
  if (github === undefined) throw new SchemaError('a user needs github: <login>', offsetOf(item));
  if (role === 'admin' && id === undefined) throw new SchemaError(`the admin ${JSON.stringify(github)} needs an id (admins are pinned by their numeric GitHub id)`, offsetOf(item));
  return withOptional(id === undefined ? { github, role, overrides } : { github, id, role, overrides });
}

/**
 * *(halugraph AI, spec §13.3, §13.17)* An entry's `ai_daily_usd`: a YAML number from 0 to 1000 with at most 2
 * decimals (US dollars per UTC day; 0 = off for this user), or the word `default` (cloud.yaml's
 * `ai.daily_usd_per_user`). A text that looks like a number (`"5"`), a boolean, another case of `default` are refused;
 * the message never quotes a text (it may stand on a password line).
 */
function readAiDailyUsd(value: unknown, at: number | undefined): number | 'default' {
  const problem = aiDailyUsdProblem(value);
  if (problem) throw new SchemaError(problem, at);
  if (value === 'default') return 'default';
  // as written (−0 is 0)
  return (value as number) + 0;
}

/** *(halugraph AI)* `ai_daily_usd` in micro-USD (whole cents × 10 000, exact), or `default`. */
function aiDailyMicroUsdOf(usd: number | 'default'): number | 'default' {
  return usd === 'default' ? 'default' : Math.round(usd * 100) * 10_000 + 0;
}

/**
 * An allowed decision for `entry`: its role, its limits in bytes and, as written (absent when the entry has none),
 * (spec §13.13) its `publish` key and *(halugraph AI, spec §13.17)* its `ai_daily_usd` in micro-USD — a budget, never
 * one of the limits that go to wsd.
 */
function allowedBy(entry: AclEntry, config: Pick<CloudConfig, 'limits'>): AclDecision {
  return {
    allowed: true,
    role: entry.role,
    limits: effectiveLimits(config, entry.overrides),
    ...(entry.publish === undefined ? {} : { publish: entry.publish }),
    ...(entry.aiDailyUsd === undefined ? {} : { aiDailyMicroUsd: aiDailyMicroUsdOf(entry.aiDailyUsd) }),
  };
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
    // the bandwidth caps (Mbit/s): only when set, an absent one is no cap
    ...(l.netDownMbit !== undefined ? { netDownMbit: l.netDownMbit } : {}),
    ...(l.netUpMbit !== undefined ? { netUpMbit: l.netUpMbit } : {}),
  };
}

/**
 * *(M7, zip; spec §13.9, §13.15)* The site-wide limits of project archives in bytes — `limits.max_zip_upload_mb` and
 * `limits.download_gb_per_day` (absent: 95 MiB, 10 GB) —, which `GET /_/api/me` adds to the user's `CloudLimits`. Never
 * part of an ACL decision (`effectiveLimits`): the decision's limits go to wsd, whose `ensure_workspace` takes exactly its
 * own keys, and neither is an ACL override.
 */
export function zipLimits(config: Pick<CloudConfig, 'limits'>): Required<Pick<CloudLimits, 'maxZipUploadBytes' | 'downloadBytesPerDay'>> {
  return { maxZipUploadBytes: zipUploadMaxBytes(config.limits), downloadBytesPerDay: downloadBytesPerDay(config.limits) };
}

export function decideAcl(acl: Acl, identity: GithubIdentity, config: Pick<CloudConfig, 'limits'>): AclDecision {
  const lower = identity.login.toLowerCase();
  if (isPasswordUserId(identity.id)) {
    // a password user: only a password entry, by login
    const entry = acl.users.find((e) => e.login !== undefined && e.github === undefined && e.login.toLowerCase() === lower);
    if (entry) return allowedBy(entry, config);
    return { allowed: false, code: 'cloud-acl-denied', reason: `${identity.login} is not in the ACL` };
  }
  // a GitHub user: only GitHub entries (and never an id of the password range)
  const github = acl.users.filter((e): e is AclEntry & { github: string } => e.github !== undefined);
  if (identity.id >= PASSWORD_ID_BASE) return { allowed: false, code: 'cloud-acl-denied', reason: `${identity.login} is not in the ACL` };
  const byId = github.find((e) => e.id !== undefined && e.id === identity.id);
  if (byId) return allowedBy(byId, config);
  const byLogin = github.find((e) => e.github.toLowerCase() === lower);
  if (byLogin && byLogin.id === undefined) return allowedBy(byLogin, config);
  if (byLogin)
    return {
      allowed: false,
      code: 'cloud-acl-id-mismatch',
      reason: `the ACL pins ${byLogin.github} to the GitHub id ${byLogin.id}, but this login now belongs to the id ${identity.id}`,
    };
  return { allowed: false, code: 'cloud-acl-denied', reason: `${identity.login} is not in the ACL` };
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * *(spec §13.3 Sign-up with a CD-Key)* The ACL with the accounts made with a CD-Key. acl.yaml always wins, and an account is never
 * more than `role: user`:
 *
 * | acl.yaml | account | result |
 * |---|---|---|
 * | no entry | yes | the account, limits from `signup:` |
 * | an entry with a hash | any | the entry alone |
 * | `role: user` without a hash | yes | the account's password; each limit, `publish` and `ai_daily_usd`: the entry's, else `signup:`'s |
 * | `role: admin` without a hash | yes | no entry: nobody signs in, and a session of the account never becomes an admin's |
 * | no entry, or one without a hash | blocked, or deleted | no entry: denied everywhere |
 */
export function mergeAccounts(
  acl: Acl,
  view: { accounts: readonly Pick<SignupAccountView, 'login' | 'password' | 'blocked'>[]; deleted: readonly { login: string }[] },
  signup: Pick<SignupConfig, 'limits' | 'publish' | 'aiDailyUsd'>,
): Acl {
  const byLogin = new Map(view.accounts.map((a) => [a.login.toLowerCase(), a]));
  const deleted = new Set(view.deleted.map((d) => d.login.toLowerCase()));
  const own = (login: string, password: string, entry?: AclEntry): AclEntry => {
    const publish = entry?.publish ?? signup.publish;
    const aiDailyUsd = entry?.aiDailyUsd ?? signup.aiDailyUsd;
    return {
      login,
      password,
      role: 'user',
      overrides: { ...signup.limits, ...entry?.overrides },
      ...(publish === undefined ? {} : { publish }),
      ...(aiDailyUsd === undefined ? {} : { aiDailyUsd }),
      source: 'signup',
    };
  };
  const users: AclEntry[] = [];
  for (const e of acl.users) {
    const key = e.github === undefined ? e.login?.toLowerCase() : undefined;
    const a = key === undefined ? undefined : byLogin.get(key);
    if (key !== undefined) byLogin.delete(key);
    if (e.password !== undefined || (!a && !(key !== undefined && deleted.has(key)))) users.push(e);
    else if (a && !a.blocked && e.role === 'user') users.push(own(e.login!, a.password, e));
  }
  for (const a of byLogin.values()) if (!a.blocked) users.push(own(a.login, a.password));
  return { version: 1, users };
}

/**
 * *(spec §13.3 Sign-up with a CD-Key)* A valid load of acl.yaml with the accounts of `data` (null: none could be read yet), as the
 * gateway and the host commands use it. Without `signup:` in cloud.yaml no account is merged.
 *
 * Nobody signs in through an entry without a password, but a session made with an account's password matches it by login. So
 * while the accounts are not known such an entry counts for nobody, and without `signup:` an admin's does not when the login
 * signed up (or that is not known); `file` keeps the entries as written. A load where nothing is left out is returned as it is.
 */
export function withAccounts(load: AclLoad, signup: SignupConfig | null | undefined, data: { revision: number; view: Omit<SignupView, 'file'> } | null, problem?: string): AclLoad {
  if (!load.ok) return load;
  const bare = (e: AclEntry) => e.login !== undefined && e.github === undefined && e.password === undefined;
  if (!signup) {
    const signedUp = data ? new Set([...data.view.accounts, ...data.view.deleted].map((a) => a.login)) : null;
    const users = load.acl.users.filter((e) => !(bare(e) && e.role === 'admin' && (signedUp === null || signedUp.has(e.login!.toLowerCase()))));
    return users.length === load.acl.users.length ? load : { ...load, file: load.acl, acl: { version: 1, users } };
  }
  return {
    ...load,
    file: load.acl,
    acl: data ? mergeAccounts(load.acl, data.view, signup) : { version: 1, users: load.acl.users.filter((e) => !bare(e)) },
    ...(data ? { accountsRevision: data.revision } : { accountsUnknown: true as const }),
    ...(problem === undefined ? {} : { accountsProblem: problem }),
  };
}

export interface AclSourceOptions {
  path: string;
  config: CloudConfig;
  clock: Clock;
  log: (line: string) => void;
  checkIntervalMs?: number;
  timers?: Timers;
  /** Tests: how the file is read (default `readAclFile`). */
  readFile?: typeof readAclFile;
  /**
   * *(spec §13.3 Sign-up with a CD-Key)* The accounts made with a CD-Key: merged into every load while cloud.yaml has `signup:`
   * (`mergeAccounts`), else read only for `signupView`.
   */
  accounts?: AccountsReader;
}

type FileRead = { ok: true; bytes: Buffer; key: string } | { ok: false; error: string; key: string; bytes?: Buffer };

function statKey(st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: bigint; uid: bigint }): string {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode, st.uid].join(':');
}

/**
 * Open and check the ACL file (see the module header). With `kind` `password` the file is also the password file and
 * must not be readable by others either (any local account could guess its hashes offline).
 */
export async function readAclFile(path: string, insecureDev: boolean, kind: AclKind = 'github', currentUid = process.getuid?.()): Promise<FileRead> {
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
    if (kind === 'password' && (Number(st.mode) & 0o004) !== 0)
      return { ok: false, error: `${path}: readable by others; a password file must not be (chmod 0640)`, key };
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
  /** SHA-256 of the ACL file when it was applied (null: none could be read) — kept for the record, decides nothing. */
  aclSha256: string | null;
  /**
   * `aclEntryFingerprint` of the user's own entry when the marker was applied (`'none'`: they had none); absent while
   * no valid ACL could be read since — then the marker stands until the sweep records it.
   */
  entry?: string;
}

/**
 * The entry that decides `identity` (as `decideAcl` finds it: a password user's entry by login; a GitHub user's entry
 * by id, else by login), as a SHA-256 of what it says — login (lower case), id, password hash, role, limits and
 * *(spec §13.13)* `publish` when written (an entry without it hashes as before the key existed); never its comments,
 * spacing or key order, and *(halugraph AI, spec §13.3)* never `ai_daily_usd` (a budget, not access: adding or
 * changing it never lifts a revoke) — or `'none'` when there is none. A `users revoke` stands until this changes, so
 * an edit of anyone else's entry (another user's `acl passwd`) never lifts it (spec §13.3).
 */
export function aclEntryFingerprint(acl: Acl, identity: GithubIdentity): string {
  const lower = identity.login.toLowerCase();
  let entry: AclEntry | undefined;
  if (isPasswordUserId(identity.id)) entry = acl.users.find((e) => e.login !== undefined && e.github === undefined && e.login.toLowerCase() === lower);
  else if (identity.id < PASSWORD_ID_BASE) {
    const github = acl.users.filter((e) => e.github !== undefined);
    entry = github.find((e) => e.id !== undefined && e.id === identity.id) ?? github.find((e) => e.github!.toLowerCase() === lower);
  }
  if (!entry) return 'none';
  // (spec §13.3 Sign-up with a CD-Key) an account's entry: its login and password only, so a change of signup: in cloud.yaml, or of
  // the limits the operator gives the person, never lifts a revoke
  if (entry.source === 'signup') return createHash('sha256').update(JSON.stringify(['signup', entry.login!.toLowerCase(), entry.password])).digest('hex');
  const limits = Object.keys(entry.overrides)
    .sort()
    .map((k) => [k, entry.overrides[k as keyof LimitsOverride]]);
  const canonical: unknown[] = [entry.github?.toLowerCase() ?? null, entry.login?.toLowerCase() ?? null, entry.id ?? null, entry.password ?? null, entry.role, limits];
  // (spec §13.13) appended only when written: an entry without it keeps the fingerprint of the releases before it, so
  // an upgrade never lifts a standing revoke
  if (entry.publish !== undefined) canonical.push(['publish', entry.publish]);
  // (halugraph AI, spec §13.3) entry.aiDailyUsd is never part of it: a budget, not access
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * `aclEntryFingerprint` in a load; undefined when it cannot tell: not a valid ACL, or *(spec §13.3 Sign-up with a CD-Key)* the
 * accounts are not known (`accountsUnknown`) and acl.yaml has no password for this login, so an account may be what decides it.
 */
export function entryFingerprintIn(load: AclLoad | null | undefined, identity: GithubIdentity): string | undefined {
  if (!load || !load.ok) return undefined;
  if (load.accountsUnknown && isPasswordUserId(identity.id)) {
    const lower = identity.login.toLowerCase();
    if (!load.acl.users.some((e) => e.login?.toLowerCase() === lower && e.password !== undefined)) return undefined;
  }
  return aclEntryFingerprint(load.acl, identity);
}

export interface LocalAclSource extends AclSource {
  checkNow(): Promise<void>;
  /** Replace the standing `users revoke` denials (by GitHub id). */
  setRevocations(m: ReadonlyMap<number, StandingRevocation>): void;
}

/**
 * Whether a revoke marker still denies, given the user's entry now (`entryFingerprintIn`; undefined: no valid ACL to
 * tell, which changes nothing): pending, not recorded yet, or the same entry as when it was applied.
 */
export function revocationStands(r: StandingRevocation, entryNow: string | undefined): boolean {
  return !r.handled || r.entry === undefined || entryNow === undefined || r.entry === entryNow;
}

type ValidLoad = AclLoad & { ok: true };

export function createAclSource(o: AclSourceOptions): LocalAclSource {
  const timers = o.timers ?? realTimers;
  let current: AclLoad = { ok: false, error: `${o.path}: not loaded yet`, loadedAt: o.clock.now() };
  let lastValid: ValidLoad | null = null;
  /** `accountsState()` of the accounts merged into `lastValid`. */
  let validAccounts = '';
  let lastKey: string | null = null;
  let signature: string | null = null;
  const listeners = new Set<(load: AclLoad) => void>();
  const readFile = o.readFile ?? readAclFile;
  let closed = false;
  let revoked: ReadonlyMap<number, StandingRevocation> = new Map();
  /** The last good read of the accounts (kept through damage), its problem now, and the key of the last read. */
  let accounts: { revision: number; sha256: string; view: Omit<SignupView, 'file'> } | null = null;
  let accountsProblem: string | null = null;
  let accountsKey: string | null = null;

  async function readAccounts(): Promise<void> {
    if (!o.accounts) return;
    const r = await o.accounts.read();
    accountsKey = r.key;
    if (r.ok) {
      if (accountsProblem !== null) o.log('acl: the accounts made with a CD-Key can be read again');
      accountsProblem = null;
      if (!accounts || accounts.sha256 !== r.sha256) accounts = { revision: r.data.revision, sha256: r.sha256, view: viewOf(r.data) };
      return;
    }
    if (accountsProblem !== r.error) o.log(`acl: the accounts made with a CD-Key cannot be used: ${r.error}${accounts ? ' (the last good ones stay in force)' : ''}`);
    accountsProblem = r.error;
  }

  async function load(): Promise<AclLoad> {
    const fromFile = await loadFile();
    await readAccounts();
    if (!o.accounts || !fromFile.ok) return fromFile;
    return merge(o.config.signup ? { ...fromFile, loadedAt: o.clock.now() } : fromFile);
  }

  /** `l` (acl.yaml alone) with the accounts read last: with `loadedAt` now, a session made from now on was made knowing them. */
  const merge = (l: ValidLoad) => withAccounts(l, o.config.signup, accounts, accountsProblem ?? undefined) as ValidLoad;
  /** What `merge` adds, to tell whether a load is still current. */
  const accountsState = () => (o.config.signup ? `${accounts ? accounts.revision : 'unknown'}:${accounts?.sha256 ?? ''}` : '');

  /**
   * acl.yaml is invalid, so its last valid version stays in force for the sessions that exist; a change of the accounts must
   * reach them all the same (a deletion, a new password, a block). → whether one did.
   */
  function refreshLastValid(): boolean {
    if (!lastValid?.file || validAccounts === accountsState()) return false;
    const { ok, file, sha256 } = lastValid;
    const next = merge({ ok, acl: file, sha256, loadedAt: o.clock.now() });
    lastValid = next;
    validAccounts = accountsState();
    o.log(`acl: accounts revision ${next.accountsRevision ?? 'unknown'} merged into the last valid ${o.path}`);
    return true;
  }

  async function loadFile(): Promise<AclLoad> {
    const file = await readFile(o.path, o.config.insecureDev, o.config.auth ?? 'github');
    // `loadedAt` is when the read finished: a session made at or after it was made knowing this load (revoke.ts ends
    // a changed password's sessions made before the load that brought the change)
    const now = o.clock.now();
    lastKey = file.key;
    if (!file.ok) return { ok: false, error: file.error, loadedAt: now };
    const sha256 = createHash('sha256').update(file.bytes).digest('hex');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes);
    } catch {
      return { ok: false, error: `${o.path}: is not UTF-8 text`, sha256, loadedAt: now };
    }
    const parsed = parseAcl(text, o.config.limitsMax, o.config.auth ?? 'github');
    if (!parsed.ok) return { ok: false, error: parsed.line === undefined ? `${o.path}: ${parsed.error}` : `${o.path}:${parsed.error}`, sha256, loadedAt: now };
    return { ok: true, acl: parsed.acl, sha256, loadedAt: now };
  }

  /** The read in progress, and the one that callers who came during it share (made after it ends). */
  let running: Promise<AclLoad> | null = null;
  let queued: Promise<AclLoad> | null = null;

  /**
   * Single flight: one read at a time; every caller that comes while one runs shares the next one, which starts when
   * it ends — so each caller gets a read made after its call, and a burst of sign-in attempts costs at most two reads
   * (never a queue as long as the burst).
   */
  function reload(): Promise<AclLoad> {
    if (queued) return queued;
    if (running) {
      queued = running
        .catch(() => undefined)
        .then(() => {
          queued = null;
          return start();
        });
      return queued;
    }
    return start();
  }

  function start(): Promise<AclLoad> {
    const p = readOnce().finally(() => {
      if (running === p) running = null;
    });
    running = p;
    return p;
  }

  function readOnce(): Promise<AclLoad> {
    return (async () => {
      const next = await load();
      current = next;
      if (next.ok) {
        lastValid = next;
        validAccounts = accountsState();
      }
      const refreshed = !next.ok && refreshLastValid();
      // (spec §13.3 Sign-up with a CD-Key) with signup: also the accounts, by revision and content (a restored copy may repeat a revision)
      const withSignup = next.ok && Boolean(o.accounts && o.config.signup);
      const sig = !next.ok ? `invalid:${next.sha256 ?? ''}:${next.error}` : `ok:${next.sha256}${withSignup ? `:${accountsState()}` : ''}`;
      if (sig !== signature || refreshed) {
        const changed = sig !== signature;
        signature = sig;
        if (changed) o.log(next.ok ? `acl: loaded ${o.path} (${(next.file ?? next.acl).users.length} users, sha256 ${next.sha256})${withSignup ? `, accounts revision ${next.accountsRevision ?? 'unknown'}` : ''}` : `acl: invalid (sha256 ${next.sha256 ?? 'none'}): ${next.error}`);
        for (const cb of [...listeners]) {
          try {
            cb(next);
          } catch (e) {
            o.log(`acl: a change listener failed: ${(e as Error).message}`);
          }
        }
      }
      return next;
    })();
  }

  async function checkNow(): Promise<void> {
    if (closed) return;
    let key: string;
    try {
      key = statKey(await fsp.lstat(o.path, { bigint: true }));
    } catch (e) {
      key = errCode(e) === 'ENOENT' ? 'missing' : `error:${errCode(e)}`;
    }
    if (key !== lastKey || (o.accounts && (await o.accounts.statKey()) !== accountsKey)) await reload();
  }

  const handle = timers.setInterval(() => checkNow().catch((e) => o.log(`acl: check failed: ${(e as Error).message}`)), o.checkIntervalMs ?? ACL_CHECK_INTERVAL_MS);

  return {
    reload,
    checkNow,
    current: () => current,
    lastValid: () => lastValid,
    signupView: () => (accounts ? { file: lastValid ? (lastValid.file ?? lastValid.acl) : null, ...accounts.view } : null),
    setRevocations(m) {
      revoked = new Map(m);
    },
    decide(identity: GithubIdentity, l?: AclLoad): AclDecision {
      const use = l ?? lastValid;
      if (!use || !use.ok) return { allowed: false, code: 'cloud-acl-invalid', reason: 'the ACL is invalid; every login is denied until it is fixed' };
      const d = decideAcl(use.acl, identity, o.config);
      const r = revoked.get(identity.id);
      if (d.allowed && r && revocationStands(r, entryFingerprintIn(l ?? current, identity)))
        return { allowed: false, code: 'cloud-acl-denied', reason: `${identity.login} was revoked with halugraph-cloud users revoke (until their ACL entry changes)` };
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
