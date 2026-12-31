/**
 * Internal seams of cloud mode (M7, spec §13). Each build area implements one side of these interfaces and tests
 * against fakes of the other side; nothing here is visible to the browser (that is `src/shared/cloudApi.ts`).
 *
 * Areas (owners):
 *   gateway core      src/cloud/{cli,config}.ts, src/cloud/gateway/{server,router,policy,proxy,uiStatic,previewHost,pages}.ts
 *   gateway services  src/cloud/gateway/{workspaces,admission,idle,operations,apiRoutes,gitRoutes,adminRoutes}.ts, src/cloud/testing/harness.ts
 *   identity          src/cloud/auth/*, src/cloud/testing/fakeGithub.ts
 *   workspace         src/cloud/workspace/*, src/cloud/wsd/local.ts (the process backend)
 *   wsd               src/cloud/wsd/* (except local.ts), src/cloud/job/*, src/cloud/doctor.ts, src/cloud/testing/{fakeDocker,fakeGitHttp}.ts
 *   publishing        (spec §13.13) src/cloud/publishAccess.ts, src/cloud/gateway/{sites,siteRouting,siteHost,siteReceive,publishRoutes}.ts,
 *                     src/cloud/workspace/siteArchive.ts; the pure rules in src/shared/{sitePaths,compileIds}.ts and cloudNames.ts
 *   project archives  (spec §13.15, M7 zip) the codec src/cloud/zip/*, src/cloud/workspace/{projectZip,zipImport,agentFiles}.ts,
 *                     src/cloud/gateway/zipRoutes.ts; the pure rules in src/shared/{zipRules,zipText}.ts
 *   halugraph AI      (spec §13.17) the broker src/cloud/ai/*, src/cloud/{aiKey,aiAccess}.ts, src/cloud/gateway/aiClient.ts,
 *                     src/cloud/workspace/{aiForward,aiOpencode}.ts, src/cloud/testing/fakeGemini.ts; the pure rules in
 *                     src/shared/halugraphAi.ts
 *
 * Library code takes a `Clock` (never `Date.now`) and never uses `localeCompare` (AGENTS.md).
 */
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import type { ActivityResponse, GitErrorCode, GitOperation, GitPullResult, GitRemoteInfo } from '../shared/api';
import type { AdminAuditResponse, AdminOverviewResponse, AdminUserRow, AuditEntry, CloudAiInfo, CloudLimits, CloudOperation, CloudRole, CloudWorkspace, CloudZipCheckResponse, FeaturedState, FeaturedUnpinReason, GithubReposResponse } from '../shared/cloudApi';
import type { Brand } from '../shared/brand';
import type { OfferedAi } from '../shared/offeredAgents';
import type { AiPrice, AiThinking } from '../shared/halugraphAi';
import type { SiteRefusal } from '../shared/sitePaths';
import type { ZipRefusalInfo, ZipWarning } from '../shared/zipRules';
import type { CloudUsage, HostedInfo } from '../shared/types';

export type { AiPrice } from '../shared/halugraphAi';

/** Milliseconds since the epoch; injected everywhere. */
export interface Clock {
  now(): number;
}

// ---------------------------------------------------------------------------
// Configuration (cloud.yaml, spec §13.9) — parsed and validated by src/cloud/config.ts
// ---------------------------------------------------------------------------

export interface LimitsConfig {
  quotaGb: number;
  cpus: number;
  memoryGb: number;
  pids: number;
  tmpGb: number;
  maxProjects: number;
  maxRunningProjects: number;
  /** ≤ 95 (Cloudflare refuses bodies over 100 MB). */
  maxAttachmentMb: number;
  /**
   * Bandwidth caps per workspace in Mbit/s (spec §13.4 Resources): to the workspace (`net_down_mbit`) and from it
   * (`net_up_mbit`), whole numbers 1…10000; absent = no cap. In `limitsMax` (parseCloudConfig: 1000 / 500 by default)
   * they bound cloud.yaml's caps and the ACL's overrides.
   */
  netDownMbit?: number;
  netUpMbit?: number;
  /**
   * *(M7, zip; spec §13.9)* `max_zip_upload_mb`: the largest `.zip` New project accepts, MiB, 1…95; absent = 95
   * (`MAX_ZIP_UPLOAD_MB`). Site-wide: never an ACL override.
   */
  maxZipUploadMb?: number;
  /** *(M7, zip)* `download_gb_per_day`: the Download .zip budget per user, GB, 1…1000; absent = 10. Site-wide. */
  downloadGbPerDay?: number;
}

/** What the ACL may override per user (within `limitsMax`). */
export type LimitsOverride = Partial<Pick<LimitsConfig, 'quotaGb' | 'cpus' | 'memoryGb' | 'pids' | 'maxProjects' | 'maxRunningProjects' | 'netDownMbit' | 'netUpMbit'>>;

export type ListenConfig = { kind: 'systemd' } | { kind: 'unix'; path: string } | { kind: 'tcp'; host: string; port: number };

export interface CloudConfig {
  /** e.g. "https://halugraph.com" (no trailing slash). Its scheme decides the cookie names. */
  publicUrl: string;
  /** e.g. "halugraph-preview.com"; preview origins are `<scheme>://<id>.<previewDomain>[:port]`. */
  previewDomain: string;
  previewSameSite: boolean;
  /** Port appended to preview origins (development: the gateway's port); null in production. */
  previewPort: number | null;
  listen: ListenConfig;
  dataDir: string;
  aclPath: string;
  /** Required for `backend: process`; also allows http URLs and a non-root ACL owner. */
  insecureDev: boolean;
  /** How users sign in (spec §13.3): `github` (the GitHub App; the default) or `password` (the ACL is a password file, for demos). */
  auth: 'github' | 'password';
  /** With `auth: password` the block may be absent in cloud.yaml; parseCloudConfig then fills it with inert defaults. */
  github: { appId: number; appSlug: string; clientId: string; apiUrl: string; webUrl: string; gitUrl: string };
  backend: 'docker' | 'process';
  docker: {
    runtime: 'runc' | 'runsc';
    subnetPool: string;
    dns: string[];
    slice: string;
    uidBase: number;
    codexSandbox: 'none' | 'native';
    /** wsd's socket, default /run/halugraph-wsd/wsd.sock. */
    wsdSocket: string;
  };
  store: { images: string; mounts: string; preallocate: boolean; budgetGb: number; overcommit: number; hostMinFreeGb: number };
  /**
   * `extraBlocked`: IPv4 addresses / CIDRs; `extraBlockedHosts` *(spec §13.4)*: DNS names (normalized, ≤ 50) whose
   * current IPv4 addresses wsd drops — parseCloudConfig always sets it (possibly []).
   */
  firewall: { extraBlocked: string[]; extraBlockedHosts?: string[] };
  limits: LimitsConfig;
  limitsMax: Omit<LimitsConfig, 'tmpGb' | 'maxAttachmentMb' | 'maxZipUploadMb' | 'downloadGbPerDay'>;
  capacity: { maxRunningWorkspaces: number; maxCommittedMemoryGb: number; minMemAvailableGb: number; maxConcurrentJobs: number };
  idle: { stopAfterMin: number; unattendedMaxH: number };
  sessions: { idleHours: number; absoluteDays: number; perUser: number };
  /**
   * cloud.yaml `project_templates` (spec §13.8 New project from a template), in the file's order; absent = none.
   * parseCloudConfig always sets it (possibly []); `cloudConfigProblem` holds a configuration built in code to the
   * same rules.
   */
  projectTemplates?: ProjectTemplateConfig[];
  /**
   * Publishing (spec §13.13): cloud.yaml `publish_domain` and the optional `publishing:` mapping. null or absent = off
   * (no Publish button, no site in the dashboard, every publishing route a plain 404, `HostedInfo.publishUrl` absent).
   */
  publish?: PublishConfig | null;
  /**
   * *(halugraph AI, spec §13.17)* cloud.yaml `ai:`. null or absent = off (no broker client, no `/me` `ai`, no start
   * option). A release older than halugraph AI refuses a cloud.yaml with `ai:` (an unknown top-level key).
   */
  ai?: AiConfig | null;
  /**
   * *(sign-up with a CD-Key, spec §13.3, §13.9)* cloud.yaml `signup:`; `auth: password` only. null or absent = no sign-up, and
   * the accounts made earlier are not merged into the ACL. A release older than this refuses the key.
   */
  signup?: SignupConfig | null;
  /**
   * *(assistants, spec §13.19)* cloud.yaml `assistants:`: which assistants a user may connect. Absent = off: every address of the
   * feature answers 404. A release older than this refuses the key.
   */
  assistants?: AssistantsConfig;
  /**
   * *(brands, spec §13.18)* cloud.yaml `brand:`: the brand pack's folder (absolute). Absent = halugraph. A release older than
   * brands refuses the key.
   */
  brandDir?: string;
  /** The brand read from `brandDir` (`startGateway` sets it before it listens; `siteBrand` reads it). Absent = halugraph. */
  brand?: Brand;
  /** The halugraph version of this gateway (from the bundle). */
  version: string;
}

