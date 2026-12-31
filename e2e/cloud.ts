/**
 * The cloud e2e harness (spec §13.11 "e2e"): `startCloud({ users })` gives a test its own cloud — the fake GitHub
 * and a real gateway with the `process` backend (`src/cloud/testing/harness.ts` `startCloudHarness`) on
 * `http://hlg.localhost:<port>/`, previews on `http://<id>.hlgpv.localhost:<port>/` (a different site, like
 * production; Chromium resolves `*.localhost` to loopback, `CLOUD_BROWSER_ARGS` maps it as belt and braces), the
 * real UI build of the run (global-setup.ts, `HALUGRAPH_E2E_UI_DIR`) and the dashboard built once per run.
 *
 * Plain Node, no Playwright import (like project.ts): the same file is the gateway process's entry
 * (`node --import parent-watch --import tsx e2e/cloud.ts serve <world>/spec.json`), which must not load Playwright.
 * Specs wire it into Playwright with `cloudFixtures`:
 *
 *   import { test as base, expect } from '@playwright/test';
 *   import { BROWSER_ARGS } from '../project';
 *   import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';
 *   const test = base.extend<CloudFixtures>(cloudFixtures);
 *   test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
 *   test('…', async ({ page, cloud }) => {
 *     await cloud.signIn(page, 'alice');                  // landing → fake GitHub consent → /alice/
 *     const alice = await cloud.api('alice');             // node-side session for setup (not under test)
 *     const project = await alice.createProject('my-synth');
 *   });
 *
 * By default every browser context of the test (`context`, and `newContext()` for another person's browser) starts
 * with projects in the full editor (`startView: null`: what the app decides) and
 * with the first-visit tutorial invitation dismissed for the user of each project page (`tutorialInvitation: true`
 * opts out), and the workspaces see only the fake `claude` / `codex` / `opencode` (e2e/fake-agents), never the machine's
 * real ones. *(OpenCode, spec §11.9)* The gateway runs with the OpenCode guards (`withOpencodeGuards` of
 * src/cloud/testing/opencodeGuards.ts: no model sign-in or OpenCode setting of the developer's; no update check, no
 * models download, OpenCode Zen off), which the process backend passes on to every workspace, and *(plugins, spec
 * §9.1)* with the Claude Code guards (`withClaudeGuards` of src/cloud/testing/claudeGuards.ts: no `ANTHROPIC_*`,
 * `CLAUDE_*`, `CLAUDECODE`, Bedrock / Vertex / Foundry variable of the developer's) — `gatewayEnv`.
 *
 * `startCloud({ previewSameSite: true })` (spec §13.7, §13.11): previews on `http://<id>.hlg.localhost:<port>/` instead —
 * the same site as the public host, like ornio (`preview_same_site: true`); `cloud.previewHost` / `previewOrigin` /
 * `previewDomain` follow the setup. Previews open only for their owner (spec §13.7 Preview access): a browser that is
 * signed in walks the hand-off by itself; `recordRequests(context)` records every request of a context (node-side,
 * from Playwright's events — nothing is polled), so a spec can prove that no navigation reached the sign-in, and
 * `cloud.completeSignIn(page, login)` finishes a sign-in a navigation was sent to (a preview opened signed out).
 *
 * Published sites (spec §13.13): the harness turns publishing on, on `PUBLISH_DOMAIN` (`hlgpub.localhost`, a site of its
 * own) with `publishing.access: everyone`; `cloudOptions.config` changes it (`{ publish: null }`: off; a whole
 * `PublishConfig` of the test's, e.g. `access: 'acl'` or small limits). `cloud.siteOrigin(login)` is
 * `http://<login>.hlgpub.localhost:<port>` (the preview port rule; Chromium resolves `*.localhost` like the previews),
 * `cloud.siteHost(login)` its host, `cloud.publishDomain` the gateway's own (null while off: then both throw).
 * *(featured, spec §13.16)* The publish domain itself is the apex, the Featured page: `cloud.apexOrigin()` =
 * `http://hlgpub.localhost:<port>` (`<A>`), `cloud.apexHost()` its host (both throw while publishing is off).
 *
 * `startCloud({ auth: 'password' })` (spec §13.3 Password sign-in, the demo setup): no fake GitHub at all; the ACL is a
 * password file (each invited user's `password`, default `<login>-demo` as `halugraph-cloud dev --auth password`,
 * hashed at the cheapest cost the ACL accepts); `cloud.signIn` goes through the dashboard's sign-in screen
 * (`/_/auth/login` → `/_/signin` → Login, Password, "Sign in"), `cloud.api` through `POST /_/auth/password`, and
 * `cloud.passwordSignIn` sends one attempt as the screen does. Push then runs in the workspace (spec §13.8): a bare
 * repository anywhere in the test's world is a remote the workspace's own git reaches.
 *
 * `startCloud({ templates })` (spec §13.8 New project from a template): the harness serves each template's repository
 * over anonymous, read-only smart HTTP on loopback (`HarnessTemplate.content`: a halugraph project, plain files, or
 * nothing at the URL) and lists them in cloud.yaml `project_templates` (http:// on loopback, as `insecure_dev` allows);
 * `cloud.templateGitUrl` is that server (null without templates).
 *
 * `startCloud({ downloadsDir, downloadKeys })` *(installers, spec §13.14 Downloads)*: the gateway serves that
 * `dist/downloads/` folder (`--downloads-dir`); `downloadKeys` (base64 public keys, comma-separated — test keys only)
 * reach it as `HALUGRAPH_UPDATE_KEYS`, which a gateway running from the sources trusts.
 *
 * `startCloud({ ai: true | Partial<AiConfig> })` *(halugraph AI, spec §13.17)*: the harness turns halugraph AI on
 * (`startCloudHarness({ ai })`: cloud.yaml `ai:` with the given keys, the in-process broker and the fake Gemini — never a
 * real Google call or key) and the gateway process opens a control port on 127.0.0.1 to that fake (a random token in a
 * header), so a spec scripts its replies and reads what it received: `cloud.ai.script(reply)`, `cloud.ai.scriptCount`,
 * `cloud.ai.requests()` (method, path, query, lower-case headers, parsed body, status; no raw bytes). `startCloud` fails
 * at once when `ai` was asked for and the gateway has no fake Gemini. *(the local model)* `ai: { local: CLOUD_AI_LOCAL }` (with `aiModels` too) offers the
 * local model, against the harness's fake model server: `cloud.ai.local` scripts and reads it and turns its computer off and on. `aiModels: true` offers two models. A user's `aiDailyUsd` becomes the ACL's
 * `ai_daily_usd` (a number or `default`). The fake `opencode` logs its halugraph AI steps next to its launches:
 * `cloud.fakeAgentAi()` lists them, `cloud.fakeAgentLaunches()` only the launches.
 *
 * The gateway process runs with `UV_THREADPOOL_SIZE=8`, as in production (spec §13.3: password checks never hold up
 * its file I/O); `startCloud` checks the ready line says so. Workspaces never get it.
 *
 * Nothing leaks (e2e/AGENTS.md rule 9): the gateway is launched through `launchServer` (stdin pipe + the
 * `parent-watch.mjs` preload, recorded in the run's leftover ledger with the test's title) inside a temp world
 * (`hlg-e2e-cloud-*`) that holds its data folder — so every workspace supervisor and project server (HOME =
 * `<world>/data/homes/<id>`) is recognised by the leftover guard; the supervisors are the gateway's children with
 * `--exit-with-stdin`, so they end with it even when it is killed. `close()` stops the gateway (SIGTERM: the harness
 * stops every workspace) and removes the world.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPasswordSync } from '../src/cloud/auth/passwords';
import type { AiConfig, CloudConfig } from '../src/cloud/contracts';
import type { FakeLocalModel, FakeLocalReply, FakeLocalRequest } from '../src/cloud/testing/fakeLocalModel';
import type { FakeGemini, FakeGeminiCountReply, FakeGeminiReply, FakeGeminiRequest } from '../src/cloud/testing/fakeGemini';
import type { FakeGithub, FakeInstallation } from '../src/cloud/testing/fakeGithub';
import type { CloudHarness, HarnessTemplate } from '../src/cloud/testing/harness';
import { withClaudeGuards } from '../src/cloud/testing/claudeGuards';
import { withOpencodeGuards } from '../src/cloud/testing/opencodeGuards';
import { removeTreeSync } from '../src/server/testSpawn';
import { STORAGE_SCOPE_META } from '../src/shared/api';
import { TUTORIAL_STORAGE_KEY, VIEW_STORAGE_KEY, installFakeAgents, launchServer, requestStop, waitForExit, type FakeAgents, type FakeAgentsOptions, type LaunchRecord } from './project';

const SELF = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SELF), '..');
const START_TIMEOUT_MS = 90_000;
/** The gateway's own stop (≤ 3 s) plus the workspaces' (SIGTERM, ≤ 10 s each, in parallel), with room. */
const STOP_TIMEOUT_MS = 25_000;
/** The line the gateway process prints (before "listening on") with what the test side needs to know. */
const READY_PREFIX = 'halugraph-cloud e2e ready: ';
/** Previews by default: another site than the public host `hlg.localhost`, like production. */
export const PREVIEW_DOMAIN = 'hlgpv.localhost';
/** Previews with `previewSameSite: true`: under the public host itself, the same site, like ornio. */
export const SAME_SITE_PREVIEW_DOMAIN = 'hlg.localhost';
/** *(spec §13.13)* Published sites: `<login>.hlgpub.localhost:<port>` (the harness's `PUBLISH_DOMAIN`), another site. */
export const PUBLISH_DOMAIN = 'hlgpub.localhost';
/** libuv's pool of the gateway process, as bin/halugraph-cloud.js sets it for `gateway` and `dev` (spec §13.3). */
const GATEWAY_THREADPOOL_SIZE = '8';

