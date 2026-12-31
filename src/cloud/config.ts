/**
 * cloud.yaml (spec §13.9): snake_case in the file, `CloudConfig` in code.
 *
 * `parseCloudConfig(text, o)` is pure: strict YAML (unique keys, a bounded alias expansion), unknown keys refused with
 * the key's path (`limits.quota_gbb`), the defaults of §13.9, and the cross-field rules:
 *   - `limits.max_attachment_mb` ≤ 95 (Cloudflare refuses bodies over 100 MB) and every limit within `limits_max`;
 *   - *(M7, zip; spec §13.9, §13.15)* `limits.max_zip_upload_mb` (whole MiB 1…95) and `limits.download_gb_per_day`
 *     (whole GB 1…1000): optional, site-wide (not ACL keys, not in `limits_max`), absent = 95 MiB / 10 GB
 *     (`zipUploadMaxBytes`, `downloadBytesPerDay`); a release older than this feature refuses them as unknown keys;
 *   - *(spec §13.4)* `limits.net_down_mbit` / `net_up_mbit`: optional bandwidth caps, whole Mbit/s 1…10000 (absent = no
 *     cap), within `limits_max.net_*_mbit` (default `NET_MAX_DEFAULTS`, 1000 / 500); `firewall.extra_blocked_hosts`:
 *     at most 50 host names (`normalizeBlockedHost` of wsd/blockedHosts.ts: lower-cased, a trailing dot dropped, two
 *     labels or more, not an IP — addresses go into `extra_blocked`), none twice, → `firewall.extraBlockedHosts`
 *     (always set; `cloudConfigProblem` holds a configuration built in code to the same rules);
 *   - `backend: process` needs `insecure_dev: true`, a loopback TCP listen and `github.api_url`, `web_url` and
 *     `git_url` on loopback hosts (`isLoopbackHost`: localhost, *.localhost, 127/8, ::1 — only the fake GitHub, §13.11;
 *     an allow list, never a deny list of real GitHub names);
 *   - `insecure_dev: true` with `backend: docker` is refused in cloud.yaml: it relaxes the ACL owner rule, allows
 *     http URLs and HALUGRAPH_DEV_* secrets — never with real isolation in production (a configuration built in code,
 *     a test's, may combine them);
 *   - an `http:` public_url (or GitHub URL) needs `insecure_dev`;
 *   - `listen` is `systemd`, `unix:<absolute path>` or `<host>:<port>`;
 *   - a `preview_domain` on the public host's site needs `preview_same_site: true` (§13.7);
 *   - port 0 (`public_url: http://hlg.localhost:0`, `preview_port: 0`) only with `insecure_dev` and a TCP listen on
 *     port 0: `resolveListenPort` fills in the real port once the gateway listens (tests, `halugraph-cloud dev`);
 *   - `auth` (spec §13.3): `github` (the default; the `github:` block is required) or `password` (demos: the ACL is a
 *     password file, no GitHub App). With `password` the `github:` block may be left out: it is then `INERT_GITHUB`,
 *     whose URLs are on `.invalid` (RFC 2606: never resolves), so a stray GitHub call fails closed; the process
 *     backend's loopback rule applies to every other `github:` block, also one given next to `auth: password`. With
 *     `password` the public host must also work as an e-mail domain (`emailHostOf` of src/cloud/workspace/home.ts: a
 *     password user's `user.email` is `<login>@<public host>`, spec §13.4) — an underscore, which the URL parser
 *     accepts, is refused (`cloudConfigProblem`, also for a configuration built in code), not at every workspace start;
 *   - `project_templates` (spec §13.8 New project from a template): at most 20 `{id, title, description, repo, branch?}`
 *     (unknown keys refused): `id` a slug, unique, never `empty`; `title` ≤ 80 and `description` ≤ 500 characters;
 *     `repo` by `templateRepoProblem` (https://; http:// only on a loopback host with `insecure_dev`), a `repo` holding
 *     `<` or `>` named as the example's placeholder not filled in; `branch` `isValidBranchName`. Absent → `[]`.
 *     `cloudConfigProblem` re-checks a list built in code (the harness, `halugraph-cloud dev`);
 *   - `publish_domain` and `publishing:` (spec §13.13 Configuration) → `CloudConfig.publish` (null: off, also when only
 *     `publishing:` is there — it is checked all the same, so a typo never waits for the day the domain is set):
 *     `publish_domain` lower-cased, a trailing dot dropped, `LABEL_RE` labels, not an IP literal, exactly two labels (its
 *     own site: no published site can set cookies for a parent domain; two-part public suffixes are not supported); it
 *     must not equal, contain or be inside the public host or the preview domain, nor share a site with either (no
 *     escape hatch); `publishing.access` `acl` (default) | `everyone`, `max_sites` 1…100 (10), `max_site_mb` 1…1024 (100;
 *     `maxSiteBytes` in bytes), `max_site_files` 1…20 000 (5000), whole numbers; *(featured, spec §13.16)*
 *     `max_featured` 0…200, a whole number, optional: `maxFeatured` is set only when the key is written (readers take
 *     `featuredMax(publish)`, 50 when absent), so a cloud.yaml without it gives the configuration of before; a release
 *     older than Featured works refuses it as an unknown key. `cloudConfigProblem` repeats the domain and clash rules
 *     for a configuration built in code (the harness, `halugraph-cloud dev`), whose limits may be smaller than
 *     cloud.yaml's minimums (tests), never larger than its maximums (`maxFeatured`: absent, or 0…200 as in cloud.yaml);
 *   - *(halugraph AI, spec §13.17 Configuration)* `ai:` → `CloudConfig.ai` (absent or null: off, `null`): `access`
 *     `everyone` (default) | `acl`, `daily_usd_per_user` 0…1000 (5; 0 = off for everyone) and `daily_usd_total`
 *     0.01…100 000 (15) with at most 2 decimals → micro-USD, `model` (`isAiModel`), `thinking` minimal |
 *     low | medium | high | xhigh, or instead of `model` the list `models` (1 to 4 `{model, thinking?, note?}`, the first the
 *     default; `thinking` absent = `ai.thinking`; both keys → refused),
 *     `upstream_ip` ipv6 | ipv4, `prices` (at most 40 `{model, from, input, output, cached_input, input_audio?, cache_write?}`: `from` a
 *     real day, quoted or not, strictly increasing per model as written; prices USD per 1M tokens, above 0, at most 1000,
 *     at most 6 decimals → pico-USD per token; `input_audio` absent = `input`; sorted by (model, from); none, or none for
 *     the model on a day, is off that day — not an error), `max_output_tokens`, `context_tokens`, `max_request_mb` (→
 *     bytes), `concurrency_per_user`, `concurrency_total` (`AI_LIMITS`). Unknown keys are refused with their path —
 *     there is no key or upstream URL among them; a release older than halugraph AI refuses `ai:` itself.
 *     `cloudConfigProblem` holds an `AiConfig` built in code to the same rules (`aiProblem`), `aiConfig(over)` and
 *     `aiPrice(usd)` build one for the harness and `halugraph-cloud dev`. *(the local model)* `local`: `model`
 *     (`AI_LOCAL_SERVED_RE`), `name` (1 to 40 characters, none of OpenCode's retry or overflow words) and `context_tokens`, all
 *     required; set in the result only when written; no address among its keys, and a release from before it refuses the key;
 *   - *(spec §13.3 Sign-up with a CD-Key, §13.9)* `signup:` → `CloudConfig.signup` (absent or null: no sign-up, `null`):
 *     `open` (true), the ACL's limit keys with its bounds (`quota_gb` default 5), `publish`, `ai_daily_usd`,
 *     `reserved_logins` (at most 200 logins). Refused with `auth: github`. `cloudConfigProblem` holds a `SignupConfig` built in
 *     code to the same rules; `signupConfig(over)` builds one;
 *   - *(assistants, spec §13.19)* `assistants:` → `CloudConfig.assistants`, set only when given: `clients` (ids of
 *     `ASSISTANT_CLIENT_IDS`) and `extra` (`{name, redirect}`). No name at all, an unknown id or an address that is not one
 *     exact https address stops the start; the rules are `assistantsProblem`'s, also for a configuration built in code;
 *   - *(brands, spec §13.18)* `brand:` → `CloudConfig.brandDir`, an absolute path, set only when given. The pack itself is
 *     read by the gateway's start, `halugraph-cloud brand check` and doctor (`brandPack.ts`), never here: wsd and the AI
 *     broker read cloud.yaml too.
 *
 * `loadGatewaySecrets` reads the systemd credentials (`$CREDENTIALS_DIRECTORY/github-client-secret`, `session-key`;
 * with `auth: password` only `session-key` — the client secret is neither needed nor loaded); the `HALUGRAPH_DEV_*`
 * variables only with `insecure_dev` — any of them set without it is a startup error, also next to systemd
 * credentials. Secrets are never echoed in errors.
 *
 * `releaseName` (spec §13.9): the gateway's `version` — the container label, the image tag wsd starts,
 * `data_dir/ui/<name>/`, "outdated" — is the release name `<version>-<sha7>` (or `-nogit`) from `dist/build-info.json`
 * when running from the bundle, `<version>-dev` from the sources. `loadCloudConfig` fills it in.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { RESERVED_TEMPLATE_ID } from '../shared/cloudApi';
import { isValidBranchName, isValidSlug, normalizeLogin, previewHostId } from '../shared/cloudNames';
import { FEATURED_MAX_DEFAULT, FEATURED_MAX_LIMIT } from '../shared/featured';
import { AI_DEFAULT_MODEL, AI_LOCAL_NAME_MAX, AI_LOCAL_SERVED_RE, AI_THINKING_LEVELS, isAiModel, isAiText, isAiThinking, isUtcDay, opencodeRetriesOrCompacts, type AiPrice, type AiThinking } from '../shared/halugraphAi';
import { HALUGRAPH_VERSION } from '../shared/version';
import { DEFAULT_DOWNLOAD_GB_PER_DAY, MAX_DOWNLOAD_GB_PER_DAY, MAX_ZIP_UPLOAD_MB } from '../shared/zipRules';
import { ACL_LIMIT_MIN, ACL_LIMITS, aiDailyUsdProblem, NET_MBIT_BOUND, type LimitSpec } from './aclLimits';
import { assistantsProblem } from './assistants/clients';
import type { AiConfig, AiLocalConfig, AiModelConfig, AssistantsConfig, CloudConfig, GatewaySecrets, LimitsConfig, ListenConfig, ProjectTemplateConfig, PublishConfig, SignupConfig } from './contracts';
import { appRoot, runningFromSource } from './entry';
import { isLoopbackHost, LABEL_RE } from './loopback';
import { isTemplatePlaceholder, templateRepoProblem } from './templateRepo';
import { emailHostOf } from './workspace/home';
import { MAX_BLOCKED_HOSTS, normalizeBlockedHost } from './wsd/blockedHosts';
import { MAX_NET_MBIT } from './wsd/shaping';

export class CloudConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudConfigError';
  }
}

/** Largest cloud.yaml read (it holds no data, only settings). */
export const MAX_CONFIG_BYTES = 256 * 1024;
/** Cloudflare's free plan refuses request bodies over 100 MB (spec §13.6). */
export const MAX_ATTACHMENT_MB = 95;

