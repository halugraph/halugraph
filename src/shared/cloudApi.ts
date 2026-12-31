/**
 * The cloud gateway's own JSON API (M7, spec §13.2, §13.3, §13.8, §13.13, §13.15, *(halugraph AI)* §13.17): used by
 * the dashboard, the admin page and the project UI in hosted mode. Everything lives under `/_/api/`. Identity comes
 * from the session cookie only; mutating requests follow the gateway's request checks (exact Origin, JSON, Fetch
 * Metadata — spec §13.3; the one non-JSON body is a `.zip` upload, `CLOUD_ROUTES.uploadZip`, and the one non-JSON
 * answer a download, `downloadFile`). Pure types and constants, no Node or DOM dependencies.
 */
import type { AiThinking } from './halugraphAi';
import type { CloudUsage } from './types';
import type { AgentFilesInfo, GitOperation } from './api';
import type { ZipHistoryProblem, ZipSkipReason } from './zipRules';

/** Prefix of every gateway-owned path. */
export const CLOUD_PREFIX = '/_';
export const CLOUD_API_PREFIX = '/_/api';

/** Session and login-record cookies: `__Host-` names over https, plain names over http (development only). */
export const SESSION_COOKIE_SECURE = '__Host-halugraph';
export const SESSION_COOKIE_DEV = 'hlg_session';
export const LOGIN_COOKIE_SECURE = '__Host-halugraph-login';
export const LOGIN_COOKIE_DEV = 'hlg_login';

/**
 * Preview access (spec §13.7 Preview access): the cookies of a preview host `<preview-id>.<preview_domain>`, host-only
 * and set only by the gateway — the **access cookie** (bound to one session, one user and one preview id) and the
 * signed **state cookie** of a hand-off (replaced by a done marker after a successful callback). `__Host-` names over
 * https, plain names over http (development only), as for the session cookie.
 */
export const PREVIEW_COOKIE_SECURE = '__Host-halugraph-preview';
export const PREVIEW_COOKIE_DEV = 'hlg_preview';
export const PREVIEW_STATE_COOKIE_SECURE = '__Host-halugraph-preview-state';
export const PREVIEW_STATE_COOKIE_DEV = 'hlg_preview_state';

/** *(assistants, spec §13.19)* Binds an assistant's request to the browser that began it (10 minutes). */
export const ASSISTANT_COOKIE_SECURE = '__Host-halugraph-assistant';
export const ASSISTANT_COOKIE_DEV = 'hlg_assistant';
/** The hand-off's main-site step (public host, GET only): `?id=<preview-id>&h=<state hash>&r=<path>`. */
export const PREVIEW_HANDOFF_PATH = '/_/preview-handoff';
/** The callback on the preview host (GET only): `?t=<token>&r=<path>` → sets the access cookie, 302 to `r`. */
export const PREVIEW_CALLBACK_PATH = '/_/preview-auth';
/** The denied page on the preview host: `?r=<path>` → "This preview could not be opened" (no token in its URL). */
export const PREVIEW_DENIED_PATH = '/_/preview-denied';

/** Header between the gateway and a workspace's supervisor (spec §13.1). */
export const WORKSPACE_KEY_HEADER = 'x-halugraph-workspace-key';
/** Header Apache sets from `CF-Connecting-IP` (spec §13.9); for rate limits and the audit log only. */
export const CLIENT_IP_HEADER = 'x-halugraph-client-ip';

export type CloudRole = 'admin' | 'user';

/** Effective limits of one user (cloud.yaml `limits` with the ACL's overrides, spec §13.4). */
export interface CloudLimits {
  quotaBytes: number;
  cpus: number;
  memoryBytes: number;
  pids: number;
  maxProjects: number;
  maxRunningProjects: number;
  maxAttachmentBytes: number;
  /** Bandwidth caps of the workspace in Mbit/s (spec §13.4 Resources); absent = no cap. */
  netDownMbit?: number;
  netUpMbit?: number;
  /** *(M7, zip; spec §13.9, §13.15)* `limits.max_zip_upload_mb` × 2^20: the largest `.zip` New project accepts (site-wide). */
  maxZipUploadBytes?: number;
  /** *(M7, zip)* `limits.download_gb_per_day` × 10^9: the Download .zip budget per user and day (site-wide). */
  downloadBytesPerDay?: number;
}

export interface CloudUser {
  /** Numeric GitHub id — the identity (spec §13.3). */
  id: number;
  /** Current GitHub login, lower case. */
  login: string;
  name?: string;
  avatarUrl?: string;
  role: CloudRole;
  limits: CloudLimits;
}

export type WorkspaceStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';

export interface CloudWorkspace {
  status: WorkspaceStatus;
  /** ISO time of the last status change. */
  since: string;
  /** halugraph version of the running workspace. */
  version?: string;
  /** true when the workspace runs an older version than the gateway ("Restart workspace"). */
  outdated?: boolean;
  /** Why it stopped or failed (idle, unattended, admin, acl, capacity, volume-check-failed, …). */
  reason?: string;
}

export interface CloudProject {
  /** Stable id (survives renames); part of the storage scope. */
  id: string;
  slug: string;
  name?: string;
  createdAt: string;
  /** The project UI, e.g. "https://halugraph.com/skmp/my-synth/". */
  url: string;
  /** The project's preview origin + "/preview/", e.g. "https://abcd….halugraph-preview.com/preview/". */
  previewBaseUrl: string;
  running: boolean;
  /** Display only (a walk inside the workspace, at most every 10 min). */
  sizeBytes?: number;
  compilesBytes?: number;
  /** The bound GitHub repository (spec §13.8). */
  target?: { owner: string; repo: string; htmlUrl: string };
  /** The project's published site (spec §13.13); absent when it has none or publishing is off. */
  site?: CloudSite;
}