/**
 * Chromium flags of every cloud spec, after `BROWSER_ARGS` (`test.use({ launchOptions: { args: [...BROWSER_ARGS,
 * ...CLOUD_BROWSER_ARGS] } })`): `*.localhost` to 127.0.0.1 (Chromium does it by itself; the gateway listens on
 * IPv4 loopback only, so no attempt goes to ::1 first).
 */
export const CLOUD_BROWSER_ARGS: readonly string[] = ['--host-resolver-rules=MAP *.localhost 127.0.0.1'];

export interface CloudUserSpec {
  /** Numeric GitHub id (the identity). With `auth: 'password'` unused: a password user's id is 2^50 + n (`me().user.id`). */
  id: number;
  login: string;
  name?: string;
  /** `role: admin` in the ACL (pinned by id). */
  admin?: boolean;
  /** In the ACL (default true). false: a GitHub account the fake GitHub knows that is not invited. */
  invited?: boolean;
  /**
   * `auth: 'password'`: the user's password (default `demoPassword(login)`, `<login>-demo`, as `halugraph-cloud dev
   * --auth password`); null: an entry without a hash, which never signs in.
   */
  password?: string | null;
  /** *(halugraph AI, spec §13.17)* The ACL entry's `ai_daily_usd`: a USD amount per UTC day (0 = off) or `default`. */
  aiDailyUsd?: number | 'default';
}

/** How a cloud signs users in (spec §13.3): the GitHub App (the fake GitHub) or a password file. */
export type CloudAuth = 'github' | 'password';

/** A password user's default password, as `halugraph-cloud dev --auth password` (alice / alice-demo). */
export const demoPassword = (login: string): string => `${login}-demo`;

/** The scrypt cost of the fixture's hashes: the cheapest the ACL accepts (N 2^14; production makes 2^15). */
export const CLOUD_PASSWORD_N = 2 ** 14;

/** The password of a user spec with `auth: 'password'` (null: none). */
export const passwordOf = (u: CloudUserSpec): string | null => (u.password === undefined ? demoPassword(u.login) : u.password);

/** alice (1001, admin) and bob (1002), as `halugraph-cloud dev`. */
export const DEFAULT_CLOUD_USERS: readonly CloudUserSpec[] = [
  { id: 1001, login: 'alice', name: 'Alice', admin: true },
  { id: 1002, login: 'bob', name: 'Bob' },
];

export interface StartCloudOptions {
  /**
   * How users sign in (default `github`: the fake GitHub). `password`: no fake GitHub; the ACL is a password file of the
   * invited `users` (each with `password`, default `<login>-demo`), Push runs in the workspace (spec §13.8).
   */
  auth?: CloudAuth;
  /** The fake GitHub's accounts; the ACL lists the invited ones (default `DEFAULT_CLOUD_USERS`). */
  users?: readonly CloudUserSpec[];
  /**
   * Previews on `<id>.hlg.localhost:<port>`, the same site as the public host (`preview_same_site: true`, like ornio);
   * default false: `<id>.hlgpv.localhost:<port>`, another site (spec §13.7, §13.11).
   */
  previewSameSite?: boolean;
  /** The whole ACL file instead of the one generated from `users`. */
  aclYaml?: string;
  /** App installations on the fake GitHub; each repository becomes a bare repository on its smart HTTP. */
  installations?: FakeInstallation[];
  /**
   * cloud.yaml overrides (top-level keys replace; nested objects are merged one level), e.g.
   * `{ idle: { stopAfterMin: 0.1, unattendedMaxH: 8 } }`. `dataDir` and `aclPath` are the world's.
   */
  config?: Partial<CloudConfig>;
  /** The project UI build (default `HALUGRAPH_E2E_UI_DIR`, the run's build). */
  uiDir?: string;
  /** The dashboard build (default: built once per run, `dashboardBuild()`). */
  dashboardDir?: string;
  /**
   * The fake `claude` / `codex` / `opencode` CLIs the workspaces see (e2e/fake-agents) — always installed: a workspace
   * never sees the machine's real ones (a real `opencode` without a sign-in would talk to OpenCode Zen). Default `{}`
   * (all three, default versions); `{ claude: false }` leaves Claude Code missing even when one is installed for real.
   * Their folder goes first on the workspaces' PATH and into `HALUGRAPH_AGENT_PATH` (the PATH the project server uses
   * only to find agent CLIs), the versions, the node and the launch log into `HLG_FAKE_*` — the process backend passes
   * exactly those (and the OpenCode guards) on to workspaces (src/cloud/wsd/local.ts `WORKSPACE_ENV_PASSTHROUGH`; never
   * to jobs).
   */
  fakeAgents?: FakeAgentsOptions;
  /**
   * How often the gateway's idle loop runs (`startCloudHarness({ idleIntervalMs })` → the workspace manager's loop;
   * production 60 s). Idle tests set a short one (with a short `config.idle.stopAfterMin`), so a silent workspace stops
   * within seconds instead of at the first round a minute after the start.
   */
  idleIntervalMs?: number;
  /** *(assistants, spec §13.19)* The gateway's clock can be moved (`cloud.advance`): a sign-in or a request that grew old. */
  movableClock?: true;
  /**
   * Project templates the cloud offers (spec §13.8 New project from a template): the harness serves their repositories
   * (anonymous smart HTTP on 127.0.0.1) and puts them into cloud.yaml `project_templates`, in this order.
   */
  templates?: HarnessTemplate[];
  /**
   * *(installers, spec §13.14 Downloads)* A `dist/downloads/` folder the gateway serves (`--downloads-dir`; e.g. made by
   * `src/cloud/gateway/downloadsTestKit.ts`), and the public keys it is signed with (base64, comma-separated): the
   * gateway runs from the sources with `insecure_dev`, so they reach it as `HALUGRAPH_UPDATE_KEYS` (test keys only).
   */
  downloadsDir?: string;
  downloadKeys?: string;
  /**
   * *(halugraph AI, spec §13.17)* Turn halugraph AI on: `true` (the harness's defaults) or cloud.yaml `ai:` keys of the
   * test's (e.g. `{ dailyBudgetMicroUsd: 1_000_000 }`). The harness runs the broker in process with the fake Gemini;
   * `cloud.ai` scripts and reads that fake.
   */
  ai?: true | Partial<AiConfig>;
  /**
   * *(halugraph AI)* Two models to choose from, Gemini Helium (the default) and Gemini 4 Carbon (`harnessAiModels`), against a
   * strict fake Gemini. Turns halugraph AI on; `ai` still changes its other keys.
   */
  aiModels?: true;
  /** The run's leftover ledger (default `HALUGRAPH_E2E_LEDGER`) and the test's title (named when something leaks). */
  ledger?: string;
  label?: string;
  startTimeoutMs?: number;
  /** Folder for the world (default the system temp folder). */
  tmpRoot?: string;
}

export interface CloudResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json(): any;
}

/**
 * A node-side session of one user (the real login through the fake GitHub's `?login=`, or with `auth: 'password'`
 * through `POST /_/auth/password`): setup, not under test.
 */
export interface CloudApiSession {
  login: string;
  /** `hlg_session=<value>` */
  cookie: string;
  get(path: string, headers?: Record<string, string>): Promise<CloudResponse>;
  /** Mutating JSON requests with the exact Origin and same-origin Fetch Metadata (as the dashboard sends them). */
  post(path: string, body?: unknown, headers?: Record<string, string>): Promise<CloudResponse>;
  put(path: string, body?: unknown, headers?: Record<string, string>): Promise<CloudResponse>;
  del(path: string, body?: unknown, headers?: Record<string, string>): Promise<CloudResponse>;
  /** `POST /_/api/projects {slug, name?, …}` and wait for the operation → the `CloudProject` (`template`: spec §13.8). */
  createProject(slug: string, extra?: { name?: string; description?: string; fromRepoId?: number; template?: string }): Promise<any>;
  /** `GET /_/api/me`. */
  me(): Promise<any>;
  /** Poll `/_/api/operations/<id>` (or a project's git operation path) until it ended → the operation. */
  finished(path: string, timeoutMs?: number): Promise<any>;
  /**
   * Load `/<login>/<slug>/` until the UI page arrives (not "Starting…") → its terminal token: the workspace and the
   * project server run afterwards.
   */
  openProject(slug: string, timeoutMs?: number): Promise<{ terminalToken: string; storageScope: string }>;
}