/** *(assistants, spec §13.19)* The assistants our table knows (`src/cloud/assistants/clients.ts`); `local` needs `insecure_dev`. */
export const ASSISTANT_CLIENT_IDS = ['claude', 'chatgpt', 'perplexity', 'local'] as const;
export type AssistantClientId = (typeof ASSISTANT_CLIENT_IDS)[number];

/** *(assistants, spec §13.19)* cloud.yaml `assistants:`. */
export interface AssistantsConfig {
  clients: AssistantClientId[];
  /** Assistants the operator adds, each with one exact https return address. */
  extra: { name: string; redirect: string }[];
}

/** *(spec §13.3 Sign-up with a CD-Key)* cloud.yaml `signup:`: what every account made with a CD-Key gets, now and later. */
export interface SignupConfig {
  /** false: no new accounts; existing ones keep working. */
  open: boolean;
  /** `quotaGb` is always set (`quota_gb`, default 5); every other limit is the site's `limits` when absent. */
  limits: LimitsOverride & { quotaGb: number };
  /** As an ACL entry's `publish`; absent = as `publishing.access` says. */
  publish?: boolean;
  /** As an ACL entry's `ai_daily_usd`; absent = as everyone else. */
  aiDailyUsd?: number | 'default';
  /** More login names nobody may choose (lower case, at most 200). */
  reservedLogins: string[];
}

/**
 * *(halugraph AI, spec §13.17 Configuration)* cloud.yaml `ai:`, parsed by src/cloud/config.ts: money in integers —
 * budgets micro-USD, prices pico-USD per token. Read by the gateway (access, budgets, start options) and by the broker
 * from its own copy of cloud.yaml (the total, the prices, the model and the limits: a gateway cannot raise them).
 */
export interface AiConfig {
  /** `everyone` (the default: every allowed user, except ACL entries with `ai_daily_usd: 0`) or `acl` (only entries with `ai_daily_usd` above 0 or `default`). */
  access: 'everyone' | 'acl';
  /** `daily_usd_per_user` × 1e6 (default 5 USD); 0 = off for everyone, whatever the ACL says. */
  dailyBudgetMicroUsd: number;
  /** `daily_usd_total` × 1e6 (default 15 USD): all users together, per UTC day. */
  totalBudgetMicroUsd: number;
  /** `AI_MODEL_RE`; default `gemini-3.8-flash`. With `models`: the first one's. */
  model: string;
  /** Set on every request (default `medium`). With `models`: the first one's. */
  thinking: AiThinking;
  /** The models users may choose from, the default first; only when cloud.yaml lists them. Read with `aiModelsOf`. */
  models?: AiModelConfig[];
  /** How the broker reaches Google (default `ipv6`: the key restricted to ornio's IPv6 network). */
  upstreamIp: 'ipv6' | 'ipv4';
  /** Sorted by (model, from); none for the model on a day = off that day (`priceFor`). */
  prices: AiPrice[];
  /** The clamp of every request's `maxOutputTokens`, 1024…65536 (default 32 000). */
  maxOutputTokens: number;
  /** The model's context in OpenCode's config, 32768…2097152 (default 1 048 576); caps the input bound. */
  contextTokens: number;
  /** `max_request_mb` × 2^20 (default 50 MiB): one request's body, and a user's body bytes in flight. */
  maxRequestBytes: number;
  /** Requests in flight per user, 1…16 (default 4). */
  concurrencyPerUser: number;
  /** Requests in flight in all, 1…64 (default 12). */
  concurrencyTotal: number;
  /** *(the local model)* `ai.local`; the key is there only when cloud.yaml has the block. */
  local?: AiLocalConfig;
}

/**
 * *(halugraph AI, spec §13.17 The local model)* cloud.yaml `ai.local`: one model on a computer of the operator's. No address and no secret:
 * the broker reaches it through a unix socket at a fixed path.
 */
export interface AiLocalConfig {
  /** The name the model server knows it by (`AI_LOCAL_SERVED_RE`); users' ids are `aiLocalModelId(model)`. */
  model: string;
  /** What people see, 1 to 40 characters. */
  name: string;
  /** `context_tokens`, 65536…2097152: at most what the server was started with. */
  contextTokens: number;
}

/** *(halugraph AI, spec §13.17 Configuration)* One model users may choose. */
export interface AiModelConfig {
  /** `AI_MODEL_RE`. */
  model: string;
  /** Set on every request for this model. */
  thinking: AiThinking;
  /** A few words shown beside it, 1 to 80 characters. */
  note?: string;
}

/** cloud.yaml `publish_domain` + `publishing:` (spec §13.13 Configuration). */
export interface PublishConfig {
  /** A registrable domain of exactly two labels, lower case, no trailing dot (e.g. "halugraph.cc", "hlgpub.localhost"). */
  domain: string;
  /**
   * Who may publish: `acl` (the default: ACL entries with `publish: true`) or `everyone` (every allowed user, except
   * entries with `publish: false`). See `mayPublish` (src/cloud/publishAccess.ts).
   */
  access: 'acl' | 'everyone';
  /** Published projects per user, 1…100 (orphans count); default 10. */
  maxSites: number;
  /** Bytes per snapshot (`max_site_mb` 1…1024 MiB; default 100 MiB). */
  maxSiteBytes: number;
  /** Files per snapshot, 1…20 000; default 5000. */
  maxSiteFiles: number;
  /**
   * *(featured, spec §13.16)* `publishing.max_featured`, 0…200: works the apex shows and pins the API / CLI keep.
   * Absent unless the key is written — read it with `featuredMax(publish)` (default 50, `src/shared/featured.ts`).
   */
  maxFeatured?: number;
}

/** One cloud.yaml `project_templates` entry (spec §13.8 New project from a template). */
export interface ProjectTemplateConfig {
  /** A slug (`isValidSlug`), unique, never `RESERVED_TEMPLATE_ID` (`empty`). */
  id: string;
  /** 1…80 characters, no control characters. */
  title: string;
  /** 1…500 characters, no control characters. */
  description: string;
  /** The repository, exactly as written (`templateRepoProblem`: https://, or http:// on loopback with insecure_dev). */
  repo: string;
  /** `isValidBranchName`; absent: the repository's default branch (its HEAD). */
  branch?: string;
}

/** Secrets from `$CREDENTIALS_DIRECTORY` (or `HALUGRAPH_DEV_*` with the process backend). */
export interface GatewaySecrets {
  /** `auth: github` only (absent with `auth: password`). */
  githubClientSecret?: string;
  /**
   * 32 bytes; keys the audit chain and signed records, and — through keys derived from it once at start
   * (HMAC-SHA-256(sessionKey, "halugraph preview token v1" / "… cookie v1" / "… state v1")) — the preview hand-off
   * tokens, the preview access cookies and the preview state cookies (spec §13.7 Preview access, §13.9). The derived
   * keys keep the kinds apart: a MAC of one kind never verifies as another, nor as an audit-chain MAC. Rotating it ends
   * every preview cookie (one silent hand-off each).
   */
  sessionKey: Uint8Array;
}

// ---------------------------------------------------------------------------
// Identity (spec §13.3) — src/cloud/auth/*
// ---------------------------------------------------------------------------

export interface GithubIdentity {
  id: number;
  login: string;
  name?: string;
  avatarUrl?: string;
}

export interface AclEntry {
  /** `auth: github`: the GitHub login as written (matched case-insensitively when `id` is absent). */
  github?: string;
  /** `auth: password`: the login (LOGIN_RE, unique case-insensitively) and its scrypt hash (spec §13.3 Password sign-in). */
  login?: string;
  password?: string;
  id?: number;
  role: CloudRole;
  overrides: LimitsOverride;
  /** `publish: true | false` as written (both entry kinds; spec §13.13 Who may publish); absent when not written. */
  publish?: boolean;
  /**
   * *(halugraph AI, spec §13.17)* `ai_daily_usd` as written (both entry kinds): USD per UTC day (0…1000, cents at most;
   * 0 = off for this user) or `default` (cloud.yaml's `ai.daily_usd_per_user`); absent when not written. Never part of
   * the entry's fingerprint: changing it never lifts a `users revoke`.
   */
  aiDailyUsd?: number | 'default';
  /**
   * *(spec §13.3 Sign-up with a CD-Key)* The password is the one of an account made with a CD-Key (`auth/signupStore.ts`),
   * not acl.yaml's: an account without an entry, or an entry without a hash whose login signed up. Always `role: user`.
   */
  source?: 'signup';
}

export interface Acl {
  version: 1;
  users: AclEntry[];
}

export type AclLoad =
  | {
      ok: true;
      acl: Acl;
      sha256: string;
      loadedAt: number;
      /** *(spec §13.3 Sign-up with a CD-Key; the four fields only with `signup:` in cloud.yaml)* acl.yaml as written, before the accounts were merged into `acl` (without `signup:` only when an entry was left out: `withAccounts`). */
      file?: Acl;
      /** The revision of the accounts merged in (0: no file yet). */
      accountsRevision?: number;
      /** Why the accounts file cannot be used now; the last good accounts stay in force. */
      accountsProblem?: string;
      /** A problem, and no good accounts file since the start: `acl` holds acl.yaml alone. */
      accountsUnknown?: true;
    }
  | { ok: false; error: string; sha256?: string; loadedAt: number };