/** One published site (spec §13.13), as its owner sees it. */
export interface CloudSite {
  projectId: string;
  /** The project's current slug = the site's path; for an orphan, its slug at the last publish. */
  slug: string;
  /** e.g. "https://skmp.halugraph.cc/neon-synth/"; absent while the site is not served. */
  url?: string;
  /** The compile id of the published build. */
  compile: string;
  publishedAt: string;
  bytes: number;
  files: number;
  /** Hidden names (a leading ".") left out of the snapshot. */
  skipped?: number;
  /** The user's default site, also served at "https://<login>.<publish_domain>/". */
  isDefault: boolean;
  /** The default site's top-level names hidden at "/" by the user's published slugs (≤ 200). */
  shadowed?: string[];
  /** Why the site is not served: its project is gone (an orphan), the login cannot publish, publishing is not allowed, or a block. */
  notServed?: 'project-gone' | 'login' | 'not-allowed' | 'blocked';
  /**
   * *(featured, spec §13.16)* Set while the work is shown on the publish domain's Featured page, or `waiting` while it
   * is pinned and its live build awaits an administrator's approval (state `changed`).
   */
  featured?: CloudSiteFeatured;
}

/** `CloudSite.featured` (spec §13.16). */
export interface CloudSiteFeatured {
  /** The Featured page, `<A>/` (e.g. "https://halugraph.cc/"). */
  url: string;
  /** Place 1: the hero. */
  hero?: true;
  /** Pinned, but the live build waits for an administrator's approval (not shown). */
  waiting?: true;
  /** Shown without a picture: the build has no usable link-preview picture (the dashboard says why). */
  textCard?: true;
}

/** Why a user cannot publish (spec §13.13 Who may publish). */
export type PublishProblemCode = 'login' | 'not-allowed' | 'blocked';

/** The fixed texts of two problem codes (the `login` text is `publishLoginProblem`'s sentence, cloudNames.ts). */
export const PUBLISH_PROBLEM_TEXT: Readonly<Record<Exclude<PublishProblemCode, 'login'>, string>> = {
  'not-allowed': "Publishing isn't turned on for your account — ask the administrator.",
  blocked: 'The administrator turned publishing off for your account. Your published sites are offline.',
};

/** `CloudMeResponse.publish` (spec §13.13 API); absent when publishing is off. */
export interface CloudPublishInfo {
  /** The publish domain, e.g. "halugraph.cc". */
  domain: string;
  /** The user's host, e.g. "https://skmp.halugraph.cc/"; absent when the login cannot publish. */
  siteUrl?: string;
  problem?: { code: PublishProblemCode; text: string };
  maxSites: number;
  maxSiteBytes: number;
  maxSiteFiles: number;
  /** Bytes of the user's live snapshots. */
  usedBytes: number;
  defaultProjectId?: string;
  /** The default site's top-level names (≤ 200), for the shadowing warning before a publish. */
  defaultTopNames?: string[];
  /** Every site of the user, orphans included. */
  sites: CloudSite[];
  /** *(featured, spec §13.16)* The caller's artist profile (always set by a gateway with Featured works). */
  artist?: CloudArtist;
}

/** `CloudPublishInfo.artist` (spec §13.16 Artist profile). */
export interface CloudArtist {
  /** What the publish domain shows: `artistName`, else the GitHub name when it passes the rule, else the login. */
  shownName: string;
  artistName?: string;
  /** `https:` only, ≤ 200 characters, normalised (`normalizeHomepage`). */
  homepage?: string;
  /** "Don't feature my works". */
  noFeature: boolean;
}

/** `POST /_/api/artist` (spec §13.16): an absent key is unchanged; `null` clears a text. → 200 `CloudSitesResponse`. */
export interface CloudArtistRequest {
  artistName?: string | null;
  homepage?: string | null;
  noFeature?: boolean;
}

/** `POST /_/api/projects/<slug>/publish` → 202 `CloudOperationResponse` (kind `publish`). */
export interface CloudPublishRequest {
  /** A compile id, or "latest" (the dashboard's Republish latest build; the project page always sends an id). */
  compile: string;
  makeDefault?: boolean;
}

/** `POST /_/api/sites/default`: one of the caller's served sites, or null for none. */
export interface CloudDefaultSiteRequest {
  projectId: string | null;
}

/** `POST /_/api/sites/<id>/unpublish`, `POST /_/api/sites/default`. */
export interface CloudSitesResponse {
  publish: CloudPublishInfo;
}

/** One row of the admin page's Published sites card (spec §13.13 Access and takedown). */
export interface AdminSiteRow {
  userId: number;
  login: string;
  projectId: string;
  slug: string;
  url?: string;
  compile: string;
  publishedAt: string;
  bytes: number;
  files: number;
  isDefault: boolean;
  state: 'served' | 'access' | 'login' | 'not-allowed' | 'blocked' | 'project-gone' | 'quarantined';
  /** For a quarantined snapshot: when it is deleted. */
  quarantinedUntil?: string;
  /** The login's previous host, when it changed in the last 30 days. */
  previousLogin?: string;
  /** *(featured, spec §13.16)* The 1-based position in `featured.json` while pinned. */
  featured?: number;
  /** The owner turned on "Don't feature my works". */
  noFeature?: true;
  /** The owner's shown name (`artistOf`). */
  artist?: string;
  /** The live build's cleaned card title (absent: none; the slug is shown). */
  title?: string;
  /** The live build's card has a picture (the admin page shows `adminSiteCardPicture`). */
  hasPicture?: true;
}

export interface AdminSiteBlock {
  userId: number;
  login: string;
  by: string;
  at: string;
  reason: string;
}

/** `GET /_/api/admin/sites` and the answer of the admin site actions. */
export interface AdminSitesResponse {
  sites: AdminSiteRow[];
  blocks: AdminSiteBlock[];
  totalBytes: number;
  quarantinedBytes: number;
  /** Of `data_dir`; null when unknown. */
  diskFreeBytes: number | null;
  diskFreeInodes: number | null;
  storage: 'ok' | 'damaged';
  /** *(featured, spec §13.16)* The Featured works card; absent from a gateway without it. */
  featured?: AdminFeatured;
}