/**
 * *(M7, zip; spec §13.9, §13.15)* The largest `.zip` New project accepts, in bytes: `limits.max_zip_upload_mb` (MiB,
 * 1 … 95) × 2^20, absent → 95 MiB. Site-wide: never an ACL override, never in `limits_max`.
 */
export function zipUploadMaxBytes(limits: Pick<LimitsConfig, 'maxZipUploadMb'>): number {
  return (limits.maxZipUploadMb ?? MAX_ZIP_UPLOAD_MB) * MIB;
}

/** *(M7, zip)* The Download .zip budget per user and day, in bytes: `limits.download_gb_per_day` (GB, 1 … 1000) × 10^9, absent → 10 GB. */
export function downloadBytesPerDay(limits: Pick<LimitsConfig, 'downloadGbPerDay'>): number {
  return (limits.downloadGbPerDay ?? DEFAULT_DOWNLOAD_GB_PER_DAY) * 1e9;
}

/** The two optional `limits` keys of project archives: whole numbers within their bounds (absent → not set). */
function optZipLimits(l: Obj): Pick<LimitsConfig, 'maxZipUploadMb' | 'downloadGbPerDay'> {
  const out: Pick<LimitsConfig, 'maxZipUploadMb' | 'downloadGbPerDay'> = {};
  if (l.max_zip_upload_mb !== undefined && l.max_zip_upload_mb !== null) out.maxZipUploadMb = num(l, 'max_zip_upload_mb', 'limits.max_zip_upload_mb', undefined, { min: 1, max: MAX_ZIP_UPLOAD_MB, int: true });
  if (l.download_gb_per_day !== undefined && l.download_gb_per_day !== null) out.downloadGbPerDay = num(l, 'download_gb_per_day', 'limits.download_gb_per_day', undefined, { min: 1, max: MAX_DOWNLOAD_GB_PER_DAY, int: true });
  return out;
}

/** `cloudConfigProblem`'s part for the two keys (a configuration built in code). */
function zipLimitsProblem(l: LimitsConfig): string | null {
  const v = l.maxZipUploadMb;
  if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= MAX_ZIP_UPLOAD_MB)) return `"limits.max_zip_upload_mb" must be a whole number from 1 to ${MAX_ZIP_UPLOAD_MB} (MiB)`;
  const d = l.downloadGbPerDay;
  if (d !== undefined && !(Number.isInteger(d) && d >= 1 && d <= MAX_DOWNLOAD_GB_PER_DAY)) return `"limits.download_gb_per_day" must be a whole number from 1 to ${MAX_DOWNLOAD_GB_PER_DAY} (GB)`;
  return null;
}
export const DEFAULT_CONFIG_PATH = '/etc/halugraph/cloud.yaml';

type Obj = Record<string, unknown>;

function fail(message: string): never {
  throw new CloudConfigError(message);
}

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A mapping with only `allowed` keys (unknown keys are named with their path). */
function section(parent: Obj, key: string, where: string, allowed: readonly string[]): Obj {
  const v = parent[key];
  if (v === undefined || v === null) return {};
  if (!isObj(v)) fail(`"${where}" must be a mapping (key: value)`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`unknown key "${where}.${k}"`);
  return v;
}