/** *(spec §13.3, §13.5)* An account made with a CD-Key, as far as access and disk need it. */
export interface SignupAccountView {
  login: string;
  password: string;
  /** `signup.quota_gb` when it was made. */
  quotaGb: number;
  /** Blocked by `users revoke`. */
  blocked: boolean;
  /** `users retire` moved its image away: it counts no disk. */
  retired: boolean;
  /** When that was: a later sign-in made a new image. */
  retiredAt?: string;
}

export interface SignupView {
  /** acl.yaml as written (null: not valid). */
  file: Acl | null;
  accounts: readonly SignupAccountView[];
  deleted: readonly Omit<SignupAccountView, 'password' | 'blocked'>[];
}

export type AclRefusal = 'cloud-acl-invalid' | 'cloud-acl-denied' | 'cloud-acl-id-mismatch';

/**
 * `publish`: the matched entry's `publish` key as written (absent when the entry has none; spec §13.13).
 * *(halugraph AI)* `aiDailyMicroUsd`: the entry's `ai_daily_usd` in micro-USD, or `default`; absent when not written
 * (`aiBudgetFor`, src/cloud/aiAccess.ts).
 */
export type AclDecision =
  | { allowed: true; role: CloudRole; limits: CloudLimits; publish?: boolean; aiDailyMicroUsd?: number | 'default' }
  | { allowed: false; code: AclRefusal; reason: string };

/** The ACL file: re-read at every login attempt and when its stat changes (spec §13.3). */
export interface AclSource {
  /** Read the file now (every login attempt calls this). */
  reload(): Promise<AclLoad>;
  /** The latest load (valid or not). */
  current(): AclLoad;
  /** The last valid load, for existing sessions while the file is invalid; null when there never was one. */
  lastValid(): (AclLoad & { ok: true }) | null;
  /** Decide for an identity against the last valid ACL (an invalid current file denies new logins only). */
  decide(identity: GithubIdentity, load?: AclLoad): AclDecision;
  /** Called after each reload that changed the result (the gateway revokes removed users). */
  onChange(cb: (load: AclLoad) => void): () => void;
  /** Standing denials from `users revoke` markers (spec §13.3), applied by every decide. */
  setRevocations?(markers: ReadonlyMap<number, { handled: boolean; aclSha256: string | null }>): void;
  /**
   * *(spec §13.3 Sign-up with a CD-Key, §13.5)* The accounts made with a CD-Key as the store budget counts them (also without
   * `signup:` in cloud.yaml), with acl.yaml as written; null when there is no usable file.
   */
  signupView?(): SignupView | null;
  close(): void;
}

export interface PushTarget {
  installationId: number;
  repoId: number;
  /** "owner/repo". */
  fullName: string;
}

export interface ProjectRecord {
  /** Stable id (12 lower-case hex), survives renames; part of the storage scope. */
  id: string;
  slug: string;
  /** 16 × [a-z2-7]; rotated from the dashboard. */
  previewId: string;
  createdAt: string;
  target?: PushTarget;
}

/** `data_dir/users/<id>/profile.json` (spec §13.3, §13.9). */
export interface UserProfile {
  schema: 1;
  id: number;
  login: string;
  name?: string;
  avatarUrl?: string;
  /** n: uid = uidBase + n, image n.img, network hlg-net-<n>; assigned once, never reused. */
  seq: number;
  createdAt: string;
  lastLoginAt: string;
  /** By project id. */
  projects: Record<string, ProjectRecord>;
  /** How this user signs in; absent = `github`. Password users have ids from 2^50 + n (spec §13.3). */
  source?: 'github' | 'password';
  /**
   * *(featured, spec §13.16 Artist profile)* Written only by `POST /_/api/artist`; every other writer spreads the
   * profile, so a sign-in keeps them. Read leniently (`artistOf`): a value failing its rule is ignored.
   */
  artistName?: string;
  /** `https:` only, normalised (`normalizeHomepage`). */
  homepage?: string;
  /** "Don't feature my works". Absent = false. */
  noFeature?: true;
  /** When `artistName` or `homepage` last changed (the admin card's "Artist profile changed since approved"). */
  artistUpdatedAt?: string;
}

export interface UserStore {
  get(id: number): Promise<UserProfile | null>;
  byLogin(login: string): Promise<UserProfile | null>;
  byPreviewId(previewId: string): Promise<{ user: UserProfile; project: ProjectRecord } | null>;
  /**
   * Preview access (spec §13.7): the slug of user `userId`'s project whose `previewId` is `previewId` and the user's
   * login (for `AclSource.decide`), else null (another user's id, an unknown user, a rotated or trashed project, a
   * profile that cannot be read). On every authenticated preview request, so it costs one `stat` of that user's
   * profile on a warm cache (the parse is cached and re-read only when the file changed) and clones nothing; it never
   * reads another user's profile.
   */
  ownPreview?(userId: number, previewId: string): Promise<{ slug: string; login: string } | null>;
  /** First login assigns `seq`; later logins update login / name / avatar; a login bound to another id is refused. */
  upsertOnLogin(identity: GithubIdentity): Promise<{ ok: true; profile: UserProfile; created: boolean } | { ok: false; code: 'cloud-login-rebound'; boundTo: number }>;
  /**
   * `auth: password`: the profile of a password login, created at its first sign-in with the next id of the password
   * range (2^50 + n, never reused) and `source: 'password'`; refused when the login is bound to a GitHub profile.
   */
  upsertPasswordLogin?(login: string): Promise<{ ok: true; profile: UserProfile; created: boolean } | { ok: false; code: 'cloud-login-rebound' | 'cloud-profile-damaged'; boundTo?: number }>;
  /** Atomic read-modify-write (write to a temp file, rename). */
  update(id: number, fn: (p: UserProfile) => UserProfile): Promise<UserProfile>;
  list(): Promise<UserProfile[]>;
  /** Profiles this halugraph cannot use (the gateway refuses to start while any exists, spec §13.3). */
  checkProfiles?(): Promise<{ id: number; file: string; kind: 'unreadable' | 'damaged' | 'newer-schema'; message: string }[]>;
  /**
   * Published sites (spec §13.13 Serving): login (lower case) → profile, rebuilt from the profiles at most once a
   * second when their stat keys changed — never a scan per request. `maybeDamaged`: logins a profile that cannot be
   * read may hold (serving answers those 503, never another user's site).
   */
  loginIndex?(): Promise<{ byLogin: ReadonlyMap<string, UserProfile>; maybeDamaged: ReadonlySet<string> }>;
}

export interface SessionRecord {
  /** Opaque public id (shown in the dashboard), never the cookie value. */
  publicId: string;
  userId: number;
  createdAt: number;
  lastUsedAt: number;
  /** min(lastUsed + idle, created + absolute). */
  expiresAt: number;
  ip?: string;
  country?: string;
  userAgent?: string;
}

export type SessionEndReason = 'logout' | 'expired' | 'revoked' | 'end-all' | 'admin' | 'cap';

export interface SessionStore {
  create(userId: number, meta: { ip?: string; country?: string; userAgent?: string }): Promise<{ cookieValue: string; record: SessionRecord }>;
  /** Checks expiry and touches `lastUsedAt` (written at most every 5 min); null when unknown or ended. */
  get(cookieValue: string): Promise<SessionRecord | null>;
  /**
   * Preview access liveness (spec §13.7): the live session with this public id, read **without touching it** (never
   * `lastUsedAt`, never the file's mtime); null when unknown, ended or expired — an expired one is ended (`onEnded`
   * with `expired`, once). Costs one in-memory index look-up and at most one file read (an id the index has not seen
   * since a gateway start lists the sessions folder once, as `end` does).
   */
  peek?(publicId: string): Promise<SessionRecord | null>;
  end(publicId: string, reason: SessionEndReason): Promise<void>;
  endAllFor(userId: number, reason: SessionEndReason): Promise<number>;
  list(userId: number): Promise<SessionRecord[]>;
  /** For closing WebSockets (4401) and dropping in-memory tokens. */
  onEnded(cb: (record: SessionRecord, reason: SessionEndReason) => void): () => void;
  /** Ids of users with at least one live session (the revocation sweep). */
  usersWithSessions?(): Promise<Set<number>>;
  /** End expired sessions (about once an hour) → how many. */
  sweepExpired?(): Promise<number>;
}

/** GitHub user tokens, in memory only, keyed by session public id (spec §13.3). */
export interface UserTokenVault {
  set(publicId: string, token: string, expiresAt: number): void;
  get(publicId: string): string | null;
  delete(publicId: string): void;
}