/** Why a pin is not shown (spec §13.16 Which pins are shown): the sites' vocabulary plus the featured states. */
export type FeaturedState =
  | 'project-gone' | 'access' | 'login' | 'blocked' | 'not-allowed'
  | 'not-published' | 'opted-out' | 'changed' | 'over-limit' | 'unknown';

/** The reason of a `featured-unpin` line (spec §13.16 What unpins a work). */
export type FeaturedUnpinReason =
  | 'admin' | 'cli' | 'unpublished' | 'trashed' | 'quarantined' | 'blocked' | 'retired' | 'opted-out'
  | 'not-published' | 'project-gone' | 'access' | 'not-allowed' | 'login';

/** One pin of the admin page's Featured works card. */
export interface AdminFeaturedPin {
  /** 1-based position in `featured.json`. */
  position: number;
  /** Place on the page while shown; 1 = the hero. */
  place?: number;
  userId: number;
  login: string;
  projectId: string;
  /** The project's current slug (an orphan: its slug at the last publish). */
  slug: string;
  /** The work's address while it is servable. */
  url?: string;
  /** The shown name (`artistOf`). */
  artist: string;
  homepage?: string;
  /** The live build's card: its title (else the slug), description, whether it has a picture. */
  title: string;
  description?: string;
  hasPicture: boolean;
  /** Hosts the live build's `<head>` loads scripts from (≤ 3). */
  scriptHosts?: string[];
  /** The live site's size (`SiteRecord.bytes`), build and publish time; absent while not published. */
  bytes?: number;
  compile?: string;
  publishedAt?: string;
  /** The approved build's compile id. */
  approvedCompile: string;
  pinnedAt: string;
  pinnedBy: string;
  approvedAt?: string;
  approvedBy?: string;
  /** The artist name or homepage changed after the last approval. */
  profileChanged?: true;
  state: 'shown' | FeaturedState;
  /** For a graced state: when the sweep unpins it unless that changes. */
  unpinAt?: string;
}

/** `AdminSitesResponse.featured` (spec §13.16 Admin: the Featured works card). */
export interface AdminFeatured {
  /** The Featured page, `<A>/`. */
  url: string;
  /** `featuredMax(publish)`. */
  max: number;
  /** Whether the apex shows the page now (else it redirects, or answers 503 while it can't tell). */
  live: boolean;
  /** `unknown`: the apex answers 503 (the site storage or the ACL); `damaged`: `featured.json` is damaged. */
  storage: 'ok' | 'unknown' | 'damaged';
  /** Pins in state `changed`. */
  waiting: number;
  pins: AdminFeaturedPin[];
}

/**
 * `POST /_/api/admin/users/<id>/sites/<project>/pin`: pin (at `at`, default last), approve the live build (`approve`;
 * `at` moves it too; also the build already approved: the approval is renewed) or move (`at`). `build`: the compile id
 * the admin saw, refused with `build-changed` when the live build differs. On a work that is not pinned, `approve`, or
 * `at` without `build`, is refused with `pins-changed` (the page thought it pinned): Pin and Undo send `build`.
 */
export interface AdminPinRequest {
  /** New pin: 1…n+1 (default n+1). Pinned: 1…n (absent: stays). */
  at?: number;
  /** On a pinned work: approve its live build (the admin page's Approve). A new pin always takes the live build. */
  approve?: true;
  build?: string;
}

/** `POST /_/api/admin/users/<id>/sites/<project>/unpublish`; `reason` ≤ 200 characters. */
export interface AdminUnpublishSiteRequest {
  reason?: string;
}

/** `POST /_/api/admin/users/<id>/publishing`: block (`true`) or unblock a user's publishing. */
export interface AdminPublishingRequest {
  blocked: boolean;
  reason?: string;
}

/**
 * The `error.code`s of publishing (spec §13.13 API): the synchronous refusals (`not-published`,
 * `login-not-publishable`, `publish-not-allowed`, `publish-blocked`, `too-many-sites`, `busy`, `sites-full`,
 * `sites-unavailable`, `audit-failed`) and the publish operation's failures (`nothing-built`, `no-such-build`,
 * `too-large`, `refused-content`, `preview-link`, `changed`, `interrupted`, `outdated`, `cancelled`, `timeout`,
 * `failed`; a workspace start refusal ends it with its own code).
 */
export const PUBLISH_ERROR_CODES = [
  'not-published', 'login-not-publishable', 'publish-not-allowed', 'publish-blocked', 'too-many-sites', 'busy',
  'sites-full', 'sites-unavailable', 'audit-failed', 'nothing-built', 'no-such-build', 'too-large',
  'refused-content', 'preview-link', 'changed', 'interrupted', 'outdated', 'cancelled', 'timeout', 'failed',
] as const;
export type CloudPublishErrorCode = (typeof PUBLISH_ERROR_CODES)[number];

/**
 * *(featured, spec §13.16 API)* The `error.code`s Featured works add: `not-served` (a pin or an approval would not be
 * shown), `build-changed` (the live build is not the one the admin saw), `feature-opt-out`, `too-many-pins`,
 * `pins-changed` (the request was made for a pin that is gone — a Move or an Approve — or one that is there now — a
 * Pin), `featured-unavailable` (`featured.json` is damaged). `not-published`, `bad-request`, `sites-unavailable` and
 * `audit-failed` are shared.
 */
export const FEATURED_ERROR_CODES = ['not-served', 'build-changed', 'feature-opt-out', 'too-many-pins', 'pins-changed', 'featured-unavailable'] as const;
export type CloudFeaturedErrorCode = (typeof FEATURED_ERROR_CODES)[number];