/** What a structural Playwright `Page` must offer `signIn` (no Playwright import here). */
export interface PageLike {
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit'; timeout?: number }): Promise<unknown>;
  url(): string;
  waitForURL(url: string | RegExp | ((url: URL) => boolean), options?: { timeout?: number; waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' }): Promise<void>;
  getByRole(role: 'button', options: { name: string; exact?: boolean }): { click(options?: { timeout?: number }): Promise<void> };
  /** (auth: password) the sign-in screen's fields. */
  getByLabel(text: string, options?: { exact?: boolean }): { fill(value: string, options?: { timeout?: number }): Promise<void> };
}

export interface Cloud {
  /** `http://hlg.localhost:<port>/` */
  url: string;
  /** `http://hlg.localhost:<port>` */
  origin: string;
  port: number;
  /** `hlg.localhost:<port>` */
  host: string;
  /** How this cloud signs users in (`startCloud({ auth })`). */
  auth: CloudAuth;
  /** The fake GitHub (web and API base), e.g. `http://127.0.0.1:41234`; `''` with `auth: 'password'` (there is none). */
  githubUrl: string;
  /** The temp world (data folder, ACL, the gateway's HOME). */
  world: string;
  dataDir: string;
  aclPath: string;
  /** The fake GitHub's bare repositories, `<gitRoot>/<owner>/<repo>.git` (with `auth: 'password'` a folder of the harness's). */
  gitRoot: string;
  /** The templates' git server (`<url>/templates/<id>.git`, anonymous, read-only); null without `templates`. */
  templateGitUrl: string | null;
  users: readonly CloudUserSpec[];
  /** Whether previews are on the public host's site (`startCloud({ previewSameSite })`). */
  previewSameSite: boolean;
  /** `hlgpv.localhost`, or `hlg.localhost` with `previewSameSite` (the gateway's `preview_domain`). */
  previewDomain: string;
  /** `<id>.<previewDomain>:<port>` */
  previewHost(previewId: string): string;
  /** `http://<id>.<previewDomain>:<port>` */
  previewOrigin(previewId: string): string;
  /** *(spec §13.13)* The gateway's `publish_domain` (`hlgpub.localhost`, or the test's), null while publishing is off. */
  publishDomain: string | null;
  /** *(spec §13.13)* `<login>.<publishDomain>:<port>` (lower case); throws while publishing is off. */
  siteHost(login: string): string;
  /** *(spec §13.13)* `http://` + `siteHost(login)`; throws while publishing is off. */
  siteOrigin(login: string): string;
  /** *(featured, spec §13.16)* `<publishDomain>:<port>`: the apex, where the Featured page is; throws while publishing is off. */
  apexHost(): string;
  /** *(featured, spec §13.16)* `http://` + `apexHost()` (`<A>`); throws while publishing is off. */
  apexOrigin(): string;
  /** A user's `plain-dir` home (the workspace's HOME): `<data>/homes/<id>`. */
  homeOf(userId: number): string;
  /** A project's folder inside a user's home. */
  projectDir(userId: number, slug: string): string;
  /** The ACL generated from `users` (or the given ones), of this cloud's kind (`auth: 'password'`: a password file). */
  aclYaml(users?: readonly CloudUserSpec[]): string;
  /** Replace the ACL file atomically (the gateway notices within 10 s; logins re-read it at once). */
  writeAcl(yaml: string): void;
  /**
   * The real sign-in in the browser: `/_/auth/login?return=…` → the fake GitHub's consent page → "Authorize as <login>"
   * → `returnPath` (default `/<login>/`). With `auth: 'password'`: → the sign-in screen (`/_/signin`) → Login, Password
   * (`password`, default the user's) → "Sign in" → `returnPath`. Throws at once at a browser the gateway sends straight
   * to the account (already signed in, spec §13.3: with a password always, with GitHub for `returnPath` `/`) — sign out
   * first.
   */
  signIn(page: PageLike, login: string, opts?: { returnPath?: string; timeoutMs?: number; password?: string }): Promise<void>;
  /**
   * Finish a sign-in `page` was sent to by a navigation (a project, or a preview's hand-off, opened signed out): the
   * fake GitHub's consent page → "Authorize as <login>", or (`auth: 'password'`) the sign-in screen → Login, Password,
   * "Sign in". Resolves once the page left the sign-in (where it goes is the caller's assertion).
   */
  completeSignIn(page: PageLike, login: string, opts?: { timeoutMs?: number; password?: string }): Promise<void>;
  /** A node-side session of `login` (setup and checks that are not under test); `password` for `auth: 'password'` (default the user's). */
  api(login: string, password?: string): Promise<CloudApiSession>;
  /**
   * `auth: 'password'`: one `POST /_/auth/password` as the sign-in screen sends it (JSON, the exact Origin, same-origin
   * Fetch Metadata) → the raw answer (200 `{redirect}` + the session cookie, or 401 / 429 / 503).
   */
  passwordSignIn(login: string, password: string, opts?: { return?: string }): Promise<CloudResponse>;
  /** One raw request to the gateway (any Host: `previewHost(id)` for previews). */
  request(o: { method?: string; path: string; host?: string; headers?: Record<string, string>; body?: string; cookie?: string }): Promise<CloudResponse>;
  /**
   * Commit `files` on `branch` of the fake GitHub's bare repository `owner/repo` (created when missing) → the sha:
   * on top of the branch when it exists ("A commit from GitHub": its parent is the branch's tip, a fast-forward —
   * someone else pushed), else a first commit ("seed"). Never a force push.
   */
  seedRepo(fullName: string, files: Record<string, string>, branch?: string): string;
  /** git with a clean environment (no user configuration; an identity for commits). */
  git(cwd: string, args: string[]): string;
  /** The folder of the fake `claude` / `codex` / `opencode` the workspaces see (first on their PATH, `HALUGRAPH_AGENT_PATH`). */
  fakeAgentsDir: string;
  /** The fake CLIs' launches so far, oldest first (`--version` calls are not launches; halugraph AI steps neither). */
  fakeAgentLaunches(): LaunchRecord[];
  /** *(halugraph AI)* The fake `opencode`'s halugraph AI steps so far, oldest first (e2e/fake-agents/README.md). */
  fakeAgentAi(): FakeAgentAiStep[];
  /** *(halugraph AI, spec §13.17)* The harness's fake Gemini (`startCloud({ ai })`); null without `ai`. */
  ai: CloudAi | null;
  /** Move the gateway's clock forward; only with `startCloud({ movableClock: true })`. */
  advance(ms: number): void;
  /** Everything the gateway process printed (its log included). */
  output(): string;
  /** Stop the gateway (and with it every workspace) and remove the world. Idempotent. */
  close(): Promise<void>;
}

/** *(halugraph AI)* One step of the fake `opencode` with halugraph AI, as it logged it (e2e/fake-agents/fake-agent.mjs). */
export interface FakeAgentAiStep {
  /** `start` (the first prompt), `message`, `compile-plan`, `compile-build`. */
  step: string;
  /** The answer's status; 0 when nothing answered or the key file was missing. */
  status: number;
  /** What halugraph AI said, or the refusal's `error.message`. */
  text: string;
  /** *(the local model)* The step went to it. */
  local?: true;
  /** The refusal's ErrorInfo reason, e.g. `cloud-ai-budget-request`. */
  reason?: string;
}

/** *(halugraph AI)* A request the fake Gemini received, as the control port lists it (no raw bytes). */
export type CloudGeminiRequest = Omit<FakeGeminiRequest, 'raw' | 'at' | 'sentAt'>;

/** *(the local model)* The harness's `HARNESS_AI_LOCAL`, which a spec cannot import itself (Playwright's loader refuses the harness's JSON imports). */
export const CLOUD_AI_LOCAL = { model: 'test-35b', name: 'Test 35B', contextTokens: 524_288 } as const;

/** *(the local model)* A request the fake model server received (no raw bytes). */
export type CloudLocalRequest = Omit<FakeLocalRequest, 'raw'>;

/** *(the local model, spec §13.17)* The harness's fake model server, from the test process. */
export interface CloudAiLocal {
  script(next: FakeLocalReply | FakeLocalReply[]): Promise<void>;
  requests(): Promise<CloudLocalRequest[]>;
  /** Its state from now on. The broker notices within about a second, a page when it asks `/me` again (the gateway keeps an answer 5 s). */
  state(s: 'ready' | 'starting' | 'off'): Promise<void>;
}

/** *(halugraph AI, spec §13.17)* The harness's fake Gemini, from the test process (through the gateway process's control port). */
export interface CloudAi {
  /** The fake's origin, `http://127.0.0.1:<port>` (the broker's upstream). */
  geminiUrl: string;
  /** *(the local model)* null without `ai.local`. */
  local: CloudAiLocal | null;
  /** The default stream's text (its three chunks joined): what halugraph AI "says" unless scripted. */
  defaultText: string;
  /** Queue replies for the next generate / stream requests (`FakeGemini.script`). */
  script(next: FakeGeminiReply | FakeGeminiReply[]): Promise<void>;
  /** Queue replies for the next countTokens requests (`FakeGemini.scriptCount`). */
  scriptCount(next: FakeGeminiCountReply | FakeGeminiCountReply[]): Promise<void>;
  /** Every request the fake received so far, oldest first. */
  requests(): Promise<CloudGeminiRequest[]>;
  /** Scripted generate / stream replies not used yet. */
  queued(): Promise<number>;
}

/** The header that carries the control port's token (`serve` prints it in the ready line). */
const AI_CONTROL_HEADER = 'x-hlg-e2e-control';

/** What the gateway process reads from `<world>/spec.json`. */
interface ServeSpec {
  auth: CloudAuth;
  users: { id: number; login: string; name?: string }[];
  admins: string[];
  aclYaml: string;
  installations: FakeInstallation[];
  config: Partial<CloudConfig>;
  uiDir: string;
  dashboardDir: string;
  idleIntervalMs?: number;
  /** Holds the milliseconds the gateway's clock is ahead. */
  clockFile?: string;
  templates?: HarnessTemplate[];
  previewSameSite?: boolean;
  downloadsDir?: string;
  /** *(halugraph AI)* `startCloudHarness({ ai })`; `aiModels`: through `harnessAiModels`. */
  ai?: true | Partial<AiConfig>;
  aiModels?: true;
}

/** What the gateway process reports once it listens. */
interface ServeInfo {
  url: string;
  port: number;
  githubUrl: string;
  gitRoot: string;
  dataDir: string;
  aclPath: string;
  /** The gateway process's UV_THREADPOOL_SIZE (null: libuv's default of 4). */
  threadpoolSize: string | null;
  /** The templates' git server and its folder (null without templates). */
  templateGitUrl: string | null;
  templateGitRoot: string | null;
  /** The gateway's `preview_domain` (the harness's: `hlgpv.localhost`, or `hlg.localhost` with `previewSameSite`). */
  previewDomain: string;
  /** *(spec §13.13)* The gateway's `publish_domain`, null while publishing is off. */
  publishDomain: string | null;
  /** *(halugraph AI)* The control port of the harness's fake Gemini (`http://127.0.0.1:<port>`, its token, the fake's origin and text); null without one. */
  aiControl: { url: string; token: string; geminiUrl: string; defaultText: string; local: boolean } | null;
}

/**
 * The ACL of the invited `users`: GitHub entries pinned by id, or with `auth: 'password'` a password file (spec §13.3
 * Password sign-in: `login`, the scrypt hash of `passwordOf(u)` at `CLOUD_PASSWORD_N`, none for `password: null`).
 */
export function cloudAclYaml(users: readonly CloudUserSpec[], auth: CloudAuth = 'github'): string {
  const invited = users.filter((u) => u.invited !== false);
  if (invited.length === 0) return 'version: 1\nusers: []\n';
  const lines = ['version: 1', 'users:'];
  for (const u of invited) {
    if (auth === 'password') {
      lines.push(`  - login: ${u.login}`);
      const password = passwordOf(u);
      if (password !== null) lines.push(`    password: ${hashPasswordSync(password, { n: CLOUD_PASSWORD_N })}`);
    } else {
      lines.push(`  - github: ${u.login}`, `    id: ${u.id}`);
    }
    if (u.admin) lines.push('    role: admin');
    // (halugraph AI, spec §13.17) the user's budget per UTC day (0 = off; `default` = cloud.yaml's)
    if (u.aiDailyUsd !== undefined) lines.push(`    ai_daily_usd: ${u.aiDailyUsd}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------
// the dashboard build (once per run)
// ---------------------------------------------------------------------------------------------------------

let dashboardOnce: Promise<string> | null = null;

function runNode(args: string[], cwd: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolvePromise() : reject(new Error(`node ${args.join(' ')} exited ${code}:\n${out}`))));
  });
}

/**
 * The dashboard build of this run (vite.dashboard.config.ts): `HALUGRAPH_E2E_DASHBOARD_DIR` when it holds one
 * (kept), else built into the run's folder next to the leftover ledger (`HALUGRAPH_E2E_LEDGER`, removed at the end
 * of the run by the global setup's teardown) — once per run: the first worker's build is renamed into place, a
 * worker that loses that race uses the winner's. Without a ledger (no global setup) into a temp folder removed
 * when this process exits.
 */
export function dashboardBuild(): Promise<string> {
  if (!dashboardOnce) {
    dashboardOnce = buildDashboardOnce().catch((e) => {
      dashboardOnce = null;
      throw e;
    });
  }
  return dashboardOnce;
}

async function buildDashboardOnce(): Promise<string> {
  const given = process.env.HALUGRAPH_E2E_DASHBOARD_DIR;
  if (given && existsSync(join(given, 'index.html'))) return given;
  const ledger = process.env.HALUGRAPH_E2E_LEDGER;
  const vite = join(REPO, 'node_modules', 'vite', 'bin', 'vite.js');
  const build = (outDir: string) => runNode([vite, 'build', '--config', join(REPO, 'vite.dashboard.config.ts'), '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'], REPO);
  if (!ledger) {
    const dir = mkdtempSync(join(tmpdir(), 'hlg-e2e-dashboard-'));
    process.once('exit', () => removeTreeSync(dir));
    await build(dir);
    return dir;
  }
  const runDir = dirname(ledger);
  const final = join(runDir, 'dashboard');
  if (existsSync(join(final, 'index.html'))) return final;
  const mine = mkdtempSync(join(runDir, 'dashboard-build-'));
  try {
    await build(mine);
    if (!existsSync(join(mine, 'index.html'))) throw new Error(`the dashboard build in ${mine} has no index.html`);
    try {
      renameSync(mine, final);
    } catch (e) {
      // another worker was first (EEXIST / ENOTEMPTY): its build is the same
      if (!existsSync(join(final, 'index.html'))) throw e;
    }
    return final;
  } finally {
    if (existsSync(mine)) removeTreeSync(mine);
  }
}

// ---------------------------------------------------------------------------------------------------------
// raw HTTP to the gateway (127.0.0.1 with the public Host header: nothing depends on how *.localhost resolves)
// ---------------------------------------------------------------------------------------------------------

function rawRequest(port: number, host: string, o: { method?: string; path: string; headers?: Record<string, string>; body?: string; cookie?: string }): Promise<CloudResponse> {
  return new Promise((resolvePromise, reject) => {
    const headers: Record<string, string> = { host, ...(o.headers ?? {}) };
    if (o.cookie) headers.cookie = o.cookie;
    if (o.body !== undefined) headers['content-length'] = String(Buffer.byteLength(o.body));
    const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    req.setTimeout(120_000, () => req.destroy(new Error(`${o.method ?? 'GET'} ${o.path}: no answer within 120 s`)));
    req.on('error', reject);
    req.end(o.body);
  });
}

function setCookies(h: http.IncomingHttpHeaders): Map<string, string> {
  const jar = new Map<string, string>();
  for (const line of h['set-cookie'] ?? []) {
    const first = line.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return jar;
}

async function poll<T>(fn: () => Promise<T | undefined>, timeoutMs: number, what: string): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (e) {
      last = e;
    }
    if (performance.now() > deadline) throw new Error(`${what}: timed out after ${timeoutMs} ms${last ? ` (${(last as Error).message})` : ''}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ---------------------------------------------------------------------------------------------------------
// startCloud
// ---------------------------------------------------------------------------------------------------------

/**
 * The gateway process's environment (before the fakes' and the run's own variables): `baseEnv` with the world's `HOME`
 * and git configuration, *(OpenCode, spec §11.9)* no model sign-in or OpenCode setting of the developer's and the
 * OpenCode guards (the harness inside the gateway applies them again for its workspaces), *(plugins)* the Claude Code
 * guards, and none of the developer's `HALUGRAPH_*` (the run's `HALUGRAPH_E2E_*` stay), `GIT_DIR`, `GIT_WORK_TREE`,
 * `BROWSER`.
 */
export function gatewayEnv(world: { home: string; gitconfig: string }, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = withClaudeGuards(
    withOpencodeGuards({ ...baseEnv, HOME: world.home, GIT_CONFIG_GLOBAL: world.gitconfig, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()) }),
  );
  for (const k of Object.keys(env)) if (/^HALUGRAPH_(?!E2E_)/.test(k) || k === 'GIT_DIR' || k === 'GIT_WORK_TREE' || k === 'BROWSER') delete env[k];
  return env;
}

export async function startCloud(opts: StartCloudOptions = {}): Promise<Cloud> {
  if (process.platform === 'win32') throw new Error('cloud mode is Linux-only (spec §13): the cloud e2e specs skip on Windows');
  const uiDir = opts.uiDir ?? process.env.HALUGRAPH_E2E_UI_DIR;
  if (!uiDir) throw new Error('HALUGRAPH_E2E_UI_DIR is not set — the cloud specs need the global setup (e2e/global-setup.ts)');
  const dashboardDir = opts.dashboardDir ?? (await dashboardBuild());
  const users = opts.users ?? DEFAULT_CLOUD_USERS;
  const auth: CloudAuth = opts.auth ?? 'github';
  const world = realpathSync(mkdtempSync(join(opts.tmpRoot ?? tmpdir(), 'hlg-e2e-cloud-')));
  const dataDir = join(world, 'data');
  const aclPath = join(world, 'acl.yaml');
  const home = join(world, 'home');
  const clockFile = join(world, 'clock-ahead-ms');
  let ahead = 0;
  let launched: Awaited<ReturnType<typeof launchServer>>;
  // never the machine's real claude / codex / opencode (e2e/fake-agents, as for `hlg`): the fakes' folder is first on
  // the PATH every workspace inherits and the only folder its project servers look for agent CLIs in
  // (HALUGRAPH_AGENT_PATH, set after the clean-up of HALUGRAPH_* below); the process backend passes that, the fakes'
  // HLG_FAKE_* variables and the OpenCode guards to workspaces (src/cloud/wsd/local.ts WORKSPACE_ENV_PASSTHROUGH)
  const fakeAgentsDir = join(world, 'fake agents');
  let fakeAgents: FakeAgents;
  try {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(clockFile, '0');
    const gitconfig = join(world, 'gitconfig');
    writeFileSync(gitconfig, '');
    const env = gatewayEnv({ home, gitconfig });
    // the gateway runs with libuv's pool of 8, as halugraph-gateway.service and bin/halugraph-cloud.js give it (spec
    // §13.3 Password sign-in): this process is the gateway without the launcher, and libuv sizes the pool once, at its
    // first use — so it is set before the process starts, never inside it (whatever the runner's environment says).
    // The process backend never passes it on to a workspace (src/cloud/wsd/local.ts childEnv).
    env.UV_THREADPOOL_SIZE = GATEWAY_THREADPOOL_SIZE;
    // (installers) the test keys of the downloads, after the clean-up of HALUGRAPH_* (never the runner's own)
    if (opts.downloadKeys !== undefined) env.HALUGRAPH_UPDATE_KEYS = opts.downloadKeys;
    const fake = installFakeAgents(fakeAgentsDir, opts.fakeAgents ?? {}, env);
    Object.assign(env, fake.env);
    fakeAgents = fake.agents;
    const spec: ServeSpec = {
      auth,
      users: users.map((u) => ({ id: u.id, login: u.login, ...(u.name !== undefined ? { name: u.name } : {}) })),
      admins: users.filter((u) => u.admin && u.invited !== false).map((u) => u.login),
      aclYaml: opts.aclYaml ?? cloudAclYaml(users, auth),
      installations: opts.installations ?? [],
      config: { ...(opts.config ?? {}), dataDir, aclPath },
      uiDir,
      dashboardDir,
      ...(opts.idleIntervalMs !== undefined ? { idleIntervalMs: opts.idleIntervalMs } : {}),
      ...(opts.movableClock ? { clockFile } : {}),
      ...(opts.templates !== undefined ? { templates: opts.templates } : {}),
      ...(opts.previewSameSite !== undefined ? { previewSameSite: opts.previewSameSite } : {}),
      ...(opts.downloadsDir !== undefined ? { downloadsDir: opts.downloadsDir } : {}),
      ...(opts.ai !== undefined ? { ai: opts.ai } : {}),
      ...(opts.aiModels ? { aiModels: true as const } : {}),
    };
    const specFile = join(world, 'spec.json');
    writeFileSync(specFile, JSON.stringify(spec, null, 2));
    launched = await launchServer({
      args: ['--import', 'tsx', SELF, 'serve', specFile],
      env,
      removeOnOrphan: world,
      startTimeoutMs: opts.startTimeoutMs ?? START_TIMEOUT_MS,
      ...(opts.ledger !== undefined ? { ledger: opts.ledger } : {}),
      ...(opts.label ? { label: opts.label } : {}),
    });
  } catch (e) {
    removeTreeSync(world);
    throw e;
  }
  const line = launched.output().split('\n').find((l) => l.startsWith(READY_PREFIX));
  if (!line) {
    requestStop(launched.child, launched.url);
    await waitForExit(launched.child, STOP_TIMEOUT_MS);
    removeTreeSync(world);
    throw new Error(`the cloud gateway printed no ready line:\n${launched.output()}`);
  }
  const info = JSON.parse(line.slice(READY_PREFIX.length)) as ServeInfo;
  // the gateway under test runs as in production (spec §13.3): password checks never hold up its file I/O
  if (info.threadpoolSize !== GATEWAY_THREADPOOL_SIZE) {
    requestStop(launched.child, launched.url);
    await waitForExit(launched.child, STOP_TIMEOUT_MS);
    removeTreeSync(world);
    throw new Error(`the cloud gateway runs with UV_THREADPOOL_SIZE=${info.threadpoolSize ?? '(unset: 4)'}; the gateway needs ${GATEWAY_THREADPOOL_SIZE} (spec §13.3)`);
  }
  const port = info.port;
  const host = `hlg.localhost:${port}`;
  const origin = `http://${host}`;
  const previewSameSite = opts.previewSameSite === true;
  // the gateway's own preview_domain, checked against the setup asked for (a harness that ignored the option would
  // run every same-site test cross-site, and pass for the wrong reason)
  const previewDomain = info.previewDomain;
  if (previewDomain !== (previewSameSite ? SAME_SITE_PREVIEW_DOMAIN : PREVIEW_DOMAIN)) {
    requestStop(launched.child, launched.url);
    await waitForExit(launched.child, STOP_TIMEOUT_MS);
    removeTreeSync(world);
    throw new Error(`the cloud gateway runs previews on ${previewDomain}; previewSameSite: ${previewSameSite} needs ${previewSameSite ? SAME_SITE_PREVIEW_DOMAIN : PREVIEW_DOMAIN}`);
  }
  // (spec §13.13) the gateway's own publish domain, checked against what the test asked for (the same reason)
  const publishDomain = info.publishDomain ?? null;
  const askedPublish = opts.config?.publish === undefined ? PUBLISH_DOMAIN : (opts.config.publish?.domain ?? null);
  if (publishDomain !== askedPublish) {
    requestStop(launched.child, launched.url);
    await waitForExit(launched.child, STOP_TIMEOUT_MS);
    removeTreeSync(world);
    throw new Error(`the cloud gateway publishes on ${publishDomain ?? '(nothing: publishing is off)'}; the test asked for ${askedPublish ?? 'publishing off'}`);
  }
  // (halugraph AI) the harness's fake Gemini, checked against what the test asked for (a harness that ignored `ai` would
  // run every halugraph AI test without halugraph AI, and fail far from the reason)
  const aiControl = info.aiControl ?? null;
  if ((opts.ai !== undefined || opts.aiModels) && aiControl === null) {
    requestStop(launched.child, launched.url);
    await waitForExit(launched.child, STOP_TIMEOUT_MS);
    removeTreeSync(world);
    throw new Error('the cloud gateway runs no fake Gemini: startCloud({ ai }) needs startCloudHarness({ ai }) to start one (harness.ai.gemini, src/cloud/testing/harness.ts)');
  }
  const aiCall = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> => {
    if (!aiControl) throw new Error('halugraph AI is off in this cloud (startCloud({ ai }) was not asked for)');
    const u = new URL(aiControl.url);
    const r = await rawRequest(Number(u.port), u.host, { method, path, headers: { [AI_CONTROL_HEADER]: aiControl.token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (r.status >= 300) throw new Error(`the fake Gemini's control port answered ${r.status} to ${method} ${path}: ${r.text.slice(0, 300)}`);
    return r.text === '' ? undefined : r.json();
  };
  const ai: CloudAi | null = aiControl
    ? {
        geminiUrl: aiControl.geminiUrl,
        defaultText: aiControl.defaultText,
        local: aiControl.local
          ? {
              script: async (next) => void (await aiCall('POST', '/local/script', next)),
              requests: async () => (await aiCall('GET', '/local/requests')) as CloudLocalRequest[],
              state: async (s) => void (await aiCall('POST', '/local/state', { state: s })),
            }
          : null,
        script: async (next) => void (await aiCall('POST', '/script', next)),
        scriptCount: async (next) => void (await aiCall('POST', '/script-count', next)),
        requests: async () => (await aiCall('GET', '/requests')) as CloudGeminiRequest[],
        queued: async () => ((await aiCall('GET', '/')) as { queued: number }).queued,
      }
    : null;
  const siteHostOf = (login: string): string => {
    if (publishDomain === null) throw new Error('publishing is off in this cloud (cloudOptions.config.publish: null)');
    return `${login.toLowerCase()}.${publishDomain}:${port}`;
  };
  // (featured, spec §13.16) the publish domain itself: the Featured page
  const apexHostOf = (): string => {
    if (publishDomain === null) throw new Error('publishing is off in this cloud (cloudOptions.config.publish: null)');
    return `${publishDomain}:${port}`;
  };

  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: join(world, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: realpathSync(tmpdir()),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', ['-c', 'user.name=E2E Friend', '-c', 'user.email=friend@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd,
      env: gitEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  const request: Cloud['request'] = (o) => rawRequest(port, o.host ?? host, o);

  const sessionCookieOf = (h: http.IncomingHttpHeaders): string | null => {
    const jar = setCookies(h);
    const name = [...jar.keys()].find((k) => k === 'hlg_session' || k === '__Host-halugraph');
    return name ? `${name}=${jar.get(name)}` : null;
  };

  /** One `POST /_/auth/password` as the sign-in screen sends it (`ip`: the client address Apache would pass on). */
  const passwordSignIn = (login: string, password: string, o: { return?: string; ip?: string } = {}) =>
    request({
      method: 'POST',
      path: '/_/auth/password',
      headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...(o.ip !== undefined ? { 'x-halugraph-client-ip': o.ip } : {}) },
      body: JSON.stringify({ login, password, ...(o.return !== undefined ? { return: o.return } : {}) }),
    });

  // node-side password sign-ins (setup) each come from their own address (198.18.0.0/15, RFC 2544), so the per-address
  // sign-in limit of spec §13.3 counts only what the browser of the test does
  let setupSignIns = 0;
  const nextSetupIp = () => {
    const n = ++setupSignIns;
    return `198.18.${(n >> 8) & 255}.${n & 255}`;
  };

  /** The session cookie of `login`: through the fake GitHub's `?login=`, or (auth: password) the sign-in screen's POST. */
  async function signInCookie(login: string, password: string | undefined): Promise<string> {
    const back = `/${login.toLowerCase()}/`;
    if (auth === 'password') {
      const pw = password ?? passwordOf(users.find((u) => u.login.toLowerCase() === login.toLowerCase()) ?? { id: 0, login });
      if (pw === null) throw new Error(`${login} has no password (password: null)`);
      const ip = nextSetupIp();
      const start = await request({ path: `/_/auth/login?return=${encodeURIComponent(back)}`, headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'x-halugraph-client-ip': ip } });
      const screen = typeof start.headers.location === 'string' ? new URL(start.headers.location, origin) : null;
      if (start.status !== 302 || !screen || screen.origin !== origin || screen.pathname !== '/_/signin') throw new Error(`login start answered ${start.status} ${String(start.headers.location)}: ${start.text.slice(0, 300)}`);
      const done = await passwordSignIn(login, pw, { return: screen.searchParams.get('return') ?? back, ip });
      const cookie = sessionCookieOf(done.headers);
      if (done.status !== 200 || !cookie) throw new Error(`the sign-in of ${login} was refused (${done.status}): ${done.text.slice(0, 300)}`);
      return cookie;
    }
    const start = await request({ path: `/_/auth/login?return=${encodeURIComponent(back)}`, headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    if (start.status !== 302 || typeof start.headers.location !== 'string') throw new Error(`login start answered ${start.status}: ${start.text.slice(0, 300)}`);
    const jar = setCookies(start.headers);
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('login', login);
    const gh = await rawRequest(Number(authorize.port), authorize.host, { path: authorize.pathname + authorize.search });
    if (gh.status !== 302 || typeof gh.headers.location !== 'string') throw new Error(`the fake GitHub answered ${gh.status}: ${gh.text.slice(0, 300)}`);
    const callback = new URL(gh.headers.location);
    const done = await request({
      path: callback.pathname + callback.search,
      cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    const cookie = sessionCookieOf(done.headers);
    if (done.status !== 302 || !cookie) throw new Error(`the login of ${login} was refused (${done.status}): ${done.text.slice(0, 300)}`);
    return cookie;
  }

  async function api(login: string, password?: string): Promise<CloudApiSession> {
    const cookie = await signInCookie(login, password);
    const send = (method: string, p: string, body: unknown, headers: Record<string, string> = {}) =>
      request({
        method,
        path: p,
        cookie,
        headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers },
        body: body === undefined ? '{}' : JSON.stringify(body),
      });
    const get = (p: string, headers: Record<string, string> = {}) => request({ path: p, cookie, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers } });
    const finished = (p: string, timeoutMs = 120_000) =>
      poll(
        async () => {
          const r = await get(p);
          if (r.status !== 200) throw new Error(`${p} answered ${r.status}: ${r.text.slice(0, 200)}`);
          const body = r.json();
          const op = body.operation ?? body;
          return op.state === 'running' ? undefined : op;
        },
        timeoutMs,
        `operation ${p}`,
      );
    const lower = login.toLowerCase();
    return {
      login: lower,
      cookie,
      get,
      post: (p, b, h) => send('POST', p, b, h),
      put: (p, b, h) => send('PUT', p, b, h),
      del: (p, b, h) => send('DELETE', p, b, h),
      async me() {
        const r = await get('/_/api/me');
        if (r.status !== 200) throw new Error(`GET /_/api/me answered ${r.status}: ${r.text.slice(0, 300)}`);
        return r.json();
      },
      finished,
      async createProject(slug, extra = {}) {
        const r = await send('POST', '/_/api/projects', { slug, ...extra });
        if (r.status !== 202) throw new Error(`creating ${slug} answered ${r.status}: ${r.text.slice(0, 300)}`);
        const op = await finished(`/_/api/operations/${r.json().operation.id}`, 180_000);
        if (op.state !== 'done') throw new Error(`creating ${slug} failed: ${JSON.stringify(op.error)}`);
        return op.project;
      },
      openProject: (slug, timeoutMs = 180_000) =>
        poll(
          async () => {
            const page = await request({ path: `/${lower}/${slug}/`, cookie, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
            const token = /<meta name="halugraph-terminal-token" content="([A-Za-z0-9_-]{43})"/.exec(page.text);
            const scope = /<meta name="halugraph-storage-scope" content="([^"]+)"/.exec(page.text);
            if (page.status === 200 && token && scope) return { terminalToken: token[1], storageScope: scope[1] };
            if (page.status !== 200 && page.status !== 503) throw new Error(`opening ${slug} answered ${page.status}: ${page.text.slice(0, 300)}`);
            return undefined;
          },
          timeoutMs,
          `opening ${slug}`,
        ),
    };
  }

  let closing: Promise<void> | null = null;
  const cloud: Cloud = {
    url: `${origin}/`,
    origin,
    port,
    host,
    auth,
    githubUrl: info.githubUrl,
    world,
    dataDir: info.dataDir,
    aclPath: info.aclPath,
    gitRoot: info.gitRoot,
    templateGitUrl: info.templateGitUrl,
    users,
    previewSameSite,
    previewDomain,
    previewHost: (id) => `${id}.${previewDomain}:${port}`,
    previewOrigin: (id) => `http://${id}.${previewDomain}:${port}`,
    publishDomain,
    siteHost: siteHostOf,
    siteOrigin: (login) => `http://${siteHostOf(login)}`,
    apexHost: apexHostOf,
    apexOrigin: () => `http://${apexHostOf()}`,
    homeOf: (userId) => join(info.dataDir, 'homes', String(userId)),
    projectDir: (userId, slug) => join(info.dataDir, 'homes', String(userId), 'projects', slug),
    aclYaml: (u = users) => cloudAclYaml(u, auth),
    writeAcl(yaml) {
      const tmp = `${info.aclPath}.${process.pid}.tmp`;
      writeFileSync(tmp, yaml, { mode: 0o600 });
      renameSync(tmp, info.aclPath);
    },
    async signIn(page, login, o = {}) {
      const returnPath = o.returnPath ?? `/${login.toLowerCase()}/`;
      const timeout = o.timeoutMs ?? 30_000;
      await page.goto(`${origin}/_/auth/login?return=${encodeURIComponent(returnPath)}`);
      // a browser that is already signed in gets no sign-in to complete (spec §13.3 Already signed in: the gateway sent
      // it to the account) — say so now rather than wait `timeout` for a form or a consent page that never comes
      const landed = new URL(page.url());
      if (landed.origin === origin && landed.pathname !== '/_/signin' && !landed.pathname.startsWith('/_/auth/')) {
        throw new Error(`signing in as ${login}: this browser is already signed in — the gateway sent it to ${page.url()} without a sign-in; sign out first`);
      }
      await cloud.completeSignIn(page, login, { timeoutMs: timeout, ...(o.password !== undefined ? { password: o.password } : {}) });
      await page.waitForURL((u) => u.origin === origin && !u.pathname.startsWith('/_/auth/') && u.pathname !== '/_/signin', { timeout, waitUntil: 'commit' });
      const at = new URL(page.url());
      if (at.pathname + at.search !== returnPath) throw new Error(`signing in as ${login} ended at ${page.url()}, not ${origin}${returnPath}`);
    },
    async completeSignIn(page, login, o = {}) {
      const timeout = o.timeoutMs ?? 30_000;
      if (auth === 'password') {
        // the dashboard's sign-in screen (/_/signin): Login, Password, "Sign in"
        const password = o.password ?? passwordOf(users.find((u) => u.login.toLowerCase() === login.toLowerCase()) ?? { id: 0, login });
        if (password === null) throw new Error(`${login} has no password (password: null)`);
        await page.waitForURL((u) => u.origin === origin && u.pathname === '/_/signin', { timeout, waitUntil: 'commit' });
        await page.getByLabel('Login', { exact: true }).fill(login, { timeout });
        await page.getByLabel('Password', { exact: true }).fill(password, { timeout });
        await page.getByRole('button', { name: 'Sign in', exact: true }).click({ timeout });
        await page.waitForURL((u) => !(u.origin === origin && u.pathname === '/_/signin'), { timeout, waitUntil: 'commit' });
      } else {
        // the fake GitHub's consent page: one button per account
        await page.getByRole('button', { name: `Authorize as ${login}`, exact: true }).click({ timeout });
        // (the redirects after it commit nothing: the next committed URL is where the sign-in returned to — a page
        // of this cloud, or a preview on another origin)
        const github = new URL(info.githubUrl).origin;
        await page.waitForURL((u) => u.origin !== github && !(u.origin === origin && u.pathname.startsWith('/_/auth/')), { timeout, waitUntil: 'commit' });
      }
    },
    advance(ms) {
      if (!opts.movableClock) throw new Error('this cloud has the real clock (startCloud({ movableClock: true }))');
      ahead += ms;
      writeFileSync(`${clockFile}.tmp`, String(ahead));
      renameSync(`${clockFile}.tmp`, clockFile);
    },
    api,
    passwordSignIn: (login, password, o = {}) => passwordSignIn(login, password, o.return !== undefined ? { return: o.return } : {}),
    request,
    seedRepo(fullName, files, branch = 'main') {
      const [owner, repo] = fullName.split('/');
      const bare = join(info.gitRoot, owner, `${repo}.git`);
      if (!existsSync(bare)) {
        mkdirSync(dirname(bare), { recursive: true });
        git(dirname(bare), ['init', '--bare', '-q', bare]);
      }
      const seeds = join(world, 'seeds');
      mkdirSync(seeds, { recursive: true });
      const work = mkdtempSync(join(seeds, 'seed-'));
      try {
        let hasRemoteBranch = true;
        try {
          git(bare, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
        } catch {
          hasRemoteBranch = false;
        }
        // on top of what is there ("the remote moved ahead"), else a first commit
        if (hasRemoteBranch) git(seeds, ['clone', '-q', '--branch', branch, bare, work]);
        else git(work, ['init', '-q', `--initial-branch=${branch}`]);
        for (const [file, content] of Object.entries(files)) {
          mkdirSync(dirname(join(work, file)), { recursive: true });
          writeFileSync(join(work, file), content);
        }
        git(work, ['add', '-A']);
        git(work, ['commit', '-q', '-m', hasRemoteBranch ? 'A commit from GitHub' : 'seed']);
        git(work, ['push', '-q', bare, `HEAD:refs/heads/${branch}`]);
        return git(work, ['rev-parse', 'HEAD']);
      } finally {
        removeTreeSync(work);
      }
    },
    git,
    fakeAgentsDir,
    fakeAgentLaunches: () => fakeAgents.launches().filter((l) => !('ai' in l)),
    fakeAgentAi: () => fakeAgents.launches().flatMap((l) => ('ai' in l ? [(l as unknown as { ai: FakeAgentAiStep }).ai] : [])),
    ai,
    output: () => launched.output(),
    close() {
      if (!closing) {
        closing = (async () => {
          const exited = waitForExit(launched.child, STOP_TIMEOUT_MS);
          requestStop(launched.child, launched.url);
          await exited;
          // the harness removed its own temp folders; a gateway that had to be killed could not
          if (existsSync(dirname(info.gitRoot))) removeTreeSync(dirname(info.gitRoot));
          if (info.templateGitRoot && existsSync(info.templateGitRoot)) removeTreeSync(info.templateGitRoot);
          removeTreeSync(world);
        })();
      }
      return closing;
    },
  };
  return cloud;
}

// ---------------------------------------------------------------------------------------------------------
// in the page
// ---------------------------------------------------------------------------------------------------------

/** One request a browser context made (`recordRequests`). */
export interface RecordedRequest {
  method: string;
  url: string;
  /** A navigation: a tab's document (`frame: 'main'`) or a frame's (`'sub'`); each redirect hop is one. */
  navigation: boolean;
  /**
   * `main` (a tab's own frame), `sub` (an iframe), null (a service worker's request: no frame). A navigation whose frame
   * does not exist yet — the first navigation of a new tab (`window.open`), redirect hops included — counts as `main`.
   */
  frame: 'main' | 'sub' | null;
  /** The page it belongs to (compare with `===`); null when Playwright knows no frame for it (see `frame`). */
  page: unknown;
  resourceType: string;
}

/** What `recordRequests` needs of a Playwright `BrowserContext` (structural: no Playwright import here). */
export interface RequestEventsLike {
  on(event: 'request', listener: (request: RequestLike) => void): unknown;
}
interface RequestLike {
  method(): string;
  url(): string;
  isNavigationRequest(): boolean;
  resourceType(): string;
  frame(): { parentFrame(): unknown; page(): unknown };
}

/**
 * Record every request of a browser context from now on, redirect hops included (Playwright reports each hop as a
 * request of its own), in order. Node-side and event-driven: nothing is polled, so a hop that lasts a moment is never
 * missed (e2e/AGENTS.md rule 5). A spec proves with it what did NOT happen — no navigation to the sign-in, no
 * completion call (spec §13.7 Preview access) — and which way a hand-off went.
 */
export function recordRequests(context: RequestEventsLike): { all(): RecordedRequest[]; navigations(): RecordedRequest[] } {
  const seen: RecordedRequest[] = [];
  context.on('request', (r) => {
    let frame: RecordedRequest['frame'] = null;
    let page: unknown = null;
    try {
      const f = r.frame();
      frame = f.parentFrame() ? 'sub' : 'main';
      page = f.page();
    } catch {
      // no frame: a service worker's request, or the first navigation of a new tab (Playwright creates its frame later)
      if (r.isNavigationRequest()) frame = 'main';
    }
    seen.push({ method: r.method(), url: r.url(), navigation: r.isNavigationRequest(), frame, page, resourceType: r.resourceType() });
  });
  return { all: () => [...seen], navigations: () => seen.filter((r) => r.navigation) };
}

/** A CSP violation as a page reported it (`securitypolicyviolation`) or a console CSP error (`recordCspViolations`). */
export interface CspViolation {
  where: string;
  directive?: string;
  blocked?: string;
  source?: string;
  sample?: string;
  console?: string;
}

/** What `recordCspViolations` needs of a Playwright `BrowserContext` (structural). */
export interface CspContextLike {
  exposeBinding(name: string, callback: (source: { frame: { url(): string } }, v: Omit<CspViolation, 'where'>) => void): Promise<unknown>;
  addInitScript(script: () => void): Promise<unknown>;
  on(event: 'console', listener: (m: { text(): string; page(): { url(): string } | null }) => void): unknown;
}

/**
 * Collect the CSP violations of every page and frame of `context` (before its first page loads): the
 * `securitypolicyviolation` events, reported through a binding, and the console's CSP errors. A cloud spec fails on
 * any (the UI runs under the gateway's policy, spec §13.6; a hand-off hop the UI page's `frame-src` refused would
 * only show as a blank Preview).
 */
export async function recordCspViolations(context: CspContextLike): Promise<CspViolation[]> {
  const violations: CspViolation[] = [];
  await context.exposeBinding('__hlgCspViolation', ({ frame }, v) => {
    violations.push({ where: frame.url(), ...v });
  });
  await context.addInitScript(() => {
    document.addEventListener(
      'securitypolicyviolation',
      (e) => {
        const report = (window as unknown as { __hlgCspViolation?: (v: unknown) => void }).__hlgCspViolation;
        report?.({ directive: e.effectiveDirective || e.violatedDirective, blocked: e.blockedURI, source: `${e.sourceFile}:${e.lineNumber}`, sample: e.sample });
      },
      true,
    );
  });
  context.on('console', (m) => {
    if (/Content.Security.Policy/i.test(m.text())) violations.push({ where: m.page()?.url() ?? '?', console: m.text() });
  });
  return violations;
}

/** One WebSocket close the page saw (`recordWebSocketCloses`). */
export interface WebSocketClose {
  url: string;
  code: number;
}

/**
 * Browser init script (`context.addInitScript(recordWebSocketCloses)` before the page loads): records the close code
 * of every WebSocket the page opens in `window.__hlgWsCloses` — the gateway's 4401 / 4403 / 4503 (spec §13.6), which
 * neither Playwright's `websocket` events nor CDP report. The page's own code is unchanged (a subclass that only
 * listens). Self-contained: Playwright serialises it.
 */
export function recordWebSocketCloses(): void {
  const w = window as unknown as { WebSocket: typeof WebSocket; __hlgWsCloses?: WebSocketClose[] };
  if (w.__hlgWsCloses) return;
  const closes: WebSocketClose[] = [];
  w.__hlgWsCloses = closes;
  const Native = w.WebSocket;
  w.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      this.addEventListener('close', (e) => closes.push({ url: this.url, code: e.code }));
    }
  };
}

/**
 * Browser init script of the cloud fixtures (`context.addInitScript(dismissCloudTutorialInvitation, { origin, key,
 * meta })`): on a project page of the gateway's origin, a first visit counts as "tutorial invitation dismissed" — for
 * the user of that page. In the cloud the tutorial's progress is per user (`<key>@<userId>`, spec §13.6 item 2), and
 * the user is the part before the first dot of the page's storage scope (the gateway-injected `<meta
 * name="halugraph-storage-scope" content="<userId>.<projectId>">`, src/ui/state/storageScope.ts `userOfScope`). The
 * meta is read once the document is parsed (`readystatechange` → interactive), which is before the UI's module
 * scripts run. It never overwrites a stored value (a started tour survives reloads), touches no other page (the
 * landing page, the dashboard and the "Starting…" page have no scope: their storage stays as the test left it) and no
 * other origin (previews). Self-contained: Playwright serialises it.
 */
export function dismissCloudTutorialInvitation(arg: { origin: string; key: string; meta: string }): void {
  try {
    if (location.origin !== arg.origin) return;
  } catch {
    return;
  }
  const apply = () => {
    try {
      const scope = document.querySelector(`meta[name="${arg.meta}"]`)?.getAttribute('content')?.trim() ?? '';
      if (scope === '') return;
      const dot = scope.indexOf('.');
      const key = `${arg.key}@${dot === -1 ? scope : scope.slice(0, dot)}`;
      if (localStorage.getItem(key) === null) localStorage.setItem(key, 'dismissed');
    } catch {
      // storage unavailable (blocked site data): the invitation just shows up
    }
  };
  if (document.readyState !== 'loading') apply();
  else document.addEventListener('readystatechange', apply, { once: true });
}

/**
 * *(chat first)* Like {@link dismissCloudTutorialInvitation}, for the view: the project of the page
 * (`/<login>/<slug>/`) opens in the full editor for its user, as if chosen before. `root`: a project's folder in the
 * workspace, with `{user}` and `{slug}`. Self-contained.
 */
export function rememberCloudFullEditor(arg: { origin: string; key: string; meta: string; root: string }): void {
  try {
    if (location.origin !== arg.origin) return;
  } catch {
    return;
  }
  const apply = () => {
    try {
      const user = (document.querySelector(`meta[name="${arg.meta}"]`)?.getAttribute('content')?.trim() ?? '').split('.')[0];
      const slug = location.pathname.split('/')[2];
      if (!user || !slug) return;
      const key = `${arg.key}@${user}`;
      const root = arg.root.replace('{user}', user).replace('{slug}', slug);
      const stored = JSON.parse(localStorage.getItem(key) ?? '{"v":1,"projects":{}}') as { projects: Record<string, unknown> };
      if (stored.projects[root]) return;
      stored.projects[root] = { view: 'full', shown: [], at: 1 };
      localStorage.setItem(key, JSON.stringify(stored));
    } catch {
      // storage unavailable: the project decides
    }
  };
  if (document.readyState !== 'loading') apply();
  else document.addEventListener('readystatechange', apply, { once: true });
}

/** Adds the fixtures' init scripts to a context. */
async function prepareContext(context: ContextLike, cloud: Cloud, options: { tutorialInvitation: boolean; startView: 'full' | null }): Promise<void> {
  if (!options.tutorialInvitation) await context.addInitScript(...tutorialScriptFor(cloud));
  if (options.startView !== 'full') return;
  const anyUser = 987_654_321;
  const root = cloud.projectDir(anyUser, '{slug}').replace(String(anyUser), '{user}');
  await context.addInitScript(rememberCloudFullEditor, { origin: cloud.origin, key: VIEW_STORAGE_KEY, meta: STORAGE_SCOPE_META, root });
}

/** The init script and its argument for `cloud` (what the fixtures add to every context). */
function tutorialScriptFor(cloud: Cloud): [typeof dismissCloudTutorialInvitation, { origin: string; key: string; meta: string }] {
  return [dismissCloudTutorialInvitation, { origin: cloud.origin, key: TUTORIAL_STORAGE_KEY, meta: STORAGE_SCOPE_META }];
}

// ---------------------------------------------------------------------------------------------------------
// Playwright wiring without a Playwright import: `base.extend<CloudFixtures>(cloudFixtures)`
// ---------------------------------------------------------------------------------------------------------

/** What the fixtures need of a Playwright `BrowserContext` (structural: no Playwright import here). */
interface ContextLike {
  addInitScript(script: (arg: never) => void, arg: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface CloudFixtures<Context = unknown> {
  /** `test.use({ cloudOptions: { users, config, fakeAgents, idleIntervalMs, … } })` (default: alice (admin) and bob). */
  cloudOptions: StartCloudOptions;
  /**
   * Show the first-visit tutorial invitation (default false: every context of the test — `context`, `newContext()` —
   * marks it dismissed for the user of each project page, `<key>@<userId>`). A test about the invitation or the tour
   * in the cloud opts in with `test.use({ tutorialInvitation: true })`.
   */
  tutorialInvitation: boolean;
  /** *(chat first)* `full` (default): projects open in the full editor; `null`: what the app decides (a new one: the chat). */
  startView: 'full' | null;
  /** The test's own cloud, closed after the test (after its browser contexts). */
  cloud: Cloud;
  /**
   * Another browser context (another person at another browser): `browser.newContext(options)` with the fixtures'
   * init scripts (the tutorial invitation as for `context`), closed before the gateway stops. Spec files that use it
   * extend with `CloudFixtures<BrowserContext>` for its type.
   */
  newContext: (options?: Record<string, unknown>) => Promise<Context>;
}

interface TestInfoLike {
  file: string;
  line: number;
  title: string;
  status?: string;
  expectedStatus: string;
  attach(name: string, options: { body: string; contentType: string }): Promise<void>;
}

export const cloudFixtures = {
  cloudOptions: [{} as StartCloudOptions, { option: true }] as [StartCloudOptions, { option: true }],
  tutorialInvitation: [false, { option: true }] as [boolean, { option: true }],
  startView: ['full', { option: true }] as ['full' | null, { option: true }],
  cloud: async ({ cloudOptions }: { cloudOptions: StartCloudOptions }, use: (c: Cloud) => Promise<void>, testInfo: TestInfoLike) => {
    const label = `${testInfo.file.split(/[\\/]/).pop()}:${testInfo.line} › ${testInfo.title}`;
    const cloud = await startCloud({ label, ...cloudOptions });
    try {
      await use(cloud);
    } finally {
      if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach('gateway output', { body: cloud.output(), contentType: 'text/plain' }).catch(() => undefined);
      await cloud.close();
    }
  },
  // Depending on `cloud` closes the test's browser context (its pages and their sockets) before the gateway stops
  // (Playwright reads the dependency from the parameter names).
  context: async <C>({ context, cloud, tutorialInvitation, startView }: { context: C; cloud: Cloud; tutorialInvitation: boolean; startView: 'full' | null }, use: (c: C) => Promise<void>) => {
    await prepareContext(context as unknown as ContextLike, cloud, { tutorialInvitation, startView });
    await use(context);
  },
  newContext: async <C>(
    { browser, cloud, tutorialInvitation, startView }: { browser: { newContext(options?: Record<string, unknown>): Promise<C> }; cloud: Cloud; tutorialInvitation: boolean; startView: 'full' | null },
    use: (make: (options?: Record<string, unknown>) => Promise<C>) => Promise<void>,
  ) => {
    const made: C[] = [];
    try {
      await use(async (options) => {
        const context = await browser.newContext(options);
        made.push(context);
        await prepareContext(context as unknown as ContextLike, cloud, { tutorialInvitation, startView });
        return context;
      });
    } finally {
      for (const c of made) await (c as unknown as ContextLike).close().catch(() => undefined);
    }
  },
};

// ---------------------------------------------------------------------------------------------------------
// the gateway process: node --import parent-watch --import tsx e2e/cloud.ts serve <spec.json>
// ---------------------------------------------------------------------------------------------------------

async function serve(specFile: string): Promise<void> {
  // stop handlers first: a stop asked for while starting (the runner died, parent-watch.mjs) runs once started
  let stopRequested = false;
  let stop: (() => void) | null = null;
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(s, () => {
      stopRequested = true;
      stop?.();
    });
  }
  // the log goes out only after the ready lines: a log line must never look like "listening on <url>" first
  const early: string[] = [];
  let ready = false;
  const log = (l: string) => {
    if (ready) console.log(`gateway: ${l}`);
    else early.push(`gateway: ${l}`);
  };
  const spec = JSON.parse(readFileSync(specFile, 'utf8')) as ServeSpec;
  const { startCloudHarness, harnessAiModels } = await import('../src/cloud/testing/harness');
  let harness: CloudHarness<FakeGithub | null>;
  try {
    const common = {
      users: spec.users,
      admins: spec.admins,
      aclYaml: spec.aclYaml,
      installations: spec.installations,
      config: spec.config,
      uiDir: spec.uiDir,
      dashboardDir: spec.dashboardDir,
      ...(spec.idleIntervalMs !== undefined ? { idleIntervalMs: spec.idleIntervalMs } : {}),
      ...(spec.clockFile !== undefined ? { clock: { now: () => Date.now() + Number(readFileSync(spec.clockFile!, 'utf8')) } } : {}),
      ...(spec.templates !== undefined ? { templates: spec.templates } : {}),
      ...(spec.previewSameSite !== undefined ? { previewSameSite: spec.previewSameSite } : {}),
      ...(spec.downloadsDir !== undefined ? { downloadsDir: spec.downloadsDir } : {}),
      ...(spec.aiModels ? { ai: harnessAiModels(spec.ai) } : spec.ai !== undefined ? { ai: spec.ai } : {}),
      log,
    };
    // (two calls: the harness's type says whether there is a fake GitHub)
    harness = spec.auth === 'password' ? await startCloudHarness({ ...common, auth: 'password' }) : await startCloudHarness(common);
  } catch (e) {
    for (const l of early) console.error(l);
    console.error(`halugraph-cloud e2e: the gateway did not start: ${(e as Error).stack ?? String(e)}`);
    process.exit(1);
  }
  const h = harness;
  // (halugraph AI) the harness's fake Gemini, reachable from the test process through a control port on 127.0.0.1
  const fakes = (h as unknown as { ai?: { gemini?: FakeGemini; local?: FakeLocalModel | null } | null }).ai;
  const gemini = fakes?.gemini ?? null;
  let aiControl: { server: http.Server; info: NonNullable<ServeInfo['aiControl']> } | null = null;
  if (gemini) {
    try {
      aiControl = await startGeminiControl(gemini, fakes?.local ?? null);
    } catch (e) {
      console.error(`halugraph-cloud e2e: the fake Gemini's control port did not start: ${(e as Error).message}`);
      await h.close().catch(() => undefined);
      process.exit(1);
    }
  }
  // the harness's own temp folder (fake GitHub repositories, its git home): gone however this process ends
  const ownTemp = [dirname(h.gitRoot), ...(h.templateGit ? [h.templateGit.root] : [])];
  process.on('exit', () => {
    for (const dir of ownTemp) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort; the test side removes it too
      }
    }
  });
  let stopping = false;
  stop = () => {
    if (stopping) return;
    stopping = true;
    aiControl?.server.close();
    aiControl?.server.closeAllConnections();
    h.close()
      .catch((e) => console.error(`halugraph-cloud e2e: stopping failed: ${(e as Error).message}`))
      .finally(() => process.exit(0));
  };
  const info: ServeInfo = {
    url: h.url,
    port: h.port,
    githubUrl: h.github?.url ?? '',
    gitRoot: h.gitRoot,
    dataDir: h.dataDir,
    aclPath: h.aclPath,
    threadpoolSize: process.env.UV_THREADPOOL_SIZE || null,
    templateGitUrl: h.templateGit?.url ?? null,
    templateGitRoot: h.templateGit?.root ?? null,
    previewDomain: h.config.previewDomain,
    publishDomain: h.config.publish?.domain ?? null,
    aiControl: aiControl?.info ?? null,
  };
  console.log(`${READY_PREFIX}${JSON.stringify(info)}`);
  console.log(`halugraph-cloud e2e: listening on ${h.url}/`);
  ready = true;
  for (const l of early) console.log(l);
  if (stopRequested) stop();
}

/**
 * *(halugraph AI)* The control port of the harness's fake Gemini (gateway process side): 127.0.0.1, an ephemeral port,
 * every request with the random token in `x-hlg-e2e-control` (else 403). `GET /` → `{queued}`; `GET /requests` → the
 * requests without raw bytes; `POST /script` / `POST /script-count` (JSON, ≤ 4 MiB) → the fake's `script` /
 * `scriptCount`, 204. *(the local model)* `GET /local/requests`, `POST /local/script`, `POST /local/state` `{state}`: the fake model server's.
 */
export async function startGeminiControl(gemini: FakeGemini, local: FakeLocalModel | null = null): Promise<{ server: http.Server; info: NonNullable<ServeInfo['aiControl']> }> {
  const token = randomBytes(24).toString('base64url');
  const answer = (res: http.ServerResponse, status: number, body?: unknown) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  };
  const server = http.createServer((req, res) => {
    if (req.headers[AI_CONTROL_HEADER] !== token) return answer(res, 403, { error: 'no control token' });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 4 * 1024 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const path = (req.url ?? '/').split('?')[0];
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
        if (req.method === 'GET' && path === '/') return answer(res, 200, { queued: gemini.queued() });
        if (req.method === 'GET' && path === '/requests') return answer(res, 200, gemini.requests.map(({ raw: _raw, at: _at, sentAt: _sentAt, ...rest }) => rest));
        if (req.method === 'POST' && path === '/script') return (gemini.script(body), answer(res, 204));
        if (req.method === 'POST' && path === '/script-count') return (gemini.scriptCount(body), answer(res, 204));
        if (local && req.method === 'GET' && path === '/local/requests') return answer(res, 200, local.requests.map(({ raw: _raw, ...rest }) => rest));
        if (local && req.method === 'POST' && path === '/local/script') return (local.script(body), answer(res, 204));
        if (local && req.method === 'POST' && path === '/local/state') {
          local.ready = body.state === 'starting' ? 'loading' : 'ready';
          return void local.power(body.state !== 'off').then(() => answer(res, 204), (e: Error) => answer(res, 500, { error: e.message }));
        }
        answer(res, 404, { error: `no route ${req.method} ${path}` });
      } catch (e) {
        answer(res, 400, { error: (e as Error).message });
      }
    });
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => done());
  });
  server.unref();
  const port = (server.address() as { port: number }).port;
  return { server, info: { url: `http://127.0.0.1:${port}`, token, geminiUrl: gemini.url, defaultText: gemini.defaultText, local: local !== null } };
}

if (process.argv[2] === 'serve' && process.argv[1] && resolve(process.argv[1]) === SELF) {
  serve(process.argv[3]).catch((e) => {
    console.error(`halugraph-cloud e2e: ${(e as Error).stack ?? String(e)}`);
    process.exit(1);
  });
}