/** The OAuth + REST calls the gateway makes as the user (implemented against `github.apiUrl` / `webUrl`). */
export interface GithubUserApi {
  authorizeUrl(p: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(p: { code: string; codeVerifier: string; redirectUri: string }): Promise<{ accessToken: string; expiresInSec: number | null }>;
  user(token: string): Promise<GithubIdentity>;
  /** Repositories of the user's installations of the app where `permissions.push` is true. */
  pushableRepos(token: string): Promise<GithubReposResponse['repos']>;
}

export interface AuditLog {
  write(entry: Omit<AuditEntry, 'prev' | 'ts'>): Promise<void>;
  read(before?: string, limit?: number): Promise<AdminAuditResponse>;
  verify(): Promise<{ ok: true; lines: number } | { ok: false; file: string; line: number }>;
}

/**
 * `preview-handoff`: preview hand-offs and completions per session, 30 a minute, burst 30 (spec §13.3, §13.7).
 * Published sites (spec §13.13): `site` (requests per client IP, 1200 a minute), `site-bytes` (MiB of answer bodies per
 * client IP: 512, refilled at 2 a second — taken with `cost`), `publish` (publishes per user: 3, then one per 6 min).
 * *(halugraph AI, spec §13.17)* the broker's own limiter, per user: `ai` (requests: 120, 2 a second — taken first,
 * before any other check), `ai-bytes` (MiB of request bodies: 512, refilled 512 a minute — taken with `cost`),
 * `ai-count` (the broker's own countTokens calls: 10, one per 6 s).
 */
export type RateBucket =
  | 'login'
  | 'login-global'
  | 'login-refused'
  /** *(spec §13.3 Sign-up with a CD-Key)* attempts per unused key (its SHA-256), 20 an hour. */
  | 'signup-key'
  | 'api'
  | 'ws'
  | 'not-found'
  | 'preview'
  | 'preview-handoff'
  | 'site'
  | 'site-bytes'
  | 'publish'
  /** *(M7, zip; spec §13.15)* downloads per user (20 an hour), downloaded MB per user and day, `.zip` uploads per user (10 an hour). */
  | 'download'
  | 'download-bytes'
  | 'upload'
  | 'ai'
  | 'ai-bytes'
  | 'ai-count'
  /**
   * *(assistants, spec §13.19 Limits)* per network: authorize requests, registrations that match no row, unknown tokens and codes;
   * the whole site: matching registrations; calls per connection and per user.
   */
  | 'assistant-authorize'
  | 'assistant-register'
  | 'assistant-refresh'
  | 'assistant-unknown'
  | 'assistant-call'
  | 'assistant-user'
  | 'assistant-send'
  | 'assistant-send-day'
  | 'assistant-open';

export interface RateLimiter {
  /**
   * Take `cost` tokens (default 1; any finite number ≥ 0, fractions too) of `key`'s bucket. It succeeds when the
   * bucket holds at least `min(cost, capacity)`, and may then go below zero (a debt the refill pays back first), so a
   * cost above the capacity passes once the bucket is full.
   */
  take(bucket: RateBucket, key: string, cost?: number): { ok: true } | { ok: false; retryAfterSec: number };
  /**
   * *(M7, zip; spec §13.15 Slots and budget)* Whether `take` with this cost would pass now — nothing is taken. Optional
   * (a test fake may lack it; the caller then treats it as passing).
   */
  peek?(bucket: RateBucket, key: string, cost?: number): { ok: true } | { ok: false; retryAfterSec: number };
  /**
   * *(M7, zip)* Take `cost` unconditionally (a debt the refill pays back first); `left` is what the bucket holds
   * afterwards, below zero when it went into debt. Optional like `peek` (a fake without it charges nothing).
   */
  charge?(bucket: RateBucket, key: string, cost: number): { left: number };
}

// ---------------------------------------------------------------------------
// wsd (spec §13.1) — src/cloud/wsd/*; the process backend's stand-in is src/cloud/wsd/local.ts
// ---------------------------------------------------------------------------

/** Where the gateway reaches a workspace's supervisor. */
export interface WorkspaceEndpoint {
  host: string;
  port: number;
  /** The per-start workspace key (x-halugraph-workspace-key). */
  key: string;
  startedAt: string;
  version: string;
  /** ensure_workspace only: what wsd did to the volume (the gateway audits volume-created / volume-grown). */
  volume?: { created?: boolean; grownToGb?: number };
}

export interface EnsureWorkspaceRequest {
  /** GitHub id. */
  user: number;
  seq: number;
  /** For the generated passwd entry and git config only (validated against LOGIN_RE). */
  login: string;
  name?: string;
  limits: CloudLimits & { tmpBytes: number };
  version: string;
}

export interface WsdStatusRow {
  user: number;
  seq: number;
  endpoint: WorkspaceEndpoint;
  memoryBytes?: number;
  cpuPercent?: number;
}

export interface VolumeUsage {
  bytesUsed: number;
  bytesTotal: number;
  inodesUsed: number;
  inodesTotal: number;
}

/** One push / pull / import job (spec §13.8). */
export interface JobRequest {
  user: number;
  seq: number;
  kind: 'push' | 'pull' | 'import';
  installationId: number;
  repoId: number;
  /** "owner/repo". */
  fullName: string;
  /** push / pull: the remote branch; import: '' for the repository's default branch. */
  branch: string;
  /**
   * push only: the branch inside the bundle when it differs from `branch` ("Push as a new branch": the bundle holds
   * the current branch, pushed as `halugraph/<yyyymmdd-hhmm>`).
   */
  sourceBranch?: string;
  /** The session's GitHub user token; wsd verifies it before minting an installation token. */
  userToken: string;
}

/** The job's result line. */
export interface JobOutcome {
  ok: boolean;
  /** push: the remote sha before (null for a new branch) and after. */
  old?: string | null;
  new?: string;
  rejected?: boolean;
  /** pull / import: the branch the job fetched (import with branch '' → the repository's default branch). */
  branch?: string;
  code?: GitErrorCode;
  error?: string;
}

/**
 * One name of cloud.yaml `firewall.extra_blocked_hosts` as wsd blocks it (spec §13.4 Network; `firewall_check`'s
 * `blockedHosts`, shown by doctor). Addresses are dotted IPv4 (`/32` each in the `HLG-HOSTS` chain).
 */
export interface BlockedHostRow {
  name: string;
  /** The addresses dropped now, sorted. */
  addresses: string[];
  /**
   * The last lookup: `ok` (A records), `none` (NXDOMAIN / NODATA, or no address that may be blocked: blocks nothing once
   * the last addresses are older than 24 h), `failed` (timeout, SERVFAIL … of every resolver: the last addresses stay
   * blocked), `pending` (not asked yet).
   */
  status: 'ok' | 'none' | 'failed' | 'pending';
  /** ISO time of the last answer with records (the addresses' age); null when there never was one. */
  resolvedAt: string | null;
  /** ISO time of the last lookup; null before the first. */
  checkedAt: string | null;
  /**
   * `failed`: why; `none`: the resolver's code (ENOTFOUND, ENODATA) or "no address that may be blocked (…)"; `ok`: a
   * resolver that failed while another answered (`via <server>: …`).
   */
  error?: string;
  /** Addresses of the last answer that are never blocked (the ranges HLG-FWD drops anyway, the subnet pool, `docker.dns`). */
  ignored?: string[];
  /** Addresses of the last answer beyond the 8 a name may block: not blocked (doctor warns). */
  capped?: string[];
  /** Failed lookups for 24 h or more: the addresses stay blocked, doctor warns. */
  stale?: true;
}

/**
 * The verbs of spec §13.1. Wire format (src/cloud/wsd/protocol.ts), one request per connection: one JSON line
 * `{verb, …args}` in; for `job` with kind push the bundle follows in frames (`[u32 big-endian length][bytes]`,
 * ≤ 1 MiB each, ended by a zero-length frame, ≤ 2 GiB in all); out: one JSON line `{ok:true, …}` /
 * `{ok:false, error, code?}`; a pull / import answer `{ok:true, outcome, bundleBytes}` is followed by exactly
 * `bundleBytes` bytes.
 */
export interface WsdApi {
  ping(): Promise<{ version: string }>;
  ensureWorkspace(r: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WorkspaceEndpoint>;
  stopWorkspace(user: number, reason: string): Promise<void>;
  stopAll(reason: string): Promise<void>;
  status(): Promise<WsdStatusRow[]>;
  /** null when the user has no volume yet. */
  usage(user: number): Promise<VolumeUsage | null>;
  /** *Admin* (served on admin.sock only: wsd.sock refuses it; the gateway never calls it). */
  grow(user: number, gb: number): Promise<void>;
  /** push: `input` is the bundle; pull / import: the outcome comes with the bundle stream. */
  job(r: JobRequest, input: Readable | null, signal?: AbortSignal): Promise<{ outcome: JobOutcome; bundle?: Readable }>;
  /** `blockedHosts`: each name of `firewall.extra_blocked_hosts` (absent when none is configured, or from an older wsd). */
  firewallCheck(): Promise<{ ok: boolean; missing: string[]; blockedHosts?: BlockedHostRow[] }>;
  /** *Admin* (admin.sock only; `users retire`): stop the workspace, move its image to retired/ → the retired file's name. */
  retire?(user: number): Promise<string>;
  close(): void;
}

// ---------------------------------------------------------------------------
// The supervisor's control API (spec §13.1) — server src/cloud/workspace/supervisor.ts, client …/client.ts
// Every request carries x-halugraph-workspace-key; everything it answers is untrusted.
// ---------------------------------------------------------------------------

export interface SupervisorProject {
  slug: string;
  name?: string;
  running: boolean;
  /** The project server's loopback port inside the workspace (proxied as /p/<slug>/…). */
  port?: number;
  previewPort?: number;
  /** The project server's terminal token (the gateway checks ^[A-Za-z0-9_-]{43}$). */
  terminalToken?: string;
  startedAt?: string;
}

export interface SupervisorActivity {
  /** Max over the project servers' activity and the supervisor's own (project create / trash …); null when none. */
  lastActivityAt: string | null;
  projects: { slug: string; activity: ActivityResponse }[];
}

export interface SupervisorStartOptions {
  hosted: HostedInfo;
  /** e.g. "https://<preview-id>.<preview_domain>/preview/". */
  previewBaseUrl: string;
  publicOrigin: string;
  maxAttachmentMb: number;
  codexSandbox: 'none' | 'native';
  /** The user's limit of running project servers (ACL override, 1…64); else the supervisor's flag. */
  maxRunningProjects?: number;
  /** Where Push runs: `gateway` (GitHub App jobs, `auth: github`) or `workspace` (the user's own credentials, `auth: password`). */
  push?: 'gateway' | 'workspace';
  /**
   * *(halugraph AI, spec §13.17)* Set whenever cloud.yaml has `ai:` — the same for every user (the capability; who may
   * use it is the gateway's `/me` and the broker's business). The supervisor then writes the workspace's OpenCode
   * files at each project start (when its forwarder runs); absent → no files, no halugraph AI in that project.
   */
  ai?: AiStartOptions;
  /** *(brands, spec §13.18)* The AIs the site offers (`siteOffer`), only when its brand has a list; absent = all. */
  agents?: OfferedAi[];
}

/** *(halugraph AI)* `SupervisorStartOptions.ai` (spec §13.17 Start options): checked by `asStartOptions` (a bad field → 400). */
export interface AiStartOptions {
  /** `AI_MODEL_RE`; the default. */
  model: string;
  /** Always one of these three: a running older supervisor refuses the start with another level. */
  thinking: 'low' | 'medium' | 'high';
  /** OpenCode's `limit.context` and `limit.output` for the model. */
  contextTokens: number;
  maxOutputTokens: number;
  /** Today's price in USD per 1M tokens, for OpenCode's own cost display only (the broker meters); absent when none. */
  price?: { input: number; output: number; cachedInput: number };
  /** Every model offered today, the default first, each with its real level. An older supervisor drops this field. */
  models?: { model: string; thinking: AiThinking; price?: { input: number; output: number; cachedInput: number }; note?: string }[];
  /**
   * *(the local model)* Only with `ai.local`; `model` is its id (`local-…`). A field of its own, because a running older supervisor drops an
   * unknown field and refuses a start whose `models` name anything but Gemini's. A malformed one is dropped, never a refused start.
   */
  local?: { model: string; name: string; contextTokens: number; maxOutputTokens: number };
}

/** A template's repository as the supervisor gets it (spec §13.8 New project from a template). */
export interface TemplateSource {
  /** The template's id (a slug): named in the commit message. */
  id: string;
  /** https:// git URL (http:// only with insecureHttp, on a loopback host); git gets exactly this string. */
  url: string;
  /** Absent: the repository's default branch (its HEAD). */
  branch?: string;
  /** Allow http:// (insecure_dev; loopback hosts only). */
  insecureHttp?: boolean;
}

export interface SupervisorClient {
  /** GET /control/projects */
  projects(): Promise<SupervisorProject[]>;
  /** GET /control/projects/<slug> → null on 404 */
  project(slug: string): Promise<SupervisorProject | null>;
  /** POST /control/projects {slug, name?, description?} */
  create(r: { slug: string; name?: string; description?: string }): Promise<SupervisorProject>;
  /**
   * POST /control/projects/template {slug, name?, description?, template} — a clone of the template's repository with
   * its history and no remote (spec §13.8 New project from a template); answered like `create`.
   */
  createFromTemplate(r: { slug: string; name?: string; description?: string; template: TemplateSource }): Promise<SupervisorProject>;
  /** POST /control/projects/import?slug=&branch= (body: the bundle) */
  importBundle(r: { slug: string; branch: string }, bundle: Readable): Promise<SupervisorProject>;
  /** POST /control/projects/<slug>/rename {to} */
  rename(slug: string, to: string): Promise<SupervisorProject>;
  /** POST /control/projects/<slug>/trash */
  trash(slug: string): Promise<{ trashedAs: string }>;
  /** POST /control/projects/<slug>/start {SupervisorStartOptions} — 409 when running from a terminal or over the limit */
  start(slug: string, o: SupervisorStartOptions): Promise<SupervisorProject>;
  /** POST /control/projects/<slug>/stop */
  stop(slug: string): Promise<void>;
  /** GET /control/projects/<slug>/git → the project server's GitRemoteInfo (untrusted) */
  git(slug: string): Promise<GitRemoteInfo>;
  /** POST /control/projects/<slug>/bundle {branch} → `git bundle create - refs/heads/<branch>` (≤ 2 GiB) */
  bundle(slug: string, branch: string, signal?: AbortSignal): Promise<Readable>;
  /** POST /control/projects/<slug>/pull?branch= (body: the bundle) → the project server's pull */
  pull(slug: string, branch: string, bundle: Readable, signal?: AbortSignal): Promise<GitPullResult>;
  /** POST /control/projects/<slug>/tracking {branch, sha} → refs/remotes/github/<branch> */
  setTracking(slug: string, branch: string, sha: string): Promise<void>;
  /** GET /control/activity */
  activity(): Promise<SupervisorActivity>;
  /** GET /control/usage (display only) */
  usage(): Promise<{ projects: { slug: string; bytes: number; compilesBytes: number }[]; trashBytes: number; measuredAt: string }>;
  /** POST /control/trash/empty */
  emptyTrash(): Promise<void>;
  /** POST /control/shutdown */
  shutdown(): Promise<void>;
  /**
   * *(agent compiles, spec §13.5)* PUT /control/disk {SupervisorDiskState}: the gateway's view of the disk, for the
   * project servers' gate of the agent's compile requests. Throws a `SupervisorError` with code `outdated` when the
   * supervisor is older than the route (a 404 / 405 without a code). Optional like `siteArchive` (an older fake).
   */
  disk?(state: SupervisorDiskState): Promise<void>;
  /**
   * POST /control/projects/<slug>/site-archive {compile, maxFiles, maxBytes} (spec §13.13 The snapshot copy) → the
   * archive body (exactly `SITE_ARCHIVE_CONTENT_TYPE`), to be parsed as hostile by the gateway's receiver. Throws a
   * `SiteArchiveError` for a refusal (a 404 without a `code`: `outdated`). Needs no project server.
   */
  siteArchive?(slug: string, req: SiteArchiveRequest, signal: AbortSignal): Promise<Readable>;
  /*
   * *(M7, zip; spec §13.15)* Project archives. Optional like `siteArchive` (a fake or an older client may lack them).
   * Every refusal is a `ZipWorkspaceError`: its `refusal` checked by `asZipRefusal`, a 404 without a `code` read as
   * `outdated`; the supervisor's free text goes to the gateway's journal only.
   */
  /** GET /control/zip → true; 404 → false (a supervisor without the zip routes). */
  zipProbe?(): Promise<boolean>;
  /** POST /control/projects/<slug>/zip/check {} → the check (untrusted: `asZipCheck`). */
  zipCheck?(slug: string, signal?: AbortSignal): Promise<SupervisorZipCheck>;
  /** POST /control/projects/<slug>/zip {history, folder} → the `.zip` stream (exactly `application/zip`); `folder` matches `ZIP_STEM_RE`. */
  zip?(slug: string, o: { history: boolean; folder: string }, signal: AbortSignal): Promise<Readable>;
  /** POST /control/uploads (the raw `.zip`, sent with `Content-Length: bytes`) → the saved upload's id. */
  saveUpload?(body: Readable, bytes: number, signal: AbortSignal): Promise<{ upload: string; bytes: number }>;
  /** POST /control/projects/zip → the new project and its structured warnings; the client waits 7 minutes. */
  createFromZip?(r: SupervisorZipCreate, signal?: AbortSignal): Promise<SupervisorZipProject>;
}

/**
 * *(agent compiles, spec §13.5)* What the gateway knows about the user's disk, pushed to the supervisor
 * (`PUT /control/disk`) after every usage poll, whenever the host's low-disk state flips, and right after a start; the
 * supervisor keeps it in `disk.json` for the project servers. The volume part (`level`, `usedBytes`, `quotaBytes`,
 * `measuredAt`) is all null before the first measurement (the project server then measures the volume itself, statfs).
 */
export interface SupervisorDiskState {
  level: CloudUsage['level'] | null;
  usedBytes: number | null;
  quotaBytes: number | null;
  /** The host is low on disk (sparse images below `store.host_min_free_gb`): 507 for everyone. */
  hostLow: boolean;
  /** When the gateway measured the volume (ISO 8601). */
  measuredAt: string | null;
}

/** *(M7, zip)* The supervisor's check: the gateway's answer without the file name (the gateway makes that). */
export type SupervisorZipCheck = Omit<CloudZipCheckResponse, 'file'>;

/** *(M7, zip)* `POST /control/projects/zip`: `upload` an id `saveUpload` answered (`^upload-[A-Za-z0-9]{6}$`), `file` the browser's file name. */
export interface SupervisorZipCreate {
  slug: string;
  name?: string;
  description?: string;
  upload: string;
  file: string;
}

/**
 * *(M7, zip)* A project made from a `.zip`, with at most 20 warnings (`asZipWarnings`) and, when the workspace had
 * more, `warningsTotal`: how many (a whole number above the list's length; the gateway's "and N more warnings.").
 */
export type SupervisorZipProject = SupervisorProject & { warnings?: ZipWarning[]; warningsTotal?: number };

/**
 * *(M7, zip)* A refused zip request of the supervisor (like `SiteArchiveError`). `code` is a `ZipRefusalCode`, a code
 * the template routes share (`busy`, `exists`, `full`, `timeout`, `cancelled`, `not-found`, `bad-request`) or
 * `outdated` (a 404 without a code); `refusal` is set, checked by `asZipRefusal`, for a structured refusal.
 */
export class ZipWorkspaceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly refusal?: ZipRefusalInfo,
  ) {
    super(code);
    this.name = 'ZipWorkspaceError';
  }
}