/** `GET /_/api/me`. */
export interface CloudMeResponse {
  user: CloudUser;
  workspace: CloudWorkspace;
  /** null while it was never measured (no volume yet). */
  usage: CloudUsage | null;
  projects: CloudProject[];
  trashBytes?: number;
  /** Whether the session holds a usable GitHub user token (else push targets need a re-authorization). */
  githubAuthorized: boolean;
  /** How this deployment signs in (spec §13.3); absent = `github`. With `password` the GitHub features are hidden. */
  auth?: 'github' | 'password';
  /** The App's install page, e.g. "https://github.com/apps/halugraph/installations/new". */
  githubInstallUrl: string;
  /** Host-wide notices for this user ("halugraph.com is full", "no backups — Push or Download .zip is your backup"). */
  notices: string[];
  /**
   * The templates "New project" offers (cloud.yaml `project_templates`, spec §13.8 New project from a template), in
   * the configuration's order; never their repository URLs. The built-in "Empty project" is not listed: it is the
   * default, chosen by sending no `template`. Present (possibly empty) from the gateway that has templates on.
   */
  projectTemplates?: CloudProjectTemplate[];
  /** Publishing (spec §13.13); absent when the site has no publish domain. */
  publish?: CloudPublishInfo;
  /**
   * *(halugraph AI, spec §13.17)* Present when cloud.yaml has `ai:` and this user's budget is above 0 (also while the
   * broker is off or does not answer: then with `problem`). A page drops a malformed one (`isCloudAiInfo`,
   * `src/shared/halugraphAi.ts`) and keeps the rest.
   */
  ai?: CloudAiInfo;
  /** *(spec §13.3 Sign-up with a CD-Key)* This user can change their password here (its hash is the account's, not acl.yaml's). */
  passwordChange?: true;
  /** *(assistants, spec §13.19)* cloud.yaml has `assistants:`: the dashboard shows **Connected assistants** and asks for the list. */
  assistants?: true;
}

/** *(halugraph AI, spec §13.17)* `GET /_/api/me` `ai`: this user's halugraph AI today (UTC). Money in micro-USD. */
export interface CloudAiInfo {
  /** e.g. "gemini-3.8-flash" (`AI_MODEL_RE`): the default, the first model offered today. */
  model: string;
  /**
   * The models offered today, `model` first; 1 to 4. Absent from a gateway that offers a single one by `model` alone. A page
   * drops a malformed list and keeps the rest (`cloudAiInfoOf`).
   */
  models?: CloudAiModel[];
  /** Today's (UTC) settled use. */
  usedMicroUsd: number;
  /** This user's budget today. */
  budgetMicroUsd: number;
  /** The next 00:00 UTC, ISO. */
  resetsAt: string;
  /**
   * Why halugraph AI refuses this user now: the broker's rule (`settled + minReserve > budget`), so "used up" shows
   * exactly when `budget-user` would be answered; `off` also when the broker does not answer (`AI_OFF_TEXT`).
   */
  problem?: { code: 'budget-user' | 'budget-total' | 'off'; text: string };
  /**
   * The latest refusal that stopped OpenCode (one it does not retry, or six retried ones in a row within 3 minutes;
   * kept 24 h): the editor's "Agent stopped" notice (spec §13.17). `code` is an `AiRefusalCode`.
   */
  lastError?: { code: string; text: string; at: string };
  /**
   * *(the local model, spec §13.17)* Only where cloud.yaml has `ai.local`. Never the default, never in `models`, and nothing above is about
   * it: a used-up budget or another `problem` leaves it as it is. A page drops a malformed one alone (`cloudAiInfoOf`).
   */
  local?: CloudAiLocal;
}

/** *(the local model, spec §13.17)* `/me` `ai.local`: a model on a computer of the operator's, not at Google; it costs nothing. */
export interface CloudAiLocal {
  /** Its id, `local-…` (`AI_LOCAL_MODEL_RE`): what a launch names (`AgentLaunchRequest.aiModel`). */
  model: string;
  /** What people see, 1 to 40 characters, e.g. "Qwen4 35B". */
  name: string;
  /** The broker's last known state, at most about 30 s old; `off` also when the broker does not answer or knows nothing of it. */
  state: 'ready' | 'starting' | 'off';
  /** As `lastError` above, for its own refusals: those are never in the one above, and Gemini's never here. */
  lastError?: { code: string; text: string; at: string };
}

/** *(halugraph AI, spec §13.17)* A model a user may choose. */
export interface CloudAiModel {
  model: string;
  thinking: AiThinking;
  /** The operator's few words about it, 1 to 80 characters. */
  note?: string;
  /** How much faster it uses the budget than the cheapest offered model (one decimal, at least 1). */
  costFactor?: number;
  /** Not even its smallest request fits what is left today of this user's budget, or of everyone's. */
  blocked?: 'user' | 'total';
}

/** One configured project template as the dashboard shows it (spec §13.8 New project from a template). */
export interface CloudProjectTemplate {
  /** What `CloudProjectCreateRequest.template` names: a slug (§13.2), never `empty`. */
  id: string;
  /** ≤ 80 characters. */
  title: string;
  /** ≤ 500 characters. */
  description: string;
}

/** The id cloud.yaml may not give a template: it would read as the built-in "Empty project". */
export const RESERVED_TEMPLATE_ID = 'empty';

/**
 * The `error.code`s a create from a template adds to those of a new project (`exists`, `full`, `max-projects`,
 * `busy`, `cancelled`, `failed`; spec §13.8): `unknown-template` (400, synchronous: not a configured id),
 * `template-unavailable` (the repository could not be fetched), `template-too-large`, `template-invalid` (it failed
 * the checks: fsck, symbolic links, no commit, an unusable branch name), `not-a-project` (no usable `.hlg` at its
 * root), `timeout`, `outdated` (the workspace runs a halugraph without templates: restart it).
 */
