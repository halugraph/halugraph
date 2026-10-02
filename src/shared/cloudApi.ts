/**
 * The cloud gateway's own JSON API (M7, spec §13.2, §13.3, §13.8): used by the dashboard, the admin page and the
 * project UI in hosted mode. Everything lives under `/_/api/`. Identity comes from the session cookie only;
 * mutating requests follow the gateway's request checks (exact Origin, JSON, Fetch Metadata — spec §13.3).
 * Pure types and constants, no Node or DOM dependencies.
 */
import type { CloudUsage } from './types';
import type { GitOperation } from './api';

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
}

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
  /** Host-wide notices for this user ("halugraph.com is full", "no backups — Push is your backup"). */
  notices: string[];
  /**
   * The templates "New project" offers (cloud.yaml `project_templates`, spec §13.8 New project from a template), in
   * the configuration's order; never their repository URLs. The built-in "Empty project" is not listed: it is the
   * default, chosen by sending no `template`. Present (possibly empty) from the gateway that has templates on.
   */
  projectTemplates?: CloudProjectTemplate[];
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
 * A long gateway operation (workspace start, project creation, import; push and pull use `GitOperation` under
 * the project's `api/git/operations/<id>`). Polled at `GET /_/api/operations/<id>`; kept 1 h after it ends.
 */
export interface CloudOperation {
  id: string;
  kind: 'start' | 'create' | 'import' | 'restart';
  state: 'running' | 'done' | 'failed';
  startedAt: string;
  endedAt?: string;
  progress?: string;
  /** For create / import: the new project. */
  project?: CloudProject;
  /** For a create from a template: the template's id (spec §13.8 New project from a template). */
  template?: string;
  error?: { code: string; message: string; hint?: string };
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
}

/** `GET /_/api/admin/overview` (admins only; never project contents). */
export interface AdminOverviewResponse {
  users: AdminUserRow[];
  acl: { ok: boolean; error?: string; path: string; loadedAt: string; sha256?: string; users: number };
  host: {
    /** null when unknown (statfs failed, no /proc/meminfo). */
    diskFreeBytes: number | null;
    memAvailableBytes: number | null;
    loadAvg: number[];
    runningWorkspaces: number;
    allocatedBytes: number;
    budgetBytes: number;
  };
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
  adminStopWorkspace: 'POST /_/api/admin/users/<id>/stop',
  adminEndSessions: 'POST /_/api/admin/users/<id>/end-sessions',
} as const;