// ---------------------------------------------------------------------------
// Published sites (spec §13.13) — the archive (supervisor → gateway) and the site store (src/cloud/gateway/sites.ts)
// ---------------------------------------------------------------------------

export interface SiteArchiveRequest {
  /** A compile id, or 'latest' (the succeeded compile that finished last; `newestSucceeded`). */
  compile: string;
  maxFiles: number;
  maxBytes: number;
}

/** The archive's first line: one JSON object of exactly these keys, ≤ `MAX_SITE_HEADER_BYTES` with its "\n". */
export interface SiteArchiveHeader {
  v: 1;
  /** The compile id archived (equal to the requested one when an id was given). */
  compile: string;
  /** 1…max_site_files. */
  files: number;
  /** 0…max_site_mb MiB. */
  bytes: number;
  /** 1…`MAX_SITE_PATH_TOTAL_BYTES`: the paths' UTF-8 bytes together. */
  pathBytes: number;
  /** Hidden names left out, 0…10⁶ (display only). */
  skipped: number;
}

/**
 * The supervisor's refusal body (JSON ≤ `MAX_SITE_REFUSAL_BYTES`; untrusted): `code` (`nothing-built`, `no-such-build`,
 * `too-large`, `refused-content`) with the structured fields of a `SiteRefusal`. `error` is free text for the journal
 * only: it never reaches a page, a toast or the audit log.
 */