export const TEMPLATE_ERROR_CODES = ['unknown-template', 'template-unavailable', 'template-too-large', 'template-invalid', 'not-a-project', 'timeout', 'outdated'] as const;
export type CloudTemplateErrorCode = (typeof TEMPLATE_ERROR_CODES)[number];

/** `POST /_/auth/password` (auth: password; JSON only, spec §13.3 Password sign-in). */
export interface PasswordSignInRequest {
  login: string;
  password: string;
  /** A path on this site to return to (validated like the GitHub login's `return`). */
  return?: string;
}

/** 200: the session cookie is set; go to `redirect`. Failures: 401 "Wrong login or password", 429, 503. */
export interface PasswordSignInResponse {
  redirect: string;
}

/**
 * *(spec §13.3 Sign-up with a CD-Key)* `POST /_/auth/signup` (`auth: password` with `signup:` in cloud.yaml; JSON only) → 200
 * `SignUpResponse` and the session cookie. A refusal is an `ApiError` with one of `SIGNUP_ERROR_CODES` (or `busy`) and, when
 * it is about one input, its `field`.
 */
export interface SignUpRequest {
  key: string;
  login: string;
  password: string;
  /** A path on this site to return to (validated like the sign-in's `return`). */
  return?: string;
}

export interface SignUpResponse {
  redirect: string;
}

export type SignUpField = 'key' | 'login' | 'password';

/**
 * The `<meta>` that tells the signed-out pages about the sign-up (only with `signup:` in cloud.yaml): `content` is `open` or
 * `closed`, `data-storage-gb` is `signup.quota_gb`. Written by `src/cloud/gateway/site.ts`, read by `src/dashboard/signupMeta.ts`.
 */
export const SIGNUP_META_NAME = 'halugraph-signup';
/** The way to the sign-up page on the landing page and the sign-in page, while it is open: a question and its link. */
export const SIGNUP_LINK = { question: 'Have a CD-Key?', link: 'Sign up', path: '/_/signup' } as const;

/** The codes of a refused sign-up and password change (spec Appendix A.5). */
export const SIGNUP_ERROR_CODES = [
  'cloud-cdkey-format',
  'cloud-cdkey-unknown',
  'cloud-cdkey-used',
  'cloud-cdkey-ended',
  'cloud-login-form',
  'cloud-login-taken',
  'cloud-password-weak',
  'cloud-password-wrong',
  'cloud-signup-closed',
  'cloud-signup-signin',
  'cloud-accounts-unavailable',
  'cloud-rate-limited',
  'cloud-store-full',
  'cloud-acl-invalid',
  'cloud-profile-damaged',
] as const;
export type SignUpErrorCode = (typeof SIGNUP_ERROR_CODES)[number];

/** The fewest characters of a password chosen by a person (sign-up, password change); `acl passwd` keeps its 8. */
export const SIGNUP_PASSWORD_MIN = 10;

/**
 * `POST /_/api/account/password` (signed in; only for an account made with a CD-Key, `CloudMeResponse.passwordChange`) → 200
 * `{ok: true}` and a new session cookie; every other session of the user ends.
 */
export interface PasswordChangeRequest {
  current: string;
  next: string;
}

/** The states of a CD-Key: used wins over revoked, revoked over expired. */
export type CdKeyState = 'unused' | 'used' | 'revoked' | 'expired';

/** *(spec §13.3)* One key, named by its number in the batch. */
export interface AdminCdKeyRow {
  n: number;
  state: CdKeyState;
  /** Who used it, and when; `userId` once they have signed in. */
  login?: string;
  userId?: number;
  usedAt?: string;
}

export interface AdminCdKeyBatch {
  id: string;
  note: string;
  createdAt: string;
  expiresAt?: string;
  keys: AdminCdKeyRow[];
}

/** *(spec §13.3)* `GET /_/api/admin/cdkeys`: the CD-Keys of a site, for its admins: never a key or a hash of one. */
export interface AdminCdKeysResponse {
  /** `signup.open`. */
  open: boolean;
  /** Why the accounts file cannot be used; `batches` is then empty. */
  problem?: string;
  batches: AdminCdKeyBatch[];
}

/** `POST /_/api/projects` → 202 `CloudOperationResponse` (kind `create`, or `import` with `fromRepoId`). */
export interface CloudProjectCreateRequest {
  slug: string;
  name?: string;
  description?: string;
  /** Import from this GitHub repository (one the user can push to; spec §13.8 Import). */
  fromRepoId?: number;
  /**
   * Start from this template (an id of `CloudMeResponse.projectTemplates`; spec §13.8 New project from a template):
   * a clone of its repository with its history and no remote. Absent or null: the Empty project. Not together with
   * `fromRepoId` (400); an id that is not configured → 400 `unknown-template`.
   */
  template?: string | null;
  /**
   * *(M7, zip; spec §13.15 New project from a .zip)* Make the project from a `.zip` the browser sends afterwards
   * (`CloudOperation.uploadUrl`). Not together with `template` or `fromRepoId` (400); `bytes` over
   * `CloudLimits.maxZipUploadBytes` → 413 `zip-too-large` before a byte is sent.
   */
  upload?: CloudZipUpload | null;
}

/** *(M7, zip)* The `.zip` an upload announces: the browser's file name (1–255 characters ending in `.zip`, no control characters, `/` or `\`) and its size, 1 … `maxZipUploadBytes`. */
export interface CloudZipUpload {
  file: string;
  bytes: number;
}

/** `POST /_/api/projects/<slug>/rename`. */
export interface CloudProjectRenameRequest {
  to: string;
}

/** `POST /_/api/projects/<slug>/trash`; `confirm` must equal the slug. */
export interface CloudProjectTrashRequest {
  confirm: string;
}

/** `PUT /_/api/projects/<slug>/target`: bind a repository from `GET /_/api/github/repos`; `null` unbinds. */
export interface CloudTargetRequest {
  repoId: number | null;
}

export interface CloudProjectResponse {
  project: CloudProject;
}