function bool(o: Obj, key: string, where: string, def: boolean): boolean {
  const v = o[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') fail(`"${where}" must be true or false`);
  return v;
}

function num(o: Obj, key: string, where: string, def: number | undefined, rule: { min: number; max: number; int?: boolean; minExclusive?: boolean }): number {
  const v = o[key];
  if (v === undefined || v === null) {
    if (def === undefined) fail(`"${where}" is required`);
    return def;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`"${where}" must be a number`);
  if (rule.int && !Number.isInteger(v)) fail(`"${where}" must be a whole number`);
  if (rule.minExclusive ? v <= rule.min : v < rule.min) fail(`"${where}" must be ${rule.minExclusive ? 'more than' : 'at least'} ${rule.min}`);
  if (v > rule.max) fail(`"${where}" must be at most ${rule.max}`);
  return v;
}

function hasControl(s: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(s);
}

function str(o: Obj, key: string, where: string, def?: string): string {
  const v = o[key];
  if (v === undefined || v === null) {
    if (def === undefined) fail(`"${where}" is required`);
    return def;
  }
  if (typeof v !== 'string' || v === '') fail(`"${where}" must be a non-empty text`);
  if (hasControl(v)) fail(`"${where}" contains a control character`);
  return v;
}

function absPath(o: Obj, key: string, where: string, def: string): string {
  const v = str(o, key, where, def);
  if (!v.startsWith('/')) fail(`"${where}" must be an absolute path (starting with /)`);
  return v;
}

function oneOf<T extends string>(o: Obj, key: string, where: string, def: T, values: readonly T[]): T {
  const v = str(o, key, where, def);
  if (!(values as readonly string[]).includes(v)) fail(`"${where}" must be one of ${values.join(', ')}`);
  return v as T;
}

function ipv4Cidr(s: string): { ip: string; prefix: number } | null {
  const m = /^([0-9.]+)\/(\d{1,2})$/.exec(s);
  if (!m || net.isIPv4(m[1]) === false) return null;
  const prefix = Number(m[2]);
  return prefix <= 32 ? { ip: m[1], prefix } : null;
}

/** An http(s) URL without credentials, query or fragment; returned without a trailing slash. */
function httpUrl(raw: string, where: string, opts: { pathAllowed: boolean; insecureDev: boolean }): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    fail(`"${where}" is not a URL`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') fail(`"${where}" must be an https URL`);
  if (u.protocol === 'http:' && !opts.insecureDev) fail(`"${where}" is plain http, which needs insecure_dev: true (development only)`);
  if (u.username || u.password) fail(`"${where}" must not contain credentials`);
  if (u.search || u.hash || raw.includes('?') || raw.includes('#')) fail(`"${where}" must not have a query or fragment`);
  if (!opts.pathAllowed && u.pathname !== '/') fail(`"${where}" must not have a path`);
  return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')}`;
}

function parseListen(raw: string): ListenConfig {
  if (raw === 'systemd') return { kind: 'systemd' };
  if (raw.startsWith('unix:')) {
    const p = raw.slice(5);
    if (!p.startsWith('/')) fail('"listen" unix:<path> needs an absolute path');
    return { kind: 'unix', path: p };
  }
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(raw);
  if (!m) fail('"listen" must be systemd, unix:<path> or <host>:<port>');
  const port = Number(m[2]);
  if (port > 65535) fail('"listen" has a port above 65535');
  const host = m[1].startsWith('[') ? m[1].slice(1, -1) : m[1];
  if (m[1].startsWith('[') && !net.isIPv6(host)) fail('"listen" has an invalid IPv6 address');
  return { kind: 'tcp', host, port };
}

// `isLoopbackHost` lives in the leaf module loopback.ts (templateRepo.ts uses it too); re-exported for the callers
export { isLoopbackHost };

/**
 * The `github:` block of `auth: password` when cloud.yaml has none (spec §13.3 Password sign-in): nothing in password
 * mode talks to GitHub, and should anything try, `.invalid` never resolves (RFC 2606).
 */
export const INERT_GITHUB: Readonly<CloudConfig['github']> = Object.freeze({
  appId: 0,
  appSlug: 'none',
  clientId: 'none',
  apiUrl: 'https://github.invalid',
  webUrl: 'https://github.invalid',
  gitUrl: 'https://github.invalid',
});

/** The `INERT_GITHUB` block (by value): exempt from the process backend's loopback rule. */
export function isInertGithub(g: CloudConfig['github']): boolean {
  return (Object.keys(INERT_GITHUB) as (keyof CloudConfig['github'])[]).every((k) => g[k] === INERT_GITHUB[k]);
}

export const AUTH_KINDS = ['github', 'password'] as const;

/** Why a process-backend GitHub URL is refused (it must point at the fake GitHub on this machine), or null. */
function processGithubProblem(github: CloudConfig['github'], auth: CloudConfig['auth']): string | null {
  // auth: password without a github: block: the inert one, which nothing calls (and which cannot resolve)
  if (auth === 'password' && isInertGithub(github)) return null;
  for (const [key, raw] of [
    ['api_url', github.apiUrl],
    ['web_url', github.webUrl],
    ['git_url', github.gitUrl],
  ] as const) {
    let host: string;
    try {
      host = new URL(raw).hostname;
    } catch {
      return `"github.${key}" is not a URL`;
    }
    if (!isLoopbackHost(host)) return `"backend: process" talks only to the fake GitHub on this machine (spec §13.11): github.${key} must be on a loopback host, not ${host}`;
  }
  return null;
}

/** The host's site, conservatively: its last two labels (an IP: itself). Same site ⇔ equal. */
function siteOf(host: string): string {
  if (net.isIP(host)) return host;
  const labels = host.split('.');
  return labels.slice(-2).join('.');
}

/**
 * Whether a preview host `<id>.<previewDomain>` is on the same site as `publicHost` (spec §13.7). Without the Public
 * Suffix List the registrable domain is approximated by the last two labels, which errs on "same site" (e.g. two
 * domains under co.uk) — the safe direction: it only asks for `preview_same_site: true`.
 */
export function sameSite(publicHost: string, previewDomain: string): boolean {
  return siteOf(publicHost.toLowerCase()) === siteOf(`${'a'.repeat(16)}.${previewDomain.toLowerCase()}`);
}

/** `limits_max`'s network caps when cloud.yaml names none (Mbit/s; spec §13.9): the ACL's overrides stay below them. */
export const NET_MAX_DEFAULTS = { netDownMbit: 1000, netUpMbit: 500 } as const;

/** An optional network cap of `limits:` → `{[key]: n}` or `{}` (absent = no cap). */
function optMbit<K extends 'netDownMbit' | 'netUpMbit'>(o: Obj, key: string, where: string, out: K): Partial<Record<K, number>> {
  if (o[key] === undefined || o[key] === null) return {};
  return { [out]: num(o, key, where, undefined, { min: 1, max: MAX_NET_MBIT, int: true }) } as Partial<Record<K, number>>;
}

/**
 * `firewall.extra_blocked_hosts` (spec §13.4): a list of at most `MAX_BLOCKED_HOSTS` DNS names, each lower-cased with a
 * trailing dot dropped (`normalizeBlockedHost`: LDH labels, two or more, not an IP — addresses go into
 * `extra_blocked`), none twice. Absent → [].
 */
function parseBlockedHosts(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('"firewall.extra_blocked_hosts" must be a list of host names');
  if (raw.length > MAX_BLOCKED_HOSTS) fail(`"firewall.extra_blocked_hosts" may list at most ${MAX_BLOCKED_HOSTS} names`);
  const seen = new Set<string>();
  return raw.map((x: unknown, i) => {
    const h = typeof x === 'string' ? normalizeBlockedHost(x) : null;
    if (h === null) fail(`"firewall.extra_blocked_hosts[${i}]" is not a host name (letters, digits, hyphens and dots, two labels or more; an IP address goes into firewall.extra_blocked)`);
    if (seen.has(h)) fail(`"firewall.extra_blocked_hosts[${i}]" ${h} is listed twice`);
    seen.add(h);
    return h;
  });
}

const TOP_KEYS = [
  'public_url',
  'preview_domain',
  'preview_same_site',
  'preview_port',
  'listen',
  'data_dir',
  'acl',
  'insecure_dev',
  'auth',
  'github',
  'backend',
  'docker',
  'store',
  'firewall',
  'limits',
  'limits_max',
  'capacity',
  'idle',
  'sessions',
  'project_templates',
  'publish_domain',
  'publishing',
  // (spec §13.17) a release older than halugraph AI refuses a cloud.yaml with ai: (an unknown key): the rollback order
  'ai',
  // (spec §13.3 Sign-up with a CD-Key) an older release refuses it as well
  'signup',
  'assistants',
  // (spec §13.18 Brands) an older release refuses it as well: remove the key before a rollback below brands
  'brand',
] as const;

// ---------------------------------------------------------------------------------------------------------------
// Published sites (spec §13.13 Configuration)

const MIB = 1024 * 1024;
/**
 * `publishing:`'s defaults and bounds (spec §13.13 Configuration). *(featured)* `maxFeatured`'s default is what
 * `featuredMax` reads when the key is absent; the parsed configuration never carries it (spec §13.16).
 */
export const PUBLISHING_LIMITS = {
  maxSites: { def: 10, min: 1, max: 100 },
  maxSiteMb: { def: 100, min: 1, max: 1024 },
  maxSiteFiles: { def: 5000, min: 1, max: 20_000 },
  maxFeatured: { def: FEATURED_MAX_DEFAULT, min: 0, max: FEATURED_MAX_LIMIT },
} as const;
export const PUBLISH_ACCESS = ['acl', 'everyone'] as const;
const PUBLISHING_KEYS = ['access', 'max_sites', 'max_site_mb', 'max_site_files', 'max_featured'] as const;

/**
 * A `PublishConfig` for `domain` with the defaults of §13.13 (`over` replaces them): the harness, `halugraph-cloud dev`.
 * *(featured)* No `maxFeatured` unless `over` names it, as a cloud.yaml without the key.
 */
export function publishConfig(domain: string, over: Partial<Omit<PublishConfig, 'domain'>> = {}): PublishConfig {
  return {
    domain,
    access: 'acl',
    maxSites: PUBLISHING_LIMITS.maxSites.def,
    maxSiteBytes: PUBLISHING_LIMITS.maxSiteMb.def * MIB,
    maxSiteFiles: PUBLISHING_LIMITS.maxSiteFiles.def,
    ...over,
  };
}

const PUBLISH_DOMAIN_SHAPE = '"publish_domain" must be a domain name (letters, digits, hyphens and dots; no scheme, no port)';

/**
 * Why `d` (lower case, no trailing dot) cannot be a publish domain by itself, or null: `LABEL_RE` labels, not an IP
 * literal (a last label of digits or `0x…` is an IPv4 address to a browser's URL parser), exactly two labels — its own
 * site (`siteOf(d) === d`), so no published site can set cookies for a parent domain.
 */
function publishDomainShapeProblem(d: string): string | null {
  const labels = d.split('.');
  if (d.length > 253 || !labels.every((l) => LABEL_RE.test(l))) return PUBLISH_DOMAIN_SHAPE;
  if (net.isIP(d) || /^(?:\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) return `"publish_domain" ${d} is an IP address; publishing needs a domain name of its own (spec §13.13)`;
  if (siteOf(d) !== d || labels.length !== 2) {
    return `"publish_domain" ${d} must be a registrable domain of exactly two labels, like halugraph.cc: a domain under one of your other domains would let published sites set cookies for it, and domains under a two-part public suffix (example.co.uk) are not supported in this version (spec §13.13)`;
  }
  return null;
}

/**
 * The publish domain against the public host and the preview domain (spec §13.13 startup errors): it must not equal,
 * contain or be contained in either, nor share a site with the public host or the preview hosts. No escape hatch
 * (unlike `preview_same_site`). With two labels the site rule follows from the first three; it stays as a guard.
 */
function publishDomainClash(d: string, publicHost: string, previewDomain: string): string | null {
  const bare = (h: string) => h.toLowerCase().replace(/\.$/, '');
  for (const [what, host, site] of [
    ['the public host', bare(publicHost), siteOf(bare(publicHost))],
    ['the preview domain', bare(previewDomain), siteOf(`${'a'.repeat(16)}.${bare(previewDomain)}`)],
  ] as const) {
    const relation = d === host ? 'is' : host.endsWith(`.${d}`) ? 'contains' : d.endsWith(`.${host}`) ? 'is inside' : siteOf(d) === site ? 'is on the same site as' : null;
    if (relation) return `"publish_domain" ${d} ${relation} ${what} ${host}: published sites need a registrable domain of their own, apart from halugraph and its previews (spec §13.13)`;
  }
  return null;
}

/** `publish_domain` + `publishing:` of cloud.yaml → `CloudConfig.publish` (null: off). `publishing:` is checked either way. */
function parsePublishing(root: Obj): PublishConfig | null {
  const p = section(root, 'publishing', 'publishing', PUBLISHING_KEYS);
  const accessRaw = p.access;
  if (accessRaw !== undefined && accessRaw !== null && (typeof accessRaw !== 'string' || !(PUBLISH_ACCESS as readonly string[]).includes(accessRaw))) fail(`"publishing.access" must be ${PUBLISH_ACCESS.join(' or ')}`);
  const L = PUBLISHING_LIMITS;
  const maxSites = num(p, 'max_sites', 'publishing.max_sites', L.maxSites.def, { min: L.maxSites.min, max: L.maxSites.max, int: true });
  const maxSiteMb = num(p, 'max_site_mb', 'publishing.max_site_mb', L.maxSiteMb.def, { min: L.maxSiteMb.min, max: L.maxSiteMb.max, int: true });
  const maxSiteFiles = num(p, 'max_site_files', 'publishing.max_site_files', L.maxSiteFiles.def, { min: L.maxSiteFiles.min, max: L.maxSiteFiles.max, int: true });
  // *(featured, spec §13.16)* optional: set only when written
  const featured: Pick<PublishConfig, 'maxFeatured'> =
    p.max_featured === undefined || p.max_featured === null ? {} : { maxFeatured: num(p, 'max_featured', 'publishing.max_featured', undefined, { min: L.maxFeatured.min, max: L.maxFeatured.max, int: true }) };
  if (root.publish_domain === undefined || root.publish_domain === null) return null;
  const domain = str(root, 'publish_domain', 'publish_domain').toLowerCase().replace(/\.$/, '');
  const shape = publishDomainShapeProblem(domain);
  if (shape) fail(shape);
  return { domain, access: accessRaw === 'everyone' ? 'everyone' : 'acl', maxSites, maxSiteBytes: maxSiteMb * MIB, maxSiteFiles, ...featured };
}

/**
 * `cloudConfigProblem`'s part for `publish` (spec §13.13): the domain's form and the clash rules as cloud.yaml's, the
 * access, and the limits as whole numbers of at least 1 and at most cloud.yaml's maximum (a configuration built in code
 * — a test's — may use smaller limits than cloud.yaml allows, never larger ones); *(featured, spec §13.16)*
 * `maxFeatured` absent, or a whole number 0…200 as in cloud.yaml.
 */
function publishProblem(c: CloudConfig, publicHost: string): string | null {
  const p: unknown = c.publish;
  if (p === undefined || p === null) return null;
  if (!isObj(p)) return '"publish" must be a publishing configuration (domain, access, maxSites, maxSiteBytes, maxSiteFiles)';
  if (typeof p.domain !== 'string') return PUBLISH_DOMAIN_SHAPE;
  if (p.domain !== p.domain.toLowerCase() || p.domain.endsWith('.')) return '"publish_domain" must be lower case, without a trailing dot';
  const problem = publishDomainShapeProblem(p.domain) ?? publishDomainClash(p.domain, publicHost, c.previewDomain);
  if (problem) return problem;
  if (!(PUBLISH_ACCESS as readonly unknown[]).includes(p.access)) return `"publishing.access" must be ${PUBLISH_ACCESS.join(' or ')}`;
  const whole = (v: unknown, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;
  const L = PUBLISHING_LIMITS;
  if (!whole(p.maxSites, L.maxSites.max)) return `"publishing.max_sites" must be a whole number from 1 to ${L.maxSites.max}`;
  if (!whole(p.maxSiteBytes, L.maxSiteMb.max * MIB)) return `"publishing.max_site_mb" must be from 1 to ${L.maxSiteMb.max} (MiB)`;
  if (!whole(p.maxSiteFiles, L.maxSiteFiles.max)) return `"publishing.max_site_files" must be a whole number from 1 to ${L.maxSiteFiles.max}`;
  const mf = p.maxFeatured;
  if (mf !== undefined && !(typeof mf === 'number' && Number.isInteger(mf) && mf >= L.maxFeatured.min && mf <= L.maxFeatured.max)) {
    return `"publishing.max_featured" must be a whole number from ${L.maxFeatured.min} to ${L.maxFeatured.max}`;
  }
  return null;
}

/** At most this many `project_templates` (spec §13.8). */
export const MAX_PROJECT_TEMPLATES = 20;
const TEMPLATE_KEYS = ['id', 'title', 'description', 'repo', 'branch'] as const;
const TEMPLATES_LIST = `"project_templates" must be a list of templates (${TEMPLATE_KEYS.join(', ')})`;
const TEMPLATES_MANY = `"project_templates" has more than ${MAX_PROJECT_TEMPLATES} templates`;
const templateMapping = (i: number) => `"project_templates[${i}]" must be a mapping (${TEMPLATE_KEYS.join(', ')})`;

/** The id of `project_templates[i]`: a slug, never `empty`, not in `seen` (then added). null when fine. */
function templateIdProblem(id: unknown, i: number, seen: Set<string>): string | null {
  const where = `project_templates[${i}].id`;
  if (typeof id !== 'string' || id === '') return `"${where}" must be a non-empty text`;
  if (!isValidSlug(id)) return `"${where}" must be a short name: lower-case letters, digits and hyphens (like a project name)`;
  if (id === RESERVED_TEMPLATE_ID) return `"${where}" "${RESERVED_TEMPLATE_ID}" is reserved for the built-in Empty project`;
  if (seen.has(id)) return `"${where}" ${id} is used twice`;
  seen.add(id);
  return null;
}

/**
 * The rules of one `project_templates` entry after its id (spec §13.8), in the order of the file's keys: the title
 * (≤ 80 characters) and description (≤ 500), the repository (the placeholder of the example first, then
 * `templateRepoProblem`) and the branch. null when fine.
 */
function templateEntryProblem(t: ProjectTemplateConfig, i: number, insecureDev: boolean): string | null {
  const where = `project_templates[${i}]`;
  const text = (key: 'title' | 'description', max: number): string | null => {
    const v: unknown = t[key];
    if (typeof v !== 'string' || v === '') return `"${where}.${key}" must be a non-empty text`;
    if (hasControl(v)) return `"${where}.${key}" contains a control character`;
    if ([...v].length > max) return `"${where}.${key}" must be at most ${max} characters`;
    return null;
  };
  const textProblem = text('title', 80) ?? text('description', 500);
  if (textProblem) return textProblem;
  if (typeof t.repo !== 'string' || t.repo === '') return `"${where}.repo" must be a non-empty text`;
  // before the URL rules: a URL parser would percent-encode the "<" of the shipped example into a valid URL
  if (isTemplatePlaceholder(t.repo)) return `"${where}.repo" (${t.id}) still holds a placeholder (<…>): fill in the template repository's https:// URL, or delete the entry`;
  const repoProblem = templateRepoProblem(t.repo, { allowHttp: insecureDev });
  if (repoProblem) return `"${where}.repo" ${repoProblem}`;
  if (t.branch !== undefined && (typeof t.branch !== 'string' || !isValidBranchName(t.branch))) return `"${where}.branch" is not a valid branch name`;
  return null;
}

/** `project_templates` of cloud.yaml → the entries (spec §13.8); throws with the first problem. */
function parseProjectTemplates(root: Obj, insecureDev: boolean): ProjectTemplateConfig[] {
  const raw = root.project_templates;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(TEMPLATES_LIST);
  if (raw.length > MAX_PROJECT_TEMPLATES) fail(TEMPLATES_MANY);
  const seen = new Set<string>();
  return raw.map((entry: unknown, i): ProjectTemplateConfig => {
    const where = `project_templates[${i}]`;
    if (!isObj(entry)) fail(templateMapping(i));
    for (const k of Object.keys(entry)) if (!(TEMPLATE_KEYS as readonly string[]).includes(k)) fail(`unknown key "${where}.${k}"`);
    const id = str(entry, 'id', `${where}.id`);
    const idProblem = templateIdProblem(id, i, seen);
    if (idProblem) fail(idProblem);
    const t: ProjectTemplateConfig = { id, title: str(entry, 'title', `${where}.title`), description: str(entry, 'description', `${where}.description`), repo: str(entry, 'repo', `${where}.repo`) };
    if (entry.branch !== undefined && entry.branch !== null) t.branch = str(entry, 'branch', `${where}.branch`);
    const problem = templateEntryProblem(t, i, insecureDev);
    if (problem) fail(problem);
    return t;
  });
}

/** `cloudConfigProblem`'s part for `projectTemplates` (a configuration built in code: harness, dev). */
function projectTemplatesProblem(list: unknown, insecureDev: boolean): string | null {
  if (list === undefined) return null;
  if (!Array.isArray(list)) return TEMPLATES_LIST;
  if (list.length > MAX_PROJECT_TEMPLATES) return TEMPLATES_MANY;
  const seen = new Set<string>();
  for (let i = 0; i < list.length; i++) {
    const t: unknown = list[i];
    if (!isObj(t)) return templateMapping(i);
    for (const k of Object.keys(t)) if (!(TEMPLATE_KEYS as readonly string[]).includes(k)) return `unknown key "project_templates[${i}].${k}"`;
    const problem = templateIdProblem(t.id, i, seen) ?? templateEntryProblem(t as unknown as ProjectTemplateConfig, i, insecureDev);
    if (problem) return problem;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// halugraph AI (spec §13.17 Configuration)

/**
 * `ai:`'s defaults and bounds. Money is USD in cloud.yaml and integers in `AiConfig`: budgets micro-USD
 * (at most 2 decimals: cents), prices pico-USD per token (USD per 1M tokens, at most 6 decimals: $0.75 = 750 000).
 * The code default of `daily_usd_total` stays 15 (the owner's decision; ornio's shipped cloud.yaml sets 25).
 */
export const AI_LIMITS = {
  dailyUsdPerUser: { def: 5, min: 0, max: 1000 },
  dailyUsdTotal: { def: 15, min: 0.01, max: 100_000 },
  maxOutputTokens: { def: 32_000, min: 1024, max: 65_536 },
  contextTokens: { def: 1_048_576, min: 32_768, max: 2_097_152 },
  maxRequestMb: { def: 50, min: 1, max: 100 },
  concurrencyPerUser: { def: 4, min: 1, max: 16 },
  concurrencyTotal: { def: 12, min: 1, max: 64 },
  /** Models users may choose from. */
  models: { min: 1, max: 4 },
  /** Characters of a model's note. */
  note: { max: 80 },
  /** Price entries in all models. */
  prices: { max: 40 },
  /** A price in USD per 1M tokens: above 0, at most this. */
  priceUsd: { max: 1000 },
  /** `ai.local.name`, in characters. */
  localName: { max: AI_LOCAL_NAME_MAX },
  /** `ai.local.context_tokens`: at least twice the fixed output (`AI_LOCAL_MAX_OUTPUT_TOKENS`). */
  localContextTokens: { min: 65_536, max: 2_097_152 },
} as const;
export const AI_ACCESS = ['everyone', 'acl'] as const;
export const AI_UPSTREAM_IP = ['ipv6', 'ipv4'] as const;
const AI_KEYS = ['access', 'daily_usd_per_user', 'daily_usd_total', 'model', 'models', 'thinking', 'upstream_ip', 'prices', 'max_output_tokens', 'context_tokens', 'max_request_mb', 'concurrency_per_user', 'concurrency_total', 'local'] as const;
const AI_LOCAL_KEYS = ['model', 'name', 'context_tokens'] as const;
const AI_MODEL_KEYS = ['model', 'thinking', 'note'] as const;
const AI_MODELS_LIST = `"ai.models" must be a list of ${AI_LIMITS.models.min} to ${AI_LIMITS.models.max} models (${AI_MODEL_KEYS.join(', ')})`;
const aiNoteProblem = (where: string) => `"${where}" must be a text of 1 to ${AI_LIMITS.note.max} characters without control characters`;
const isAiNote = (v: unknown): v is string => isAiText(v, AI_LIMITS.note.max) && v !== '';
const AI_PRICE_KEYS = ['model', 'from', 'input', 'output', 'cached_input', 'input_audio', 'cache_write'] as const;
const AI_PRICES_LIST = `"ai.prices" must be a list of prices (${AI_PRICE_KEYS.join(', ')})`;
const AI_PRICES_MANY = `"ai.prices" may list at most ${AI_LIMITS.prices.max} prices`;
const aiModelProblem = (where: string) => `"${where}" must be a Gemini model name such as ${AI_DEFAULT_MODEL} (gemini- and lower-case letters, digits, dots and hyphens; at most 64 characters)`;
const aiFromProblem = (where: string) => `"${where}" must be a date YYYY-MM-DD (the first UTC day of the price)`;

/** Why `ai.local`'s model or name cannot be used, or null. */
function aiLocalNamesProblem(model: unknown, name: unknown): string | null {
  if (typeof model !== 'string' || !AI_LOCAL_SERVED_RE.test(model)) {
    return '"ai.local.model" must be the name the model server serves (lower-case letters, digits, dots and hyphens; at most 58 characters; not gemini-… or local-…)';
  }
  if (!isAiText(name, AI_LIMITS.localName.max) || name === '' || name !== name.trim()) {
    return `"ai.local.name" must be a text of 1 to ${AI_LIMITS.localName.max} characters without control characters or outer spaces`;
  }
  if (opencodeRetriesOrCompacts(name, JSON.stringify(name))) {
    return '"ai.local.name" must not hold words or digits that make OpenCode repeat or compact a request (such as 429, 500 or "timeout"): refusals name the model';
  }
  return null;
}

/**
 * A cloud.yaml amount with at most `decimals` decimals, times 10^6, exactly — micro-USD for a budget in USD, pico-USD per
 * token for a price in USD per 1M tokens (a float not within 1e-6 of a whole number of 10^-`decimals` has more
 * decimals); never −0.
 */
function millionths(v: number, where: string, decimals: 2 | 6): number {
  const x = v * 10 ** decimals;
  const n = Math.round(x);
  if (Math.abs(x - n) > 1e-6) fail(`"${where}" must have at most ${decimals} decimals${decimals === 2 ? ' (cents)' : ''}`);
  return n * 10 ** (6 - decimals) + 0;
}

/** A price of `ai.prices[i]` (USD per 1M tokens, above 0, at most 1000, at most 6 decimals) in pico-USD per token. */
function aiPriceUnits(o: Obj, key: string, where: string): number {
  return millionths(num(o, key, where, undefined, { min: 0, max: AI_LIMITS.priceUsd.max, minExclusive: true }), where, 6);
}

/** `ai.prices[i].from`: a real day `YYYY-MM-DD`, quoted or not (a YAML 1.1 timestamp of a day too). */
function aiPriceDay(v: unknown, where: string): string {
  if (v === undefined || v === null) fail(`"${where}" is required`);
  // YAML 1.1 (a %YAML 1.1 directive) reads an unquoted date as a timestamp at 00:00 UTC
  const day = v instanceof Date && !Number.isNaN(v.getTime()) && v.getTime() % 86_400_000 === 0 ? v.toISOString().slice(0, 10) : v;
  if (!isUtcDay(day)) fail(aiFromProblem(where));
  return day;
}

/** The order of `AiConfig.prices`: by model, then by `from` (plain code-unit order: never `localeCompare`). */
function byModelThenFrom(a: AiPrice, b: AiPrice): number {
  if (a.model !== b.model) return a.model < b.model ? -1 : 1;
  return a.from < b.from ? -1 : a.from > b.from ? 1 : 0;
}

/** One entry of `ai.prices` (exactly its keys) → `AiPrice`; `input_audio` absent = `input`; `cache_write` absent = no surcharge. */
function parseAiPrice(entry: unknown, i: number): AiPrice {
  const where = `ai.prices[${i}]`;
  if (!isObj(entry)) fail(`"${where}" must be a mapping (${AI_PRICE_KEYS.join(', ')})`);
  for (const k of Object.keys(entry)) if (!(AI_PRICE_KEYS as readonly string[]).includes(k)) fail(`unknown key "${where}.${k}"`);
  const model = str(entry, 'model', `${where}.model`);
  if (!isAiModel(model)) fail(aiModelProblem(`${where}.model`));
  const from = aiPriceDay(entry.from, `${where}.from`);
  const inputPico = aiPriceUnits(entry, 'input', `${where}.input`);
  const outputPico = aiPriceUnits(entry, 'output', `${where}.output`);
  const cachedInputPico = aiPriceUnits(entry, 'cached_input', `${where}.cached_input`);
  const audioInputPico = entry.input_audio === undefined || entry.input_audio === null ? inputPico : aiPriceUnits(entry, 'input_audio', `${where}.input_audio`);
  const price: AiPrice = { model, from, inputPico, outputPico, cachedInputPico, audioInputPico };
  if (entry.cache_write !== undefined && entry.cache_write !== null) price.cacheWritePico = aiPriceUnits(entry, 'cache_write', `${where}.cache_write`);
  return price;
}

/**
 * `ai.prices` → `AiPrice[]` sorted by (model, from). Absent, null or `[]` → none (halugraph AI is then off, with its
 * reason — not a startup error). At most 40; each model's entries in strictly increasing `from` order as written (two
 * models may share a day).
 */
function parseAiPrices(raw: unknown): AiPrice[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(AI_PRICES_LIST);
  if (raw.length > AI_LIMITS.prices.max) fail(AI_PRICES_MANY);
  const last = new Map<string, string>();
  const prices = raw.map((entry: unknown, i) => {
    const p = parseAiPrice(entry, i);
    const before = last.get(p.model);
    if (before !== undefined && p.from <= before) fail(`"ai.prices[${i}].from" ${p.from} must be after ${before}, the ${p.model} price before it (each model's prices in date order)`);
    last.set(p.model, p.from);
    return p;
  });
  return prices.sort(byModelThenFrom);
}

/** `ai.models` → the models in the order of the file; `thinking` is what an entry without its own gets. */
function parseAiModels(raw: unknown, thinking: AiThinking): AiModelConfig[] {
  if (!Array.isArray(raw) || raw.length < AI_LIMITS.models.min || raw.length > AI_LIMITS.models.max) fail(AI_MODELS_LIST);
  const seen = new Set<string>();
  return raw.map((entry: unknown, i) => {
    const where = `ai.models[${i}]`;
    if (!isObj(entry)) fail(`"${where}" must be a mapping (${AI_MODEL_KEYS.join(', ')})`);
    for (const k of Object.keys(entry)) if (!(AI_MODEL_KEYS as readonly string[]).includes(k)) fail(`unknown key "${where}.${k}"`);
    const model = str(entry, 'model', `${where}.model`);
    if (!isAiModel(model)) fail(aiModelProblem(`${where}.model`));
    if (seen.has(model)) fail(`"${where}.model" ${model} is listed twice`);
    seen.add(model);
    const out: AiModelConfig = { model, thinking: oneOf(entry, 'thinking', `${where}.thinking`, thinking, AI_THINKING_LEVELS) };
    if (entry.note !== undefined && entry.note !== null) {
      if (!isAiNote(entry.note)) fail(aiNoteProblem(`${where}.note`));
      out.note = entry.note;
    }
    return out;
  });
}

/** `ai.local` → the local model; absent or null (all its lines commented out) → none. Every key is required. */
function parseAiLocal(a: Obj): AiLocalConfig | null {
  if (a.local === undefined || a.local === null) return null;
  const l = section(a, 'local', 'ai.local', AI_LOCAL_KEYS);
  const model = str(l, 'model', 'ai.local.model');
  const name = str(l, 'name', 'ai.local.name');
  const problem = aiLocalNamesProblem(model, name);
  if (problem) fail(problem);
  return { model, name, contextTokens: num(l, 'context_tokens', 'ai.local.context_tokens', undefined, { ...AI_LIMITS.localContextTokens, int: true }) };
}

/**
 * `ai:` of cloud.yaml → `CloudConfig.ai` (spec §13.17 Configuration). Absent or null (a bare `ai:` whose lines are
 * commented out) → null: halugraph AI off. With `models:` the result's `model` and `thinking` are the first one's. Unknown keys are refused with their path (`ai.thinkng`); money becomes
 * integers (`AI_LIMITS`). An `ai:` without prices, or without one for its model today, parses: the broker is then off
 * with its reason (`aiState`).
 */
function parseAi(root: Obj): AiConfig | null {
  if (root.ai === undefined || root.ai === null) return null;
  const a = section(root, 'ai', 'ai', AI_KEYS);
  const L = AI_LIMITS;
  const usd = (key: string, rule: { def: number; min: number; max: number }) => millionths(num(a, key, `ai.${key}`, rule.def, rule), `ai.${key}`, 2);
  const whole = (key: string, rule: { def: number; min: number; max: number }) => num(a, key, `ai.${key}`, rule.def, { ...rule, int: true });
  const model = str(a, 'model', 'ai.model', AI_DEFAULT_MODEL);
  if (!isAiModel(model)) fail(aiModelProblem('ai.model'));
  const thinking = oneOf(a, 'thinking', 'ai.thinking', 'medium', AI_THINKING_LEVELS);
  const listed = a.models !== undefined && a.models !== null;
  if (listed && a.model !== undefined && a.model !== null) fail('"ai.model" and "ai.models" cannot both be set: list every model in ai.models');
  const models = listed ? parseAiModels(a.models, thinking) : null;
  const local = parseAiLocal(a);
  return {
    access: oneOf(a, 'access', 'ai.access', 'everyone', AI_ACCESS),
    dailyBudgetMicroUsd: usd('daily_usd_per_user', L.dailyUsdPerUser),
    totalBudgetMicroUsd: usd('daily_usd_total', L.dailyUsdTotal),
    model: models?.[0].model ?? model,
    thinking: models?.[0].thinking ?? thinking,
    ...(models ? { models } : {}),
    upstreamIp: oneOf(a, 'upstream_ip', 'ai.upstream_ip', 'ipv6', AI_UPSTREAM_IP),
    prices: parseAiPrices(a.prices),
    maxOutputTokens: whole('max_output_tokens', L.maxOutputTokens),
    contextTokens: whole('context_tokens', L.contextTokens),
    maxRequestBytes: whole('max_request_mb', L.maxRequestMb) * MIB,
    concurrencyPerUser: whole('concurrency_per_user', L.concurrencyPerUser),
    concurrencyTotal: whole('concurrency_total', L.concurrencyTotal),
    ...(local ? { local } : {}),
  };
}

/**
 * An `AiConfig` with `ai:`'s defaults (`over` replaces them): the harness, `halugraph-cloud dev`. No price
 * unless `over` gives some (`aiPrice`), as an `ai:` without `prices`. With `models` its first entry gives `model` and `thinking`.
 */
export function aiConfig(over: Partial<AiConfig> = {}): AiConfig {
  const L = AI_LIMITS;
  return {
    access: 'everyone',
    dailyBudgetMicroUsd: L.dailyUsdPerUser.def * 1e6,
    totalBudgetMicroUsd: L.dailyUsdTotal.def * 1e6,
    model: over.models?.[0]?.model ?? AI_DEFAULT_MODEL,
    thinking: over.models?.[0]?.thinking ?? 'medium',
    upstreamIp: 'ipv6',
    prices: [],
    maxOutputTokens: L.maxOutputTokens.def,
    contextTokens: L.contextTokens.def,
    maxRequestBytes: L.maxRequestMb.def * MIB,
    concurrencyPerUser: L.concurrencyPerUser.def,
    concurrencyTotal: L.concurrencyTotal.def,
    ...over,
  };
}

/**
 * One price in cloud.yaml's units (USD per 1M tokens) as `AiPrice`, by the rules of `ai.prices` (the harness,
 * `halugraph-cloud dev`); throws `CloudConfigError` naming `ai.prices[0].<key>`.
 */
export function aiPrice(p: { model: string; from: string; input: number; output: number; cachedInput: number; inputAudio?: number; cacheWrite?: number }): AiPrice {
  const entry: Obj = { model: p.model, from: p.from, input: p.input, output: p.output, cached_input: p.cachedInput };
  if (p.inputAudio !== undefined) entry.input_audio = p.inputAudio;
  if (p.cacheWrite !== undefined) entry.cache_write = p.cacheWrite;
  return parseAiPrice(entry, 0);
}

/**
 * `cloudConfigProblem`'s part for `ai` (a configuration built in code: the harness, `halugraph-cloud dev`): the shape
 * and rules of a parsed one — whole micro-USD budgets, whole pico-USD prices sorted by (model, from) without repeats,
 * the token bounds of cloud.yaml (they reach OpenCode's config and the project start options). Tests may use smaller
 * budgets, requests and concurrency than cloud.yaml allows, never larger ones.
 */
function aiProblem(ai: unknown): string | null {
  if (ai === undefined || ai === null) return null;
  const FIELDS = 'access, dailyBudgetMicroUsd, totalBudgetMicroUsd, model, thinking, models?, upstreamIp, prices, maxOutputTokens, contextTokens, maxRequestBytes, concurrencyPerUser, concurrencyTotal';
  if (!isObj(ai)) return `"ai" must be a halugraph AI configuration (${FIELDS})`;
  const whole = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
  const L = AI_LIMITS;
  if (!(AI_ACCESS as readonly unknown[]).includes(ai.access)) return `"ai.access" must be one of ${AI_ACCESS.join(', ')}`;
  if (!whole(ai.dailyBudgetMicroUsd, 0, L.dailyUsdPerUser.max * 1e6)) return `"ai.daily_usd_per_user" must be whole micro-USD from 0 to ${L.dailyUsdPerUser.max * 1e6} (dailyBudgetMicroUsd)`;
  if (!whole(ai.totalBudgetMicroUsd, 1, L.dailyUsdTotal.max * 1e6)) return `"ai.daily_usd_total" must be whole micro-USD from 1 to ${L.dailyUsdTotal.max * 1e6} (totalBudgetMicroUsd)`;
  if (!isAiModel(ai.model)) return aiModelProblem('ai.model');
  if (!isAiThinking(ai.thinking)) return `"ai.thinking" must be one of ${AI_THINKING_LEVELS.join(', ')}`;
  if (ai.models !== undefined) {
    const models: unknown = ai.models;
    if (!Array.isArray(models) || models.length < L.models.min || models.length > L.models.max) return AI_MODELS_LIST;
    const seen = new Set<unknown>();
    for (let i = 0; i < models.length; i++) {
      const m: unknown = models[i];
      const where = `ai.models[${i}]`;
      if (!isObj(m)) return `"${where}" must be a mapping (${AI_MODEL_KEYS.join(', ')})`;
      if (!isAiModel(m.model)) return aiModelProblem(`${where}.model`);
      if (seen.has(m.model)) return `"${where}.model" ${m.model} is listed twice`;
      seen.add(m.model);
      if (!isAiThinking(m.thinking)) return `"${where}.thinking" must be one of ${AI_THINKING_LEVELS.join(', ')}`;
      if (m.note !== undefined && !isAiNote(m.note)) return aiNoteProblem(`${where}.note`);
    }
    const first = models[0] as AiModelConfig;
    if (first.model !== ai.model || first.thinking !== ai.thinking) return '"ai.models[0]" must be the default model: the same as "ai.model" and "ai.thinking"';
  }
  if (!(AI_UPSTREAM_IP as readonly unknown[]).includes(ai.upstreamIp)) return `"ai.upstream_ip" must be one of ${AI_UPSTREAM_IP.join(', ')}`;
  const prices: unknown = ai.prices;
  if (!Array.isArray(prices)) return '"ai.prices" must be a list of prices (model, from, inputPico, outputPico, cachedInputPico, audioInputPico)';
  if (prices.length > L.prices.max) return AI_PRICES_MANY;
  for (let i = 0; i < prices.length; i++) {
    const p: unknown = prices[i];
    const where = `ai.prices[${i}]`;
    if (!isObj(p)) return `"${where}" must be a price (model, from, inputPico, outputPico, cachedInputPico, audioInputPico)`;
    if (!isAiModel(p.model)) return aiModelProblem(`${where}.model`);
    if (!isUtcDay(p.from)) return aiFromProblem(`${where}.from`);
    for (const [key, name] of [['inputPico', 'input'], ['outputPico', 'output'], ['cachedInputPico', 'cached_input'], ['audioInputPico', 'input_audio']] as const) {
      if (!whole(p[key], 1, L.priceUsd.max * 1e6)) return `"${where}.${name}" must be whole pico-USD per token from 1 to ${L.priceUsd.max * 1e6} (${key})`;
    }
    if (p.cacheWritePico !== undefined && !whole(p.cacheWritePico, 1, L.priceUsd.max * 1e6)) return `"${where}.cache_write" must be whole pico-USD per token from 1 to ${L.priceUsd.max * 1e6} (cacheWritePico)`;
    if (i > 0 && byModelThenFrom(prices[i - 1] as AiPrice, p as unknown as AiPrice) >= 0) return `"${where}" must come after "ai.prices[${i - 1}]": prices sorted by model, then from, each (model, from) once`;
  }
  if (ai.local !== undefined) {
    const local: unknown = ai.local;
    if (!isObj(local)) return '"ai.local" must be a mapping (model, name, contextTokens)';
    const names = aiLocalNamesProblem(local.model, local.name);
    if (names) return names;
    const { min, max } = L.localContextTokens;
    if (!whole(local.contextTokens, min, max)) return `"ai.local.context_tokens" must be a whole number from ${min} to ${max}`;
  }
  const bounded = (v: unknown, key: string, r: { min: number; max: number }) => (whole(v, r.min, r.max) ? null : `"ai.${key}" must be a whole number from ${r.min} to ${r.max}`);
  return (
    bounded(ai.maxOutputTokens, 'max_output_tokens', L.maxOutputTokens) ??
    bounded(ai.contextTokens, 'context_tokens', L.contextTokens) ??
    (whole(ai.maxRequestBytes, 1, L.maxRequestMb.max * MIB) ? null : `"ai.max_request_mb" must be whole bytes from 1 to ${L.maxRequestMb.max * MIB} (maxRequestBytes)`) ??
    bounded(ai.concurrencyPerUser, 'concurrency_per_user', L.concurrencyPerUser) ??
    bounded(ai.concurrencyTotal, 'concurrency_total', L.concurrencyTotal)
  );
}

export interface ParseConfigOptions {
  /** The halugraph version of this gateway (default: the bundle's). */
  version?: string;
}

/** Parse and validate cloud.yaml; throws CloudConfigError with the reason. */
export function parseCloudConfig(text: string, o: ParseConfigOptions = {}): CloudConfig {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: true, strict: true });
  if (doc.errors.length > 0) fail(`invalid YAML: ${doc.errors[0].message.split('\n')[0]}`);
  let root: unknown;
  try {
    root = doc.toJS({ maxAliasCount: 100 });
  } catch (e) {
    fail(`invalid YAML: ${(e as Error).message.split('\n')[0]}`);
  }
  if (root === null || root === undefined) root = {};
  if (!isObj(root)) fail('cloud.yaml must be a mapping (key: value)');
  for (const k of Object.keys(root)) if (!(TOP_KEYS as readonly string[]).includes(k)) fail(`unknown key "${k}"`);

  const insecureDev = bool(root, 'insecure_dev', 'insecure_dev', false);
  const publicUrl = httpUrl(str(root, 'public_url', 'public_url'), 'public_url', { pathAllowed: false, insecureDev });
  const publicHost = new URL(publicUrl).hostname;
  const publicPort = new URL(publicUrl).port;

  const previewRaw = str(root, 'preview_domain', 'preview_domain').toLowerCase().replace(/\.$/, '');
  if (!previewRaw.split('.').every((l) => LABEL_RE.test(l)) || previewRaw.length > 200) fail('"preview_domain" must be a domain name (letters, digits, hyphens and dots; no port)');
  const previewSameSite = bool(root, 'preview_same_site', 'preview_same_site', false);
  if (sameSite(publicHost, previewRaw) && !previewSameSite) {
    fail(`"preview_domain" ${previewRaw} is on the same site as ${publicHost}; use a separate registrable domain, or set preview_same_site: true (spec §13.7)`);
  }
  if (previewHostId(publicHost, previewRaw) !== null) fail('"public_url" must not look like a preview host');
  const previewPortRaw = root.preview_port;
  let previewPort: number | null = null;
  if (previewPortRaw !== undefined && previewPortRaw !== null) previewPort = num(root, 'preview_port', 'preview_port', undefined, { min: 0, max: 65535, int: true });

  const listen = parseListen(str(root, 'listen', 'listen', 'systemd'));

  const authRaw = root.auth;
  if (authRaw !== undefined && authRaw !== null && (typeof authRaw !== 'string' || !(AUTH_KINDS as readonly string[]).includes(authRaw))) fail(`"auth" must be one of ${AUTH_KINDS.join(', ')}`);
  const auth: CloudConfig['auth'] = authRaw === 'password' ? 'password' : 'github';
  const gh = section(root, 'github', 'github', ['app_id', 'app_slug', 'client_id', 'api_url', 'web_url', 'git_url']);
  // auth: password needs no GitHub App: without a github: block it gets the inert one (spec §13.3, §13.9)
  const githubGiven = root.github !== undefined && root.github !== null;
  let github: CloudConfig['github'];
  if (auth === 'password' && !githubGiven) github = { ...INERT_GITHUB };
  else {
    const appSlug = str(gh, 'app_slug', 'github.app_slug');
    if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(appSlug)) fail('"github.app_slug" must be the App\'s URL name (lower-case letters, digits, hyphens)');
    const clientId = str(gh, 'client_id', 'github.client_id');
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(clientId)) fail('"github.client_id" must be the App\'s client id (no spaces)');
    github = {
      appId: num(gh, 'app_id', 'github.app_id', undefined, { min: 1, max: Number.MAX_SAFE_INTEGER, int: true }),
      appSlug,
      clientId,
      apiUrl: httpUrl(str(gh, 'api_url', 'github.api_url', 'https://api.github.com'), 'github.api_url', { pathAllowed: true, insecureDev }),
      webUrl: httpUrl(str(gh, 'web_url', 'github.web_url', 'https://github.com'), 'github.web_url', { pathAllowed: true, insecureDev }),
      gitUrl: httpUrl(str(gh, 'git_url', 'github.git_url', 'https://github.com'), 'github.git_url', { pathAllowed: true, insecureDev }),
    };
  }

  const backend = oneOf(root, 'backend', 'backend', 'docker', ['docker', 'process'] as const);
  if (backend === 'process') {
    if (!insecureDev) fail('"backend: process" (no isolation) needs insecure_dev: true — development and tests only');
    if (listen.kind !== 'tcp' || !isLoopbackHost(listen.host)) fail('"backend: process" needs a loopback listen (127.0.0.1:<port>)');
    const gh = processGithubProblem(github, auth);
    if (gh) fail(gh);
  } else if (insecureDev) {
    fail('"insecure_dev: true" is for the process backend only (development and tests); with backend: docker it would relax the ACL owner rule, allow http URLs and HALUGRAPH_DEV_* secrets — remove it');
  }
  const portZero = listen.kind === 'tcp' && listen.port === 0;
  if (publicPort === '0' && !(insecureDev && portZero)) fail('"public_url" with port 0 needs insecure_dev: true and listen <host>:0');
  if (previewPort === 0 && !(insecureDev && portZero)) fail('"preview_port: 0" needs insecure_dev: true and listen <host>:0');

  const d = section(root, 'docker', 'docker', ['runtime', 'subnet_pool', 'dns', 'slice', 'uid_base', 'codex_sandbox', 'wsd_socket']);
  const subnetPool = str(d, 'subnet_pool', 'docker.subnet_pool', '10.213.0.0/16');
  const cidr = ipv4Cidr(subnetPool);
  if (!cidr || cidr.prefix > 28) fail('"docker.subnet_pool" must be an IPv4 CIDR of /28 or larger (e.g. 10.213.0.0/16)');
  const dnsRaw = d.dns ?? ['1.1.1.1', '9.9.9.9'];
  if (!Array.isArray(dnsRaw) || dnsRaw.length === 0 || !dnsRaw.every((x) => typeof x === 'string' && net.isIPv4(x))) fail('"docker.dns" must be a list of IPv4 addresses');
  const slice = str(d, 'slice', 'docker.slice', 'halugraph-ws.slice');
  if (!/^[A-Za-z0-9_.-]+\.slice$/.test(slice)) fail('"docker.slice" must be a systemd slice name ending in .slice');
  const docker = {
    runtime: oneOf(d, 'runtime', 'docker.runtime', 'runc', ['runc', 'runsc'] as const),
    subnetPool,
    dns: dnsRaw as string[],
    slice,
    uidBase: num(d, 'uid_base', 'docker.uid_base', 2000000, { min: 65536, max: 4_000_000_000, int: true }),
    codexSandbox: oneOf(d, 'codex_sandbox', 'docker.codex_sandbox', 'none', ['none', 'native'] as const),
    wsdSocket: absPath(d, 'wsd_socket', 'docker.wsd_socket', '/run/halugraph-wsd/wsd.sock'),
  };

  const s = section(root, 'store', 'store', ['images', 'mounts', 'preallocate', 'budget_gb', 'overcommit', 'host_min_free_gb']);
  const store = {
    images: absPath(s, 'images', 'store.images', '/var/lib/halugraph-store/images'),
    mounts: absPath(s, 'mounts', 'store.mounts', '/srv/halugraph/mnt'),
    preallocate: bool(s, 'preallocate', 'store.preallocate', true),
    budgetGb: num(s, 'budget_gb', 'store.budget_gb', 600, { min: 1, max: 1_000_000, int: true }),
    overcommit: num(s, 'overcommit', 'store.overcommit', 2, { min: 1, max: 100 }),
    hostMinFreeGb: num(s, 'host_min_free_gb', 'store.host_min_free_gb', 100, { min: 0, max: 1_000_000 }),
  };

  const f = section(root, 'firewall', 'firewall', ['extra_blocked', 'extra_blocked_hosts']);
  const extra = f.extra_blocked ?? [];
  if (!Array.isArray(extra) || !extra.every((x) => typeof x === 'string' && (net.isIPv4(x) || ipv4Cidr(x) !== null))) {
    fail('"firewall.extra_blocked" must be a list of IPv4 addresses or CIDRs');
  }
  const extraHosts = parseBlockedHosts(f.extra_blocked_hosts);

  const LIMIT_KEYS = ['quota_gb', 'cpus', 'memory_gb', 'pids', 'tmp_gb', 'max_projects', 'max_running_projects', 'max_attachment_mb', 'net_down_mbit', 'net_up_mbit', 'max_zip_upload_mb', 'download_gb_per_day'] as const;
  const l = section(root, 'limits', 'limits', LIMIT_KEYS);
  const limits: LimitsConfig = {
    quotaGb: num(l, 'quota_gb', 'limits.quota_gb', 50, { min: 1, max: 100_000, int: true }),
    cpus: num(l, 'cpus', 'limits.cpus', 4, { min: 0, max: 1024, minExclusive: true }),
    memoryGb: num(l, 'memory_gb', 'limits.memory_gb', 6, { min: 0, max: 4096, minExclusive: true }),
    pids: num(l, 'pids', 'limits.pids', 2048, { min: 64, max: 4_194_304, int: true }),
    tmpGb: num(l, 'tmp_gb', 'limits.tmp_gb', 2, { min: 0, max: 4096, minExclusive: true }),
    maxProjects: num(l, 'max_projects', 'limits.max_projects', 20, { min: 1, max: 100_000, int: true }),
    maxRunningProjects: num(l, 'max_running_projects', 'limits.max_running_projects', 4, { min: 1, max: 1000, int: true }),
    maxAttachmentMb: num(l, 'max_attachment_mb', 'limits.max_attachment_mb', 50, { min: 0, max: MAX_ATTACHMENT_MB, minExclusive: true }),
    // absent = no cap (spec §13.4 Resources)
    ...optMbit(l, 'net_down_mbit', 'limits.net_down_mbit', 'netDownMbit'),
    ...optMbit(l, 'net_up_mbit', 'limits.net_up_mbit', 'netUpMbit'),
    // (M7, zip) optional, site-wide: absent = the defaults (zipUploadMaxBytes, downloadBytesPerDay)
    ...optZipLimits(l),
  };
  const lm = section(root, 'limits_max', 'limits_max', ['quota_gb', 'cpus', 'memory_gb', 'pids', 'max_projects', 'max_running_projects', 'net_down_mbit', 'net_up_mbit']);
  const limitsMax = {
    quotaGb: num(lm, 'quota_gb', 'limits_max.quota_gb', 200, { min: 1, max: 100_000, int: true }),
    cpus: num(lm, 'cpus', 'limits_max.cpus', 8, { min: 0, max: 1024, minExclusive: true }),
    memoryGb: num(lm, 'memory_gb', 'limits_max.memory_gb', 12, { min: 0, max: 4096, minExclusive: true }),
    pids: num(lm, 'pids', 'limits_max.pids', 8192, { min: 64, max: 4_194_304, int: true }),
    maxProjects: num(lm, 'max_projects', 'limits_max.max_projects', 100, { min: 1, max: 100_000, int: true }),
    maxRunningProjects: num(lm, 'max_running_projects', 'limits_max.max_running_projects', 8, { min: 1, max: 1000, int: true }),
    netDownMbit: num(lm, 'net_down_mbit', 'limits_max.net_down_mbit', NET_MAX_DEFAULTS.netDownMbit, { min: 1, max: MAX_NET_MBIT, int: true }),
    netUpMbit: num(lm, 'net_up_mbit', 'limits_max.net_up_mbit', NET_MAX_DEFAULTS.netUpMbit, { min: 1, max: MAX_NET_MBIT, int: true }),
  };
  const over = limitsOverMax(limits, limitsMax);
  if (over) fail(over);

  const c = section(root, 'capacity', 'capacity', ['max_running_workspaces', 'max_committed_memory_gb', 'min_mem_available_gb', 'max_concurrent_jobs']);
  const capacity = {
    maxRunningWorkspaces: num(c, 'max_running_workspaces', 'capacity.max_running_workspaces', 6, { min: 1, max: 10_000, int: true }),
    maxCommittedMemoryGb: num(c, 'max_committed_memory_gb', 'capacity.max_committed_memory_gb', 36, { min: 0, max: 1_000_000, minExclusive: true }),
    minMemAvailableGb: num(c, 'min_mem_available_gb', 'capacity.min_mem_available_gb', 3, { min: 0, max: 1_000_000 }),
    maxConcurrentJobs: num(c, 'max_concurrent_jobs', 'capacity.max_concurrent_jobs', 2, { min: 1, max: 1000, int: true }),
  };
  const i = section(root, 'idle', 'idle', ['stop_after_min', 'unattended_max_h']);
  const idle = {
    stopAfterMin: num(i, 'stop_after_min', 'idle.stop_after_min', 30, { min: 0, max: 100_000, minExclusive: true }),
    unattendedMaxH: num(i, 'unattended_max_h', 'idle.unattended_max_h', 8, { min: 0, max: 100_000, minExclusive: true }),
  };
  const se = section(root, 'sessions', 'sessions', ['idle_hours', 'absolute_days', 'per_user']);
  const sessions = {
    idleHours: num(se, 'idle_hours', 'sessions.idle_hours', 72, { min: 0, max: 100_000, minExclusive: true }),
    absoluteDays: num(se, 'absolute_days', 'sessions.absolute_days', 14, { min: 0, max: 100_000, minExclusive: true }),
    perUser: num(se, 'per_user', 'sessions.per_user', 20, { min: 1, max: 10_000, int: true }),
  };
  const projectTemplates = parseProjectTemplates(root, insecureDev);
  const publish = parsePublishing(root);
  const ai = parseAi(root);
  const signup = parseSignup(root, limitsMax);
  const assistants = parseAssistants(root);
  const brandDir = root.brand === undefined || root.brand === null ? null : absPath(root, 'brand', 'brand', '');

  const config: CloudConfig = {
    publicUrl,
    previewDomain: previewRaw,
    previewSameSite,
    previewPort,
    listen,
    dataDir: absPath(root, 'data_dir', 'data_dir', '/var/lib/halugraph'),
    aclPath: absPath(root, 'acl', 'acl', '/etc/halugraph/acl.yaml'),
    insecureDev,
    auth,
    github,
    backend,
    docker,
    store,
    firewall: { extraBlocked: extra as string[], extraBlockedHosts: extraHosts },
    limits,
    limitsMax,
    capacity,
    idle,
    sessions,
    projectTemplates,
    publish,
    ai,
    signup,
    ...(brandDir === null ? {} : { brandDir }),
    ...(assistants === null ? {} : { assistants }),
    version: o.version ?? devReleaseName(),
  };
  const problem = cloudConfigProblem(config);
  if (problem) fail(problem);
  return config;
}

const LIMIT_NAMES: Record<keyof CloudConfig['limitsMax'], string> = {
  quotaGb: 'quota_gb',
  cpus: 'cpus',
  memoryGb: 'memory_gb',
  pids: 'pids',
  maxProjects: 'max_projects',
  maxRunningProjects: 'max_running_projects',
  netDownMbit: 'net_down_mbit',
  netUpMbit: 'net_up_mbit',
};

/** The first limit above its `limits_max` (an unset network cap is no cap and never "above"), or null. */
function limitsOverMax(limits: LimitsConfig, max: CloudConfig['limitsMax']): string | null {
  for (const k of Object.keys(LIMIT_NAMES) as (keyof CloudConfig['limitsMax'])[]) {
    const v = limits[k];
    const m = max[k];
    if (v !== undefined && m !== undefined && v > m) return `"limits.${LIMIT_NAMES[k]}" (${v}) is above limits_max.${LIMIT_NAMES[k]} (${m})`;
  }
  return null;
}

/** A network cap of a configuration built in code: absent, or a whole number of Mbit/s from 1 to `MAX_NET_MBIT`. */
function netCapProblem(c: CloudConfig): string | null {
  for (const [k, name] of [['netDownMbit', 'net_down_mbit'], ['netUpMbit', 'net_up_mbit']] as const) {
    for (const [where, v] of [['limits', c.limits[k]], ['limits_max', c.limitsMax[k]]] as const) {
      if (v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= MAX_NET_MBIT)) return `"${where}.${name}" must be a whole number from 1 to ${MAX_NET_MBIT} (Mbit/s)`;
    }
  }
  return null;
}