export interface SiteArchiveRefusal {
  code: string;
  rule?: string;
  path?: string;
  count?: number;
  bytes?: number;
  limit?: number;
  error?: string;
}

export type SiteArchiveErrorCode = 'nothing-built' | 'no-such-build' | 'too-large' | 'refused-content' | 'outdated';

/** A refused archive request (`SupervisorClient.siteArchive`); `refusal` is checked (`asSiteRefusal`), never free text. */
export class SiteArchiveError extends Error {
  constructor(
    readonly code: SiteArchiveErrorCode,
    readonly refusal?: SiteRefusal,
  ) {
    super(code);
    this.name = 'SiteArchiveError';
  }
}

/** One live snapshot in `sites/index.json`. */
export interface SiteRecord {
  userId: number;
  projectId: string;
  /** The project's slug at the last publish (shown for an orphan). */
  slug: string;
  /** `v/<version>`: 24 random hex. */
  version: string;
  compile: string;
  publishedAt: string;
  bytes: number;
  files: number;
  skipped: number;
  /** SHA-256 of the snapshot's manifest (hex). */
  sha256: string;
}

/** A user's sites, block and epoch (in memory, fresh within 1 s of a change on disk). */
export interface UserSites {
  userId: number;
  /** The login last seen (for `site-host-changed`). */
  login: string;
  defaultProjectId: string | null;
  /** Raised by every unpublish and block; a publish whose epoch moved ends `cancelled`. Only grows. */
  epoch: number;
  sites: SiteRecord[];
  block: { by: string; at: string; reason: string } | null;
  /** The login before the last host change the sweep saw (the admin page's "was <old>" for 30 days); absent when none. */
  previousLogin?: { login: string; at: string };
}

/** A quarantined snapshot (spec §13.13 Access and takedown): taken down by an admin or the CLI, kept 30 days as evidence. */
export interface QuarantinedSnapshot {
  version: string;
  userId: number;
  projectId: string;
  slug: string;
  by: string;
  at: string;
  reason: string;
  /** When the sweep deletes it (30 days; now with `sites unpublish --purge`). */
  until: string;
  compile: string;
  publishedAt: string;
  bytes: number;
  files: number;
}

/** A loaded snapshot manifest, kept compact (path (NFC) → index; sizes; ETags). */
export interface SiteManifest {
  version: string;
  compile: string;
  size(i: number): number;
  /** The strong ETag, `"<first 32 hex of the SHA-256>"`. */
  etag(i: number): string;
  /** The file's index for an exact NFC path, else -1. */
  lookup(path: string): number;
  /** Whether `path` (NFC, no trailing slash) is a folder of the snapshot. */
  isFolder(path: string): boolean;
  /** The snapshot's top-level names (for shadowing). */
  topNames: readonly string[];
}

/** A publish in progress: its staging folder under `sites/.staging/`. */
export interface SiteStaging {
  /** Write one received file as `f/<n>` (`O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`, 0600, SHA-256 while writing); exactly `size` bytes or reject. */
  add(path: string, size: number, body: AsyncIterable<Buffer>): Promise<void>;
  /** Check the manifest (`siteManifestProblem`), write it, fsync → its SHA-256 and the version name. */
  seal(o: { slug: string; compile: string; skipped: number }): Promise<{ sha256: string; version: string }>;
  /**
   * The switch's step 3 (under the per-user mutex and `sites/.lock`). Fails with a code: `cancelled` (the epoch moved),
   * `too-many-sites`, `publish-blocked`, `project-gone`; any failure removes `v/<version>`.
   */
  commit(o: { epoch: number; makeDefault: boolean; stillValid: () => Promise<boolean> }): Promise<SiteRecord>;
  /** Remove the staging folder (a failed or cancelled publish). */
  discard(): Promise<void>;
}

export type SiteUnpublishReason = 'user' | 'admin' | 'trash' | 'retired' | 'cli';

/** What one sweep of the site store found and did (the gateway audits the first three, `auditLater`). */
export interface SiteSweepEvents {
  /** Sites whose project record disappeared (each reported once). */
  orphaned: { userId: number; login: string; projectId: string; slug: string }[];
  /** Orphans re-attached to a project of the same user with the same slug and no site of its own. */
  reattached: { userId: number; login: string; slug: string; fromProjectId: string; projectId: string }[];
  /** Users whose login changed since the last sweep (their host moved). */
  hostChanged: { userId: number; from: string; to: string }[];
  /** Snapshots deleted: retired (after 5 min), quarantine ended, unowned leftovers (after 1 h). */
  deleted: { version: string; why: 'retired' | 'quarantine' | 'leftover' }[];
  /** Staging folders deleted (unowned, older than 1 h). */
  stagingRemoved: number;
  /**
   * *(featured)* Pins that followed a re-attached orphan to its new project id in the same write (the approval kept;
   * no audit line: `site-reattached` says it).
   */
  repinned?: { userId: number; fromProjectId: string; projectId: string }[];
}