/** `GET /_/api/github/repos` — repositories where the app is installed and the user can push. */
export interface GithubReposResponse {
  repos: { id: number; installationId: number; owner: string; repo: string; private: boolean; htmlUrl: string; defaultBranch?: string }[];
}

/**
 * A long gateway operation (workspace start, project creation, import, publish; push and pull use `GitOperation`
 * under the project's `api/git/operations/<id>`). Polled at `GET /_/api/operations/<id>`; kept 1 h after it ends.
 */
export interface CloudOperation {
  id: string;
  kind: 'start' | 'create' | 'import' | 'restart' | 'publish';
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  progress?: string;
  /** For create / import: the new project. */
  project?: CloudProject;
  /** For a create from a template: the template's id (spec §13.8 New project from a template). */
  template?: string;
  /** For a publish, once done: the site, naming the build it published (spec §13.13). */
  site?: CloudSite;
  error?: { code: string; message: string; hint?: string };
  /** *(M7, zip; spec §13.15)* A create from an uploaded `.zip`. */
  source?: 'upload';
  /** *(M7, zip)* Set once the workspace is ready for the bytes: `PUT` the `.zip` here (`/_/api/operations/<id>/upload`) within 20 minutes. */
  uploadUrl?: string;
  /** *(M7, zip)* Once done: at most 20 of the gateway's sentences for the upload's warnings (`agent-files` first). */
  warnings?: string[];
}

export interface CloudOperationResponse {
  operation: CloudOperation | GitOperation;
}

export interface CloudSessionInfo {
  /** Opaque public id (never the cookie value). */
  id: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  ip?: string;
  country?: string;
  userAgent?: string;
  current: boolean;
}

/** `GET /_/api/sessions`; `DELETE /_/api/sessions/<id>`; `POST /_/api/sessions/end-all`. */
export interface CloudSessionsResponse {
  sessions: CloudSessionInfo[];
}

export interface AdminUserRow {
  id: number;
  login: string;
  role: CloudRole;
  inAcl: boolean;
  workspace: CloudWorkspace;
  usage: CloudUsage | null;
  projects: number;
  lastLoginAt?: string;
  /** *(halugraph AI, spec §13.17)* Today's use; present when cloud.yaml has `ai:` and the user has a budget (or used some). */
  ai?: AdminAiRow;
  /** *(spec §13.3 Sign-up with a CD-Key)* The key this user's account was made with, by batch and number. */
  cdKey?: { batch: string; n: number };
  /** *(assistants, spec §13.19)* How many assistants the user has connected; present when cloud.yaml has `assistants:`. */
  assistants?: number;
}

/** *(halugraph AI)* One user's halugraph AI today (UTC), micro-USD. */
export interface AdminAiRow {
  usedMicroUsd: number;
  budgetMicroUsd: number;
  requests: number;
  /** Whether the broker listens on the socket of this user's running workspace; absent when it is not running. */
  listening?: boolean;
}

/** *(halugraph AI, spec §13.17)* The admin page's halugraph AI card: the broker's state and today's (UTC) totals. */
export interface AdminAiOverview {
  /** `unreachable`: the broker does not answer (`systemctl status halugraph-ai`); the numbers are then 0. */
  service: 'running' | 'unreachable';
  on: boolean;
  /** Why it is off (spec §13.17 Who may use it: the broker's reasons; "the halugraph AI service does not answer"). */
  reason?: string;
  /** The default: the first model offered today. */
  model: string;
  /** The models offered today, then those only used today; at most 16. The amounts are today's. */
  models?: { model: string; thinking: AiThinking; usedMicroUsd: number; requests: number }[];
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  usedMicroUsd: number;
  /** cloud.yaml `ai.daily_usd_total`, micro-USD. */
  budgetMicroUsd: number;
  requests: number;
  users: number;
  /** Requests that ended before Google's finish and were charged their reservation's output (spec §13.17). */
  chargedAsReserved: { requests: number; microUsd: number };
  /** Requests Google billed more input than halugraph AI's bound for ("input above the bound"; should stay 0). */
  estimateBelowActual: number;
  /** The last time Google refused the site's key or billing, or redirected (no message text). */
  upstreamProblem?: { at: string; text: string };
}

/** `GET /_/api/admin/overview` (admins only; never project contents). */
export interface AdminOverviewResponse {
  users: AdminUserRow[];
  acl: {
    ok: boolean;
    error?: string;
    path: string;
    loadedAt: string;
    sha256?: string;
    users: number;
    /** *(spec §13.3 Sign-up with a CD-Key)* Why the file with the signed-up accounts cannot be used; absent when it can. */
    accountsProblem?: string;
  };
  host: {
    /** null when unknown (statfs failed, no /proc/meminfo). */
    diskFreeBytes: number | null;
    memAvailableBytes: number | null;
    loadAvg: number[];
    runningWorkspaces: number;
    allocatedBytes: number;
    budgetBytes: number;
  };
  /** *(halugraph AI, spec §13.17)* Present when cloud.yaml has `ai:`. */
  ai?: AdminAiOverview;
}

/** One audit log line (spec §13.10). */
export interface AuditEntry {
  ts: string;
  event: string;
  actor: { id: number; login: string } | null;
  ip?: string;
  requestId?: string;
  target?: string;
  result: 'ok' | 'refused' | 'failed';
  reason?: string;
  /** HMAC-SHA-256 of the previous line (hex). */
  prev: string;
}

/** `GET /_/api/admin/audit?before=<cursor>`. */
export interface AdminAuditResponse {
  entries: AuditEntry[];
  next?: string;
}

/**
 * `POST /_/api/preview-handoff` (spec §13.7 Preview access, the **completion**): the UI page finishes a hand-off its
 * Preview frame could not, with the three parameters it read from the frame's `/_/preview-handoff` URL. JSON with the
 * request checks of §13.3. 400 bad parameters (a bad `r` included), 401 signed out, 403 access removed, 404
 * `not-found` (not the owner, admins included), 429 `cloud-rate-limited` (the `preview-handoff` bucket, shared with
 * the hand-off).
 */