/** `cloudConfigProblem`'s part for `firewall.extraBlockedHosts` (a configuration built in code). */
function blockedHostsProblem(list: unknown): string | null {
  if (list === undefined) return null;
  try {
    const parsed = parseBlockedHosts(list);
    return parsed.join() === (list as string[]).join() ? null : '"firewall.extra_blocked_hosts" must be normalized host names (lower case, no trailing dot)';
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * The cross-field rules of §13.1 / §13.9 on a `CloudConfig` however it was made (a parsed file passes them;
 * `startGateway` re-checks a configuration built in code before it listens). null when fine.
 */
// ---------------------------------------------------------------------------------------------------------------
// Sign-up with a CD-Key (spec §13.3, §13.9)

/** `signup.quota_gb` when the key is absent. */
export const SIGNUP_QUOTA_GB = 5;
export const SIGNUP_RESERVED_MAX = 200;
export const SIGNUP_AUTH_PROBLEM = '"signup" needs auth: password (with auth: github the ACL names who may sign in)';
const SIGNUP_KEYS = ['open', 'publish', 'ai_daily_usd', 'reserved_logins', ...ACL_LIMITS.map((l) => l.yaml)];

/** Why `value` is not the limit `spec` of a signed-up account (the ACL's bounds: `ACL_LIMIT_MIN` … `limits_max`), or null. */
function signupLimitProblem(spec: LimitSpec, value: unknown, limitsMax: CloudConfig['limitsMax']): string | null {
  const min = ACL_LIMIT_MIN[spec.key];
  const max = limitsMax[spec.key] ?? NET_MBIT_BOUND;
  if (typeof value === 'number' && Number.isFinite(value) && (!spec.integer || Number.isInteger(value)) && value >= min && value <= max) return null;
  return `"signup.${spec.yaml}" must be a ${spec.integer ? 'whole ' : ''}number between ${min} and ${max} (limits_max)`;
}

/**
 * `signup:` of cloud.yaml → `CloudConfig.signup`. Absent or null (a bare `signup:` whose lines are commented out) → null: no
 * sign-up. `{}` turns it on with the defaults. The limits take the ACL's keys and bounds; unknown keys are refused.
 */
function parseSignup(root: Obj, limitsMax: CloudConfig['limitsMax']): SignupConfig | null {
  if (root.signup === undefined || root.signup === null) return null;
  const s = section(root, 'signup', 'signup', SIGNUP_KEYS);
  const limits: SignupConfig['limits'] = { quotaGb: SIGNUP_QUOTA_GB };
  for (const spec of ACL_LIMITS) {
    const v = s[spec.yaml];
    if (v === undefined || v === null) continue;
    const problem = signupLimitProblem(spec, v, limitsMax);
    if (problem) fail(problem);
    limits[spec.key] = v as number;
  }
  const usd = s.ai_daily_usd;
  const usdProblem = usd === undefined || usd === null ? null : aiDailyUsdProblem(usd);
  if (usdProblem) fail(`"signup.ai_daily_usd": ${usdProblem}`);
  const names = s.reserved_logins ?? [];
  if (!Array.isArray(names) || names.length > SIGNUP_RESERVED_MAX) fail(`"signup.reserved_logins" must be a list of at most ${SIGNUP_RESERVED_MAX} login names`);
  const reservedLogins = names.map((n: unknown) => {
    const login = typeof n === 'string' ? normalizeLogin(n) : null;
    if (login === null) fail(`"signup.reserved_logins": ${JSON.stringify(n)} is not a login name (letters, digits and hyphens; quote one that looks like a number)`);
    return login;
  });
  return {
    open: bool(s, 'open', 'signup.open', true),
    limits,
    ...(s.publish === undefined || s.publish === null ? {} : { publish: bool(s, 'publish', 'signup.publish', true) }),
    ...(usd === undefined || usd === null ? {} : { aiDailyUsd: usd === 'default' ? ('default' as const) : (usd as number) + 0 }),
    reservedLogins,
  };
}

/** `cloudConfigProblem`'s part for `signup`: cloud.yaml's rules, also for a configuration built in code. */
function signupProblem(c: CloudConfig): string | null {
  const s: unknown = c.signup;
  if (s === undefined || s === null) return null;
  if ((c.auth ?? 'github') !== 'password') return SIGNUP_AUTH_PROBLEM;
  if (!isObj(s) || typeof s.open !== 'boolean' || !isObj(s.limits) || !Array.isArray(s.reservedLogins)) return '"signup" must be a sign-up configuration (open, limits, reservedLogins)';
  for (const spec of ACL_LIMITS) {
    const v = s.limits[spec.key];
    if (v === undefined && spec.key !== 'quotaGb') continue;
    const problem = signupLimitProblem(spec, v, c.limitsMax);
    if (problem) return problem;
  }
  if (s.publish !== undefined && typeof s.publish !== 'boolean') return '"signup.publish" must be true or false';
  const usd = s.aiDailyUsd === undefined ? null : aiDailyUsdProblem(s.aiDailyUsd);
  if (usd) return `"signup.ai_daily_usd": ${usd}`;
  if (s.reservedLogins.length > SIGNUP_RESERVED_MAX || !s.reservedLogins.every((l) => typeof l === 'string' && normalizeLogin(l) === l))
    return `"signup.reserved_logins" must be a list of at most ${SIGNUP_RESERVED_MAX} login names`;
  return null;
}

/** *(assistants, spec §13.19)* `assistants:` of cloud.yaml, its keys only (`assistantsProblem` has the rules); absent or null → null: off. */
function parseAssistants(root: Obj): AssistantsConfig | null {
  if (root.assistants === undefined || root.assistants === null) return null;
  const a = section(root, 'assistants', 'assistants', ['clients', 'extra']);
  const listOf = (key: 'clients' | 'extra'): unknown[] => {
    const v = a[key] ?? [];
    if (!Array.isArray(v)) fail(`"assistants.${key}" must be a list`);
    return v as unknown[];
  };
  const extra = listOf('extra');
  for (const [i, e] of extra.entries()) for (const k of isObj(e) ? Object.keys(e) : []) if (k !== 'name' && k !== 'redirect') fail(`unknown key "assistants.extra[${i}].${k}"`);
  return { clients: listOf('clients'), extra } as AssistantsConfig;
}

/** A `SignupConfig` with `signup:`'s defaults (`over` replaces them): the harness, `halugraph-cloud dev`, tests. */
export function signupConfig(over: Partial<SignupConfig> = {}): SignupConfig {
  return { open: true, limits: { quotaGb: SIGNUP_QUOTA_GB }, reservedLogins: [], ...over };
}

/**
 * With `auth: password` a password user's `user.email` is `<login>@<public host>` (spec §13.4, `emailHostOf`): a
 * public_url whose host cannot be an e-mail domain (the URL parser accepts an underscore, an e-mail domain does not)
 * is refused at startup, never left to every workspace start.
 */
function passwordEmailHostProblem(auth: CloudConfig['auth'], publicUrl: string): string | null {
  if (auth !== 'password' || emailHostOf(publicUrl) !== null) return null;
  let host = publicUrl;
  try {
    host = new URL(publicUrl).hostname;
  } catch {
    // named as given
  }
  return `"public_url" ${host} cannot be the host of the password users' e-mail addresses (<login>@<host>: letters, digits, hyphens and dots); with auth: password use such a host name`;
}

export function cloudConfigProblem(c: CloudConfig): string | null {
  if (!(AUTH_KINDS as readonly string[]).includes(c.auth)) return `"auth" must be one of ${AUTH_KINDS.join(', ')}`;
  if (!(c.limits.maxAttachmentMb > 0) || c.limits.maxAttachmentMb > MAX_ATTACHMENT_MB) return `"limits.max_attachment_mb" must be at most ${MAX_ATTACHMENT_MB}`;
  const caps = netCapProblem(c) ?? zipLimitsProblem(c.limits) ?? limitsOverMax(c.limits, c.limitsMax) ?? blockedHostsProblem(c.firewall?.extraBlockedHosts);
  if (caps) return caps;
  let pub: URL;
  try {
    pub = new URL(c.publicUrl);
  } catch {
    return '"public_url" is not a URL';
  }
  if (c.backend === 'process') {
    if (!c.insecureDev) return '"backend: process" (no isolation) needs insecure_dev: true — development and tests only';
    if (c.listen.kind !== 'tcp' || !isLoopbackHost(c.listen.host)) return '"backend: process" needs a loopback listen (127.0.0.1:<port>)';
    const gh = processGithubProblem(c.github, c.auth);
    if (gh) return gh;
  }
  if (pub.protocol !== 'https:' && !(pub.protocol === 'http:' && c.insecureDev)) return '"public_url" is plain http, which needs insecure_dev: true (development only)';
  return passwordEmailHostProblem(c.auth, c.publicUrl) ?? projectTemplatesProblem(c.projectTemplates, c.insecureDev) ?? publishProblem(c, pub.hostname) ?? aiProblem(c.ai) ?? signupProblem(c) ?? (c.assistants === undefined ? null : assistantsProblem(c.assistants, { publicUrl: c.publicUrl, insecureDev: c.insecureDev })) ?? (c.brandDir === undefined || path.isAbsolute(c.brandDir) ? null : '"brand" must be an absolute path (starting with /)');
}

/** The release name when running from the sources: `<version>-dev`. */
export function devReleaseName(): string {
  return `${HALUGRAPH_VERSION}-dev`;
}

const BUILD_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,55}$/;
const BUILD_COMMIT_RE = /^(?:[0-9a-f]{7}|nogit)$/;

/**
 * This install's release name (spec §13.9): `<version>-<sha7>` (or `<version>-nogit`) from `<root>/dist/build-info.json`
 * when running from the bundle; `<version>-dev` from the sources or a bundle without that file. A damaged file is a
 * startup error naming it (a wrong name would mix one release's UI with another's API).
 */
export async function releaseName(o: { root?: string; fromSource?: boolean } = {}): Promise<string> {
  if (o.fromSource ?? runningFromSource()) return devReleaseName();
  const file = path.join(o.root ?? appRoot(), 'dist', 'build-info.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return devReleaseName();
    fail(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  let info: unknown;
  try {
    info = JSON.parse(text);
  } catch {
    fail(`${file} is not JSON — rebuild (npm run build)`);
  }
  if (!isObj(info)) fail(`${file} must be an object {version, commit, dirty} — rebuild (npm run build)`);
  if (typeof info.version !== 'string' || !BUILD_VERSION_RE.test(info.version) || info.version.includes('..')) fail(`${file} has an invalid version — rebuild (npm run build)`);
  if (typeof info.commit !== 'string' || !BUILD_COMMIT_RE.test(info.commit)) fail(`${file} has an invalid commit (7 lower-case hex digits or "nogit") — rebuild (npm run build)`);
  return `${info.version}-${info.commit}`;
}

/** Read cloud.yaml; errors name the file. The version is this install's release name (`releaseName`) unless given. */
export async function loadCloudConfig(file: string, o: ParseConfigOptions & { release?: { root?: string; fromSource?: boolean } } = {}): Promise<CloudConfig> {
  let text: string;
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) fail(`${file} is not a file`);
    if (st.size > MAX_CONFIG_BYTES) fail(`${file} is too large (at most ${MAX_CONFIG_BYTES} bytes)`);
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e instanceof CloudConfigError) throw e;
    fail(`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  const version = o.version ?? (await releaseName(o.release));
  try {
    return parseCloudConfig(text, { version });
  } catch (e) {
    if (e instanceof CloudConfigError) fail(`${file}: ${e.message}`);
    throw e;
  }
}

/**
 * Development and tests: `public_url` / `preview_port` that say port 0 get the port the gateway actually listens on.
 * Anything else is returned unchanged.
 */
export function resolveListenPort(config: CloudConfig, port: number): CloudConfig {
  const u = new URL(config.publicUrl);
  const fixUrl = u.port === '0';
  if (!fixUrl && config.previewPort !== 0) return config;
  if (fixUrl) u.port = String(port);
  return {
    ...config,
    publicUrl: fixUrl ? `${u.protocol}//${u.host}` : config.publicUrl,
    previewPort: config.previewPort === 0 ? port : config.previewPort,
  };
}

/** 32 raw bytes, or base64 / base64url / hex of 32 bytes (a trailing newline is ignored). */
function decodeKey(raw: Buffer, what: string): Uint8Array {
  if (raw.length === 32) return new Uint8Array(raw);
  const text = raw.toString('latin1').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, 'hex'));
  if (/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(text)) {
    const b = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return new Uint8Array(b);
  }
  fail(`${what} must be 32 bytes (raw, base64 or hex)`);
}