/** `data_dir/sites/` (spec §13.13 Storage), owned by src/cloud/gateway/sites.ts. */
export interface SiteStore {
  /** `damaged`: an index or blocks file that cannot be read, or a missing index while snapshots exist. */
  state(): 'ok' | 'damaged';
  /** In memory (fresh within 1 s). */
  ofUser(userId: number): UserSites;
  all(): UserSites[];
  manifest(version: string): Promise<SiteManifest | null>;
  /** The snapshot's file `index` (`O_RDONLY|O_NOFOLLOW`; its size checked against the manifest). */
  open(version: string, index: number): Promise<FileHandle>;
  stage(userId: number, projectId: string): Promise<SiteStaging>;
  /**
   * Raises the epoch; `quarantine` (admin, CLI) keeps the snapshot 30 days as evidence. null when there was no site.
   * *(featured)* Also removes the work's pin in the same write — first, and even when there was no site — and pushes
   * it to `out.unpinned` (reason: user → `unpublished`, trash → `trashed`, admin / cli → `quarantined`, retired →
   * `retired`). A failed `featured.json` write never fails the takedown (see `featured`).
   */
  unpublish(userId: number, projectId: string, reason: SiteUnpublishReason, quarantine?: { by: string; reason: string }, out?: FeaturedOut): Promise<SiteRecord | null>;
  /** As `unpublish`, for every site of the user; every pin of the user goes to `out.unpinned`. */
  unpublishAll(userId: number, reason: SiteUnpublishReason, out?: FeaturedOut): Promise<SiteRecord[]>;
  setDefault(userId: number, projectId: string | null): Promise<UserSites>;
  /** Raises the epoch (a running publish is cancelled). *(featured)* Removes every pin of the user (reason `blocked`). */
  block(userId: number, by: string, reason: string, out?: FeaturedOut): Promise<void>;
  unblock(userId: number): Promise<void>;
  /** Retired and quarantined snapshots, leftovers, orphans and host changes (every 60 s, in the background). */
  sweep(profiles: readonly UserProfile[]): Promise<SiteSweepEvents>;
  totals(): { users: number; sites: number; bytes: number; quarantinedBytes: number; pendingBytes: number };
  /** Every quarantined snapshot (the admin page lists them); a store without it shows none. */
  quarantined?(): QuarantinedSnapshot[];
  /**
   * *(featured, spec §13.16)* The pins in page order, in memory (fresh within 1 s). Pins a takedown removed whose
   * `featured.json` write failed are left out (kept in memory and written at the next locked write or sweep).
   * `damaged`: the file exists but cannot be used (`problem` names the file and the rule, never its content); then
   * `pins` is empty. A store without it has no pins.
   */
  featured?(): FeaturedFileState;
  /**
   * Pin (not pinned: at `at`, default last), approve (`approve` on a pinned work: it takes the live build) or move
   * (`at` on a pinned work). Under `sites/.lock` it re-reads `featured.json` and the index, then calls `check` (the
   * caller re-reads the owner's profile), then checks `build` against the live build. Throws `SiteStoreError` with a
   * `FeaturedStoreErrorCode` (or `sites-unavailable`); a refusal writes nothing.
   */
  pin?(r: FeaturedPinRequest): Promise<FeaturedPinResult>;
  /**
   * Remove the pin of `projectId`, or every pin of the user (`null`), with `reason`. `pinnedAt`: compare and delete —
   * only a pin pinned at that time is removed. → what was removed (empty when nothing was pinned).
   */
  unpin?(userId: number, projectId: string | null, reason: FeaturedUnpinReason, o?: { pinnedAt?: string }): Promise<FeaturedRemoved[]>;
  /** The featured sweep's sightings (`hiddenSince` / `hiddenAs`; null clears both); a pin whose `pinnedAt` moved is left alone. */
  markHidden?(updates: readonly FeaturedHiddenUpdate[]): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// *(featured)* Featured works on the publish domain (spec §13.16) — the pins (sites.ts, featuredFile.ts), the cards
// (siteCard.ts, siteCards.ts), the view (featuredView.ts), the sweep (featuredSweep.ts), the apex (featuredHost.ts)
// ---------------------------------------------------------------------------

/** A state the featured sweep waits 10 minutes on before it unpins (`FEATURED_UNPIN_GRACE_MS`). */
export type FeaturedGracedState = 'not-published' | 'project-gone' | 'access' | 'not-allowed' | 'login';

/** One pin of `data_dir/sites/featured.json` (the format: `src/cloud/gateway/featuredFile.ts`). */
export interface FeaturedPin {
  userId: number;
  /** 12 hex. */
  projectId: string;
  /** The approved build: its snapshot version (24 hex) and compile id. */
  version: string;
  compile: string;
  pinnedAt: string;
  /** The admin's login, or `halugraph-cloud (host)` (`FEATURED_BY_HOST`). */
  pinnedBy: string;
  /** Both or neither: the last approval of a new build. */
  approvedAt?: string;
  approvedBy?: string;
  /** Both or neither: the featured sweep's first sighting of a graced state (persisted, so a restart does not reset it). */
  hiddenSince?: string;
  hiddenAs?: FeaturedGracedState;
}

/** `SiteStore.featured()`. */
export interface FeaturedFileState {
  state: 'ok' | 'damaged';
  pins: readonly FeaturedPin[];
  /** For `damaged`: the file and the rule (`cloud-featured-damaged`), never the content. */
  problem?: string;
}

/** A pin a store write removed; the caller writes its `featured-unpin` line. */
export interface FeaturedRemoved {
  pin: FeaturedPin;
  /** Its 1-based position before the removal. */
  position: number;
  reason: FeaturedUnpinReason;
  /** The removal is not on disk yet (a failed `featured.json` write; the store retries it). */
  pending?: true;
}

/** The optional collector of `unpublish` / `unpublishAll` / `block`. */
export interface FeaturedOut {
  unpinned?: FeaturedRemoved[];
}

/** The refusal codes of `SiteStore.pin` (thrown as `SiteStoreError`). */
export type FeaturedStoreErrorCode = 'not-published' | 'not-served' | 'build-changed' | 'feature-opt-out' | 'too-many-pins' | 'bad-position' | 'pins-changed' | 'featured-unavailable';

export interface FeaturedPinRequest {
  userId: number;
  projectId: string;
  /** New pin: 1…n+1 (default n+1). Pinned: 1…n (absent: stays). Else `bad-position`. */
  at?: number;
  /**
   * On a pinned work: take the live build and renew `approvedAt` / `approvedBy` — also when it is the build the pin
   * holds already (the admin looked again). A new pin always takes the live build.
   */
  approve?: boolean;
  /** The compile id the caller saw; `build-changed` when the live build differs. */
  build?: string;
  /** `pinnedBy` / `approvedBy`. */
  by: string;
  /** `featuredMax(publish)`: a new pin past it is `too-many-pins` (0: always). */
  max: number;
  /** Under the lock, before the write: the caller's re-check (the owner's profile re-read) → null, or a refusal. */
  check?: () => Promise<FeaturedStoreErrorCode | null>;
  /**
   * What the caller decided on: the work is pinned (true: an approval or a move) or not (false: a new pin). Under the
   * lock a work that is not (or is) pinned any more is `pins-changed`, before anything else is checked, so a move never
   * becomes a new pin of the live build. Absent: either.
   */
  expectPinned?: boolean;
}

export type FeaturedPinResult =
  | { action: 'pinned'; position: number; pin: FeaturedPin }
  | { action: 'approved' | 'moved'; from: number; position: number; pin: FeaturedPin }
  | { action: 'unchanged'; position: number; pin: FeaturedPin };

export interface FeaturedHiddenUpdate {
  userId: number;
  projectId: string;
  /** The pin as the sweep saw it (compare and update). */
  pinnedAt: string;
  /** null clears both. */
  hidden: { since: string; as: FeaturedGracedState } | null;
}

/** A published build's card (spec §13.16 Card data); every text cleaned by `cleanDisplayText`. `{}`: a text card with the slug. */
export interface SiteCard {
  title?: string;
  description?: string;
  image?: SiteCardImage;
  /** Hosts the build's `<head>` loads scripts from, off the snapshot (≤ 3). */
  scriptHosts?: string[];
}

/** The card's picture: a file of the snapshot that passed the checks. */
export interface SiteCardImage {
  /** The snapshot path (NFC). */
  path: string;
  /** Its index in the manifest. */
  index: number;
  /** The manifest's strong ETag, `"<32 hex>"`. */
  etag: string;
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  /** As displayed (EXIF orientations 5–8 swap the sides). */
  width: number;
  height: number;
  /** Bytes. */
  size: number;
  alt?: string;
}

/** The per-version card cache (`src/cloud/gateway/siteCards.ts`). */
export interface SiteCardSource {
  /** The card of a snapshot version, made at most once; null while it cannot be made (gone, or an I/O error retried after 60 s). */
  get(version: string): Promise<SiteCard | null>;
  /** The cards ready within `budgetMs` (in all); the rest are absent and arrive through `onLate`. */
  getAll(versions: readonly string[], budgetMs: number): Promise<Map<string, SiteCard>>;
  /** A card finished after its `getAll` budget ran out (the view rebuilds). */
  onLate(cb: (version: string) => void): () => void;
  /** The version was deleted (the site sweep's `deleted`). */
  forget(version: string): void;
}

/** One shown work of the Featured page. */
export interface FeaturedItem {
  /** 1 = the hero. */
  place: number;
  /** 1-based position in `featured.json`. */
  position: number;
  pin: FeaturedPin;
  login: string;
  /** The project's current slug. */
  slug: string;
  /** `<scheme>//<login>.<d>[:port]/<slug>/`. */
  url: string;
  /** `siteOriginOf(…)`, for `frame-src`. */
  origin: string;
  /** `artistOf(profile).shownName`. */
  artist: string;
  homepage?: string;
  /** The live site (its version is the approved one). */
  site: SiteRecord;
  card: SiteCard;
  /** `/_/featured/<32 hex>.<png|jpg|webp>` when the card has a picture. */
  picture?: string;
}

/** A pin the view does not show, and why. */
export interface FeaturedHidden {
  position: number;
  pin: FeaturedPin;
  state: FeaturedState;
  /** The owner's login and the project's slug, when known. */
  login?: string;
  slug?: string;
  /** The live site, when published (e.g. `changed`: the build waiting for approval). */
  site?: SiteRecord;
}

/** A picture `/_/featured/` answers. */
export interface FeaturedPicture {
  version: string;
  index: number;
  size: number;
  etag: string;
  mime: SiteCardImage['mime'];
}

/** What the apex shows now (`src/cloud/gateway/featuredView.ts`). */
export interface FeaturedView {
  /** `damaged`: `featured.json`; `unknown`: the site store is not ok or the ACL never loaded valid. Then nothing is shown or unpinned. */
  state: 'ok' | 'unknown' | 'damaged';
  /** Changes iff what the page shows changes (the page's memo and ETag). */
  key: string;
  items: readonly FeaturedItem[];
  hidden: readonly FeaturedHidden[];
  /** Pins in `featured.json`. */
  pins: number;
  /** `<32 hex>.<ext>` → the picture, while shown or within `RETIRED_KEEP_MS` after; else null. */
  picture(name: string): FeaturedPicture | null;
}

export interface FeaturedViewSource {
  /** Memoised 1 s; rebuilt at once after `invalidate()`. */
  current(): Promise<FeaturedView>;
  /** After a write of this gateway (pin, unpin, takedown, profile). */
  invalidate(): void;
}

// ---------------------------------------------------------------------------
// Gateway composition — core (server / router / policy / proxy) ↔ services (workspaces, API, git) ↔ identity
// ---------------------------------------------------------------------------

/** Where the proxy sends a project's requests (`pathPrefix` + the project-relative path). */
export interface ProjectTarget {
  host: string;
  port: number;
  key: string;
  /** "/p/<slug>" */
  pathPrefix: string;
  /** "/pv/<slug>" */
  previewPathPrefix: string;
  terminalToken: string;
  version: string;
}

export type WorkspaceRefusal = 'busy' | 'starting' | 'full' | 'store-full' | 'volume-check-failed' | 'failed' | 'too-many-projects' | 'running-elsewhere';

export class WorkspaceUnavailable extends Error {
  constructor(
    readonly reason: WorkspaceRefusal,
    message: string,
    readonly retryAfterSec?: number,
    /** For too-many-projects: the running slugs (the page offers Stop buttons). */
    readonly running?: string[],
  ) {
    super(message);
    this.name = 'WorkspaceUnavailable';
  }
}

/** *(assistants, spec §13.19)* How `ensureProject` starts something for an assistant. */
export interface EnsureProjectOptions {
  /** false: never stop another project to make room (nor restart this one); `too-many-projects` instead. */
  evict?: boolean;
  /** Awaited right before the workspace or the project server is started; a throw starts nothing. */
  before?: (what: 'workspace' | 'project') => Promise<void>;
}

export interface WorkspaceManager {
  status(userId: number): CloudWorkspace;
  /** Start the workspace (admission, spec §13.4) without waiting; returns the start operation. */
  start(user: UserProfile): CloudOperation;
  /** Workspace and project server running → the target; else throws WorkspaceUnavailable (starting it when allowed). */
  ensureProject(user: UserProfile, project: ProjectRecord, o?: EnsureProjectOptions): Promise<ProjectTarget>;
  /** Never starts anything (previews): the target when the project server runs, else null. */
  peekProject(userId: number, slug: string): ProjectTarget | null;
  supervisor(userId: number): SupervisorClient | null;
  /** User activity seen by the gateway (spec §13.4 idle). */
  noteUserActivity(userId: number): void;
  /** Counted per user for the "open UI" display and limits. */
  noteWebSocket(userId: number, delta: 1 | -1): void;
  /** The last statfs measurement of the user's volume (polled every 60 s while running), or null (spec §13.5). */
  usage(userId: number): CloudUsage | null;
  /** Sparse images only: the host is below `store.hostMinFreeGb` → uploads, compiles and new projects get 507 for everyone. */
  hostLowOnDisk(): boolean;
  stop(userId: number, reason: string): Promise<void>;
  /** Re-attach to running workspaces after a gateway restart (wsd status). */
  reconcile(): Promise<void>;
  /** Status changes (the core closes the user's sockets with 4503 on stopping / stopped / failed). */
  onStatus?(cb: (userId: number, ws: CloudWorkspace) => void): () => void;
  /**
   * *(assistants, spec §13.19 The last note)* Called while they still run, before the gateway stops project servers (alone or
   * with their workspace); the stop waits for it, `BEFORE_STOP_MS` at most. Not for a revocation.
   */
  onBeforeStop?(cb: (userId: number, slugs: string[]) => Promise<void>): () => void;
  /**
   * *(halugraph AI, spec §13.17)* The running workspaces with their number and per-start key, for the broker's `sync`
   * (the gateway sends only `aiKeyOf(key)`). Internal: never part of an API answer.
   */
  runningEndpoints?(): { userId: number; seq: number; key: string }[];
  close(): Promise<void>;
}

export interface OperationStore {
  create<T extends GitOperation | CloudOperation>(op: Omit<T, 'id' | 'startedAt' | 'state'>, ownerId: number): T;
  update(id: string, patch: Partial<GitOperation> | Partial<CloudOperation>): void;
  /** Only the owner sees an operation; kept 1 h after it ends. */
  get(id: string, ownerId: number): GitOperation | CloudOperation | null;
}

/** What every gateway route handler receives (built by the core after the §13.3 request checks). */
export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  requestId: string;
  clientIp: string;
  session: SessionRecord | null;
  user: UserProfile | null;
  /** Parsed JSON body of a mutating request (≤ 10 MB); undefined for GET / HEAD. */
  body?: unknown;
  /** Route parameters (`:slug`, `:id` …). */
  params: Record<string, string>;
  /** Project-scope routes: the project (owner already checked). */
  project?: ProjectRecord;
}