export interface CloudPreviewHandoffRequest {
  /** The preview id (`PREVIEW_ID_RE`). */
  id: string;
  /** The state hash: base64url(SHA-256(the frame's state cookie)), 43 characters. */
  h: string;
  /** The path to land on, on the preview host (`safePreviewPath`, ≤ 600 characters). */
  r: string;
}

/**
 * 200 (`Cache-Control: no-store`): `url` is the callback (`<preview origin>/_/preview-auth?t=…&r=…`) on the gateway
 * record's preview origin, with a single-use token bound to `h` — useless anywhere but the frame that holds the state
 * cookie. The UI sets the frame's `src` to it only when it is on the frame's own preview origin with that path.
 */
export interface CloudPreviewHandoffResponse {
  url: string;
}

/**
 * Routes of the gateway API (spec §13.2). Mutating routes need the request checks of §13.3; long ones answer 202
 * with an operation.
 */
export const CLOUD_ROUTES = {
  me: 'GET /_/api/me',
  passwordSignIn: 'POST /_/auth/password',
  /** *(spec §13.3 Sign-up with a CD-Key)* Only with `signup:` in cloud.yaml (`auth/signupRoutes.ts`, `auth/accountRoutes.ts`). */
  signUp: 'POST /_/auth/signup',
  changePassword: 'POST /_/api/account/password',
  logout: 'POST /_/api/logout',
  sessions: 'GET /_/api/sessions',
  endSession: 'DELETE /_/api/sessions/<id>',
  endAllSessions: 'POST /_/api/sessions/end-all',
  createProject: 'POST /_/api/projects',
  renameProject: 'POST /_/api/projects/<slug>/rename',
  trashProject: 'POST /_/api/projects/<slug>/trash',
  stopProject: 'POST /_/api/projects/<slug>/stop',
  rotatePreview: 'POST /_/api/projects/<slug>/preview/rotate',
  setTarget: 'PUT /_/api/projects/<slug>/target',
  emptyTrash: 'POST /_/api/trash/empty',
  stopWorkspace: 'POST /_/api/workspace/stop',
  restartWorkspace: 'POST /_/api/workspace/restart',
  operation: 'GET /_/api/operations/<id>',
  githubRepos: 'GET /_/api/github/repos',
  /** The Preview panel's completion of a hand-off (spec §13.7 Preview access); the project UI calls it, never the dashboard. */
  previewHandoff: 'POST /_/api/preview-handoff',
  adminOverview: 'GET /_/api/admin/overview',
  adminAudit: 'GET /_/api/admin/audit',
  /** *(spec §13.3 Sign-up with a CD-Key)* Only with `signup:` in cloud.yaml, else 404. */
  adminCdKeys: 'GET /_/api/admin/cdkeys',
  adminStopWorkspace: 'POST /_/api/admin/users/<id>/stop',
  adminEndSessions: 'POST /_/api/admin/users/<id>/end-sessions',
  /** Publishing (spec §13.13): only while the site has a publish domain (else a plain 404). */
  publishSite: 'POST /_/api/projects/<slug>/publish',
  unpublishSite: 'POST /_/api/sites/<id>/unpublish',
  setDefaultSite: 'POST /_/api/sites/default',
  adminSites: 'GET /_/api/admin/sites',
  adminUnpublishSite: 'POST /_/api/admin/users/<id>/sites/<project>/unpublish',
  adminPublishing: 'POST /_/api/admin/users/<id>/publishing',
  /** *(featured, spec §13.16)* The artist profile (a user route) and the admin's pins; only while publishing is on. */
  setArtist: 'POST /_/api/artist',
  adminPinSite: 'POST /_/api/admin/users/<id>/sites/<project>/pin',
  adminUnpinSite: 'POST /_/api/admin/users/<id>/sites/<project>/unpin',
  adminSiteCardPicture: 'GET /_/api/admin/users/<id>/sites/<project>/card-picture',
  /**
   * *(M7, zip; spec §13.15)* Download .zip: the check, the mint (→ `CloudDownloadResponse`), the download itself (a
   * same-origin navigation answering `application/zip`, never fetched), and the upload of a New project's `.zip` (the
   * raw body, `Content-Type: application/zip`).
   */
  downloadCheck: 'POST /_/api/projects/<slug>/download/check',
  download: 'POST /_/api/projects/<slug>/download',
  downloadFile: 'GET /_/api/downloads/<token>',
  uploadZip: 'PUT /_/api/operations/<id>/upload',
} as const;

/** The user routes of publishing (`publishRoutes.ts`: `auth: 'user'`, scope `gateway`); the admin ones are `admin*`. */
export const PUBLISH_ROUTE_KEYS = ['publishSite', 'unpublishSite', 'setDefaultSite'] as const satisfies readonly (keyof typeof CLOUD_ROUTES)[];

/** *(featured, spec §13.16)* The user route of Featured works (`featuredRoutes.ts`); the admin ones are `admin*`. */
export const FEATURED_ROUTE_KEYS = ['setArtist'] as const satisfies readonly (keyof typeof CLOUD_ROUTES)[];

// ---------------------------------------------------------------------------
// *(assistants, spec §13.19)* The user's own assistants — `src/cloud/assistants/routes.ts`; only with `assistants:` in cloud.yaml
// ---------------------------------------------------------------------------

/** Apart from `CLOUD_ROUTES`: without `assistants:` none of them exists. The dashboard's client covers both tables. */
export const ASSISTANT_ROUTES = {
  assistants: 'GET /_/api/assistants',
  assistantRequest: 'GET /_/api/assistants/requests/<id>',
  approveAssistant: 'POST /_/api/assistants/requests/<id>/approve',
  refuseAssistant: 'POST /_/api/assistants/requests/<id>/refuse',
  disconnectAssistant: 'DELETE /_/api/assistants/<id>',
} as const;