async function readCredential(dir: string, name: string): Promise<Buffer> {
  try {
    return await fs.readFile(path.join(dir, name));
  } catch (e) {
    fail(`the credential ${name} is missing in $CREDENTIALS_DIRECTORY (${(e as NodeJS.ErrnoException).code ?? 'unreadable'}); see LoadCredential= in halugraph-gateway.service`);
  }
}

/**
 * The gateway's secrets (spec §13.9): systemd credentials, or (insecure_dev only) `HALUGRAPH_DEV_GITHUB_CLIENT_SECRET`
 * and `HALUGRAPH_DEV_SESSION_KEY`. With `auth: password` (spec §13.3) only the session key: a GitHub client secret is
 * neither required nor loaded (a left-over credential file or variable is ignored).
 */
export async function loadGatewaySecrets(config: CloudConfig, env: Record<string, string | undefined>): Promise<GatewaySecrets> {
  const devSecret = env.HALUGRAPH_DEV_GITHUB_CLIENT_SECRET;
  const devKey = env.HALUGRAPH_DEV_SESSION_KEY;
  const credDir = env.CREDENTIALS_DIRECTORY;
  // a development secret in a production environment is a mistake to stop at, whatever else is configured
  const devVars = Object.keys(env)
    .filter((k) => k.startsWith('HALUGRAPH_DEV_') && env[k] !== undefined)
    .sort();
  if (devVars.length > 0 && !config.insecureDev) {
    fail(`${devVars.join(', ')} ${devVars.length === 1 ? 'is' : 'are'} set, but HALUGRAPH_DEV_* secrets are read only with insecure_dev: true (development) — unset them and use systemd credentials`);
  }
  const password = config.auth === 'password';
  if (credDir) {
    const key = async () => decodeKey(await readCredential(credDir, 'session-key'), 'the credential session-key');
    if (password) return { sessionKey: await key() };
    const secret = (await readCredential(credDir, 'github-client-secret')).toString('utf8').trim();
    if (secret === '' || hasControl(secret)) fail('the credential github-client-secret is empty or contains control characters');
    return { githubClientSecret: secret, sessionKey: await key() };
  }
  if (password ? devKey !== undefined || devSecret !== undefined : devSecret !== undefined || devKey !== undefined) {
    if (!devKey) fail('HALUGRAPH_DEV_SESSION_KEY is missing');
    if (password) return { sessionKey: decodeKey(Buffer.from(devKey, 'latin1'), 'HALUGRAPH_DEV_SESSION_KEY') };
    if (!devSecret) fail('HALUGRAPH_DEV_GITHUB_CLIENT_SECRET is missing');
    return { githubClientSecret: devSecret, sessionKey: decodeKey(Buffer.from(devKey, 'latin1'), 'HALUGRAPH_DEV_SESSION_KEY') };
  }
  fail(
    config.insecureDev
      ? password
        ? 'no secrets: set CREDENTIALS_DIRECTORY (systemd) or HALUGRAPH_DEV_SESSION_KEY'
        : 'no secrets: set CREDENTIALS_DIRECTORY (systemd) or HALUGRAPH_DEV_GITHUB_CLIENT_SECRET and HALUGRAPH_DEV_SESSION_KEY'
      : 'no secrets: CREDENTIALS_DIRECTORY is not set (run the gateway from halugraph-gateway.service with LoadCredential=)',
  );
}