export interface GatewayRoute {
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
  /**
   * Gateway scope: a path under `/_`, e.g. "/api/projects/:slug/rename".
   * Project scope: a path under `/<login>/<slug>`, e.g. "/api/git/push".
   */
  path: string;
  scope: 'gateway' | 'project';
  auth: 'none' | 'user' | 'admin';
  /** Body handling: JSON (default for mutating), none, or raw (the handler reads the stream). */
  body?: 'json' | 'none' | 'raw';
  handle(c: RouteContext): Promise<void>;
}

/** Everything a route module may use; built once by src/cloud/gateway/server.ts. */
export interface GatewayDeps {
  config: CloudConfig;
  secrets: GatewaySecrets;
  clock: Clock;
  acl: AclSource;
  users: UserStore;
  sessions: SessionStore;
  tokens: UserTokenVault;
  github: GithubUserApi;
  audit: AuditLog;
  rate: RateLimiter;
  wsd: WsdApi;
  workspaces: WorkspaceManager;
  operations: OperationStore;
  log: (line: string) => void;
  /** The site store (spec §13.13), present while publishing is on (`config.publish`). */
  sites?: SiteStore;
  /** *(featured, spec §13.16)* The featured view and the card cache, present while publishing is on. */
  featured?: FeaturedViewSource;
  cards?: SiteCardSource;
  /**
   * *(halugraph AI, spec §13.17)* The broker's control client, present while cloud.yaml has `ai:` — docker: through
   * `AI_CONTROL_SOCKET`; the process backend: the in-process broker of `halugraph-cloud dev` / the harness, else absent.
   */
  ai?: AiClient;
  /**
   * *(assistants, spec §13.19)* The connected assistants. The gateway always makes it: with the feature off its addresses do not
   * exist, but whatever ends a user's access still ends their connections.
   */
  assistants?: AssistantAccess;
}

/** *(assistants, spec §13.19 When access ends)* Who ended a connection, for the audit line; absent: the gateway itself. */
export interface AssistantEndedBy {
  actor: { id: number; login: string } | null;
  ip?: string;
  requestId?: string;
}

/** *(assistants, spec §13.19)* What the rest of the gateway does with the connected assistants (`src/cloud/assistants/service.ts`). */
export interface AssistantAccess {
  /** cloud.yaml has `assistants:`. */
  readonly enabled: boolean;
  /** End every connection, code and request of a user → how many connections. */
  endAllFor(userId: number, reason: string, by?: AssistantEndedBy): Promise<number>;
  /** End the connections a session approved, with the user's codes and requests → how many connections. */
  endApprovedBy(userId: number, sessionId: string, reason: string, by?: AssistantEndedBy): Promise<number>;
  /** How many connections a user has. */
  count(userId: number): number;
  /** End what has run out, and what belongs to a user who may no longer sign in or whose password changed (the revocation sweep). */
  sweep(): Promise<void>;
}

/**
 * *(halugraph AI, spec §13.17)* The gateway's side of the broker (src/cloud/gateway/aiClient.ts): it pushes the
 * desired state (`sync`) and reads usage and events over the control protocol (src/cloud/ai/protocol.ts). Nothing here
 * rejects into a status callback: failures become logs, `problem: off` or `service: 'unreachable'`.
 */
export interface AiClient {
  /** Debounced (200 ms); never rejects. Called on every workspace status change, ACL change, and every 30 s. */
  requestSync(): void;
  /** `/me`'s `ai`: undefined without `ai:` or with a budget of 0; `problem: off` when the broker does not answer. */
  infoFor(user: UserProfile, decision: AclDecision): Promise<CloudAiInfo | undefined>;
  adminOverview(): Promise<AdminOverviewResponse['ai']>;
  adminRow(userId: number, decision: AclDecision): Promise<AdminUserRow['ai']>;
  /** The project start options' `ai` whenever cloud.yaml has `ai:` (today's price; none → no `price`). */
  startOptions(): SupervisorStartOptions['ai'];
  /** Stops timers; no I/O. */
  close(): void;
  /**
   * *(halugraph AI)* A client made `paused` (the gateway's own, until its start re-attached every running workspace)
   * only remembers sync requests — a partial state would make the broker cut the requests of the workspaces not yet
   * re-attached; `resume()` starts it and sends one sync.
   */
  resume?(): void;
}

/** A route module: identity (login / callback / logout), services (dashboard API, git, admin). */
export type GatewayModule = (deps: GatewayDeps) => GatewayRoute[];