/** What an assistant may do: see projects; also pass work to the agent (which includes seeing them). */
export type AssistantScope = 'projects:read' | 'projects:work';

/** One connected assistant of the user. */
export interface CloudAssistant {
  id: string;
  /** The row of our table: `claude`, `chatgpt`, …, `extra-<name>`. */
  client: string;
  /** Its name, from our table or cloud.yaml, never from the assistant. */
  name: string;
  scopes: AssistantScope[];
  connectedAt: string;
  lastUsedAt: string | null;
  /** The user agent of the browser it was approved in. */
  browser?: string;
  /** When it ends if it is not used again. */
  expiresAt: string;
  /** `CloudSessionInfo.id` of the session that approved it: ending that session ends the connection. */
  approvedBy: string;
}

/** `GET /_/api/assistants`, and the answer of `DELETE /_/api/assistants/<id>`. */
export interface CloudAssistantsResponse {
  /** What the user gives their assistant. */
  address: string;
  assistants: CloudAssistant[];
  max: number;
  /** The rows of our table that may connect here (`claude`, `chatgpt`, …): which steps the card shows. */
  clients?: string[];
}

/** `GET /_/api/assistants/requests/<id>`: what the consent page shows. */
export interface CloudAssistantRequest {
  id: string;
  client: string;
  name: string;
  /** Where the browser goes afterwards, e.g. "claude.ai". */
  returnHost: string;
  /** The account the assistant would act for. */
  login: string;
  /** What was asked for; only `projects:work` may be left out of the approval. */
  scopes: AssistantScope[];
  expiresAt: string;
  /** false: the sign-in is older than 10 minutes, so approving needs `freshBy`. */
  fresh: boolean;
  /** `password`: send `current`; `github`: sign in once more (`/_/auth/login?return=…`). */
  freshBy: 'password' | 'github';
  /** A program on the user's own computer: the page warns. */
  local?: true;
  /** The user has `max` connections: one must go first. */
  full?: true;
}

/** `POST /_/api/assistants/requests/<id>/approve`. */
export interface ApproveAssistantRequest {
  scopes: AssistantScope[];
  /** The current password, when the request says it is needed. */
  current?: string;
}

/** The answer of approve and refuse: where the browser goes now. */
export interface AssistantRedirectResponse {
  redirect: string;
}

/** The API codes of the assistants' routes (spec Appendix A.5). */
export const ASSISTANT_ERROR_CODES = ['assistant-request-gone', 'assistant-sign-in-again', 'assistant-limit', 'assistant-file-left'] as const;
export type AssistantErrorCode = (typeof ASSISTANT_ERROR_CODES)[number];

// ---------------------------------------------------------------------------
// *(M7, zip)* Project archives (spec §13.15) — `src/cloud/gateway/zipRoutes.ts`; the rules in zipRules.ts
// ---------------------------------------------------------------------------

/** The routes of Project archives (`zipRoutes.ts`: `auth: 'user'`, scope `gateway`). */
export const ZIP_ROUTE_KEYS = ['downloadCheck', 'download', 'downloadFile', 'uploadZip'] as const satisfies readonly (keyof typeof CLOUD_ROUTES)[];

/** The one content type of a download's answer and of an upload's body. */
export const ZIP_CONTENT_TYPE = 'application/zip';
/** Every download URL the mint answers starts with this; the page takes no other. */
export const DOWNLOAD_URL_PREFIX = '/_/api/downloads/';

/** Entries and bytes (before compression) of the working tree or of the history. */
export interface CloudZipPartSize {
  entries: number;
  bytes: number;
}

/** `POST /_/api/projects/<slug>/download/check {}` → what the dialog shows (spec §13.15 Download .zip). */
export interface CloudZipCheckResponse {
  /** The file name the download would get now, `<stem>.zip`. */
  file: string;
  tree: CloudZipPartSize;
  /** null when the history cannot go in (`historyProblem`). */
  history: CloudZipPartSize | null;
  historyProblem?: ZipHistoryProblem;
  /** The reflogs would pass the snapshot's 64 MiB: left out. */
  reflogsOmitted?: boolean;
  /** At most 20, in path order; `skippedCount` all of them. */
  skipped?: { path: string; why: ZipSkipReason }[];
  skippedCount?: number;
  /** Files whose names Windows cannot store (written all the same). */
  windowsNames?: number;
  /** Agent files among the `.zip`'s files that differ from halugraph's own (count > 0 only). */
  agentFiles?: AgentFilesInfo;
  /** `ZIP_DOWNLOAD_LIMITS`. */
  limits: CloudZipPartSize;
}

/** `POST /_/api/projects/<slug>/download`. */
export interface CloudDownloadRequest {
  history: boolean;
}

/** 200: navigate to `url` (it starts with `DOWNLOAD_URL_PREFIX`; single use, 60 s, this session only). */
export interface CloudDownloadResponse {
  url: string;
  file: string;
}

/**
 * The `error.code`s Project archives add (Appendix A.5): `zip-too-large` (with a `rule`), `history-unavailable`,
 * `zip-invalid` and `not-a-project` (with a `rule` of `ZIP_RULES`), `upload-missing`, `upload-failed`, `not-waiting`
 * (a `PUT` for an operation that waits for none), `timeout`, `outdated` (the workspace runs a halugraph without
 * them: restart it). `busy`, `exists`, `full`, `max-projects`, `audit-failed`, `cancelled` and `failed` are shared.
 */
export const ZIP_ERROR_CODES = ['zip-too-large', 'history-unavailable', 'zip-invalid', 'not-a-project', 'upload-missing', 'upload-failed', 'not-waiting', 'timeout', 'outdated'] as const;
export type CloudZipErrorCode = (typeof ZIP_ERROR_CODES)[number];
