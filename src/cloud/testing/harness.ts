/**
 * The in-process cloud harness (spec §13.11 "Gateway in process", `halugraph-cloud dev`): a fake GitHub (with
 * smart HTTP git through `createFakeGitHttp` and a test GitHub App key pair), a temporary data dir, an ACL file,
 * and a gateway with the `process` backend on `http://hlg.localhost:<port>` (previews on
 * `http://<id>.hlgpv.localhost:<port>`, a different site, like production). Everything binds 127.0.0.1; requests
 * from node connect to 127.0.0.1 and send the public Host header, so nothing depends on how `*.localhost` resolves.
 *
 * Helpers: `signIn(login)` runs the real login (gateway → fake GitHub `?login=` → callback) and returns a session
 * that sends requests as that user (exact Origin, JSON, Fetch Metadata for mutating calls); `request` sends raw
 * ones; `writeAcl` rewrites the ACL file; `seedRepo` puts a commit into a bare repository of the fake GitHub.
 *
 * `auth: 'password'` (spec §13.3 Password sign-in): no fake GitHub at all (`github` is null, the configuration's
 * `github:` block is the inert one, the secrets hold only the session key, wsd has no GitHub App); the ACL is a
 * password file (`passwordAclYaml`: each user's `password` hashed with scrypt at N = 2^14, the cheapest cost the ACL
 * accepts — tests sign in often; a user without one gets an entry without a hash, which never signs in), and
 * `signIn(login, password?)` goes the way the dashboard's sign-in screen does: `GET /_/auth/login` → 302
 * `/_/signin?return=…` → `POST /_/auth/password` (JSON, exact Origin) → the session cookie; `tryPassword` sends one
 * attempt and returns the raw answer. `seedRepo` / `gitRoot` still make bare repositories in the harness's folder —
 * the targets a workspace pushes to with its own git (spec §13.8 password mode).
 *
 * `previewSameSite: true` (spec §13.11): previews on `http://<id>.hlg.localhost:<port>` instead — the same site as the
 * public host, like ornio (`preview_same_site: true`). Preview access (spec §13.7): `previewStart(id, path?)` makes the
 * preview host's start of a hand-off (→ the state cookie and the hand-off URL); `previewAccess(session, id, path?)` walks
 * the whole hand-off as a browser would — start on the preview host, the hand-off on the public host with the session
 * cookie, the callback on the preview host with the state cookie — and returns the access cookie to send to
 * `previewHost(id)`. Both send the Fetch Metadata of a top-level navigation (or of the Preview frame's, `dest: 'iframe'`).
 *
 * Published sites (spec §13.13, §13.11): publishing is on, on `PUBLISH_DOMAIN` (`hlgpub.localhost`, its own site) with
 * `publishing.access: everyone` and the defaults of §13.13 (`config: { publish: null }` turns it off; a test's own
 * `publish` replaces it, smaller limits included); site origins follow the preview port rule:
 * `siteHost(login)` = `<login>.hlgpub.localhost:<port>`, `siteOrigin(login)` = `http://` + that (`siteOriginOf`).
 * `restartGateway()` closes the gateway and starts a new one on the same data folder, port, secrets and wsd — a restart
 * of halugraph-gateway.service: workspaces keep running, in-memory operations are gone, sessions and sites stay. A
 * hostile workspace for the publish pipeline goes through `wrapWsd` (applied once, kept across restarts);
 * `siteSweepIntervalMs` runs the site store's background sweep (orphans, re-attaches, host changes, leftovers) faster.
 * *(featured, spec §13.16)* The apex, the Featured page: `apexHost()` = `hlgpub.localhost:<port>`, `apexOrigin()` = `<A>`
 * (`http://` + that); `featuredSweepIntervalMs`, `featuredGraceMs` and `siteCardConcurrency` reach `startGateway` as
 * given (`harnessGatewayOptions`; the grace counts on the harness's `clock`, so an offset clock passes it at once).
 *
 * `templates` (spec §13.8 New project from a template, §13.11): each `HarnessTemplate` becomes a bare repository
 * `<templateGit.root>/templates/<id>.git` (`seedTemplateRepo`: a halugraph project made by `halugraph init` plus files,
 * plain files, or nothing at the URL) served by an anonymous, read-only smart HTTP server on 127.0.0.1
 * (`startAnonymousGitServer`), and the configuration's `project_templates` lists them in order (`http://` on loopback,
 * as `insecure_dev` allows) — in both `auth` kinds. An explicit `config.projectTemplates` wins (tests of odd URLs).
 *
 * *(OpenCode, spec §11.9, §13.11)* The local wsd gets this process's environment with the OpenCode guards
 * (`withOpencodeGuards`, ./opencodeGuards.ts): no model sign-in (`*_API_KEY`, `OPENCODE_AUTH_CONTENT`) and no OpenCode
 * setting of the developer's, plus `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1` and OpenCode Zen
 * disabled — which it passes on to every workspace (`WORKSPACE_ENV_PASSTHROUGH`), so a real `opencode` in a workspace
 * of a test or of `halugraph-cloud dev` never talks to OpenCode Zen and never updates itself. Read once, at the start.
 * *(plugins)* And with the Claude Code guards (`harnessWsdEnv` = `withAgentGuards`, ./claudeGuards.ts): no
 * `ANTHROPIC_*`, `CLAUDE_*`, `CLAUDECODE`, Bedrock / Vertex variable reaches the wsd — a workspace already gets only an
 * allow list of its environment (`CHILD_ENV_ALLOWLIST` + `WORKSPACE_ENV_PASSTHROUGH`), so this keeps them out should
 * that list ever grow.
 *
 * *(halugraph AI, spec §13.17, §13.11)* `ai: true | Partial<AiConfig>` turns halugraph AI on (`harnessAiConfig`: the
 * defaults of `ai:` with a price from 2000-01-01, so any clock has one): the harness starts the fake Gemini
 * (`startFakeGemini`, its key `FAKE_GEMINI_KEY`, `geminiReply` its default reply) and the broker **in process**
 * (`createAiBroker` with the fake's origin — loopback, never `remoteUpstream` — and a usage store in
 * `<data_dir>/halugraph-ai`), and hands the gateway its `control` as the transport. `h.ai` holds the fake, the state
 * folder, the broker and `restartBroker()` (a restart of halugraph-ai.service on the same state); `close()` closes them
 * after the gateway. **Never a real Gemini key or call**: the harness refuses to start — before anything — when
 * `GEMINI_API_KEY`, `GOOGLE_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY` is set in its environment
 * (`geminiKeyEnvProblem`, src/cloud/dev.ts), with or without `ai`. `ai: harnessAiModels()`: two models, and a strict fake.
 * *(the local model)* With `local` in `ai` (`HARNESS_AI_LOCAL`) also the fake model server (`startFakeLocalModel`) on a socket of its own, asked for its
 * state every second; `h.ai.local` is that fake. **Never a real one**: the broker gets no other path.
 *
 * Test-only (and `halugraph-cloud dev`): never imported by product code.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import type { AiConfig, AiLocalConfig, Clock, CloudConfig, GatewaySecrets, WorkspaceEndpoint, WsdApi } from '../contracts';
import type { AiBrokerProcess } from '../ai/server';
import type { AiUsageStore } from '../ai/usage';
import { geminiKeyEnvProblem } from '../dev';
import { FAKE_GEMINI_KEY, startFakeGemini, type FakeGemini, type FakeGeminiReply } from './fakeGemini';
import { startFakeLocalModel, type FakeLocalModel, type FakeLocalReply } from './fakeLocalModel';
import { hashPassword } from '../auth/passwords';
import { startGateway, type StartGatewayOptions } from '../gateway/server';
import { createGithubApp } from '../wsd/githubApp';
import { createLocalWsd } from '../wsd/local';
import { brandedConfig } from '../brandPack';
import { devReleaseName, INERT_GITHUB, publishConfig } from '../config';
import { siteOriginOf } from '../../shared/cloudNames';
import type { ReleaseKey } from '../../shared/desktop';
import { initProject } from '../../server/init';
import { PREVIEW_CALLBACK_PATH, PREVIEW_COOKIE_DEV, PREVIEW_COOKIE_SECURE, PREVIEW_HANDOFF_PATH, PREVIEW_STATE_COOKIE_DEV, PREVIEW_STATE_COOKIE_SECURE } from '../../shared/cloudApi';
import { createFakeGitHttp, startAnonymousGitServer, type AnonymousGitServer } from './fakeGitHttp';
import { startFakeGithub, type FakeGithub, type FakeInstallation } from './fakeGithub';
import { withAgentGuards } from './claudeGuards';

export interface HarnessUser {
  /** The (fake) GitHub id; ignored with `auth: 'password'` (password users get ids from 2^50 + n at their first sign-in). */
  id: number;
  login: string;
  name?: string;
  /** `auth: 'password'`: the user's password (none: an entry without a hash, which never signs in). */
  password?: string;
}

/** A file of a template repository: its text, or a symbolic link. */
export type HarnessTemplateFile = string | { symlink: string };

/** A template repository the harness serves (anonymous, read-only smart HTTP on loopback; spec §13.8, §13.11). */
export interface HarnessTemplate {
  id: string;
  title: string;
  description: string;
  /**
   * What the served repository holds (default {kind: 'project'}):
   * - project: `halugraph init` (name / description given, else the title / description) committed, then `files` in
   *   a second commit;
   * - files: only `files`, one commit (no .hlg unless given);
   * - missing: no repository at the URL (404).
   * A file value `{ symlink: target }` makes a symbolic link.
   */
  content?:
    | { kind: 'project'; name?: string; description?: string; files?: Record<string, HarnessTemplateFile> }
    | { kind: 'files'; files: Record<string, HarnessTemplateFile> }
    | { kind: 'missing' };
  /** The served repository's default branch (default 'main'). */
  defaultBranch?: string;
  /** cloud.yaml's `branch` for this template (absent: the default branch); the repository gets it too (same commits). */
  branch?: string;
}

/**
 * Make the bare repository `bareDir` for `t` (its parent folders are created; `missing` makes nothing). git runs with
 * a configuration of its own (a temporary HOME; never the developer's), committing as "Template Maker".
 */
export async function seedTemplateRepo(bareDir: string, t: HarnessTemplate): Promise<void> {
  const content = t.content ?? { kind: 'project' as const };
  if (content.kind === 'missing') return;
  const branch = t.defaultBranch ?? 'main';
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-template-seed-'));
  try {
    const home = path.join(tmp, 'home');
    await fsp.mkdir(home);
    const cfg = path.join(home, '.gitconfig');
    await fsp.writeFile(cfg, `[user]\n\tname = Template Maker\n\temail = maker@example.invalid\n[init]\n\tdefaultBranch = ${branch}\n[core]\n\thooksPath = /dev/null\n`);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()), LC_ALL: 'C' };
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const work = path.join(tmp, 'work');
    const write = async (files: Record<string, HarnessTemplateFile>) => {
      for (const [name, v] of Object.entries(files)) {
        const p = path.join(work, name);
        await fsp.mkdir(path.dirname(p), { recursive: true });
        if (typeof v === 'string') await fsp.writeFile(p, v);
        else await fsp.symlink(v.symlink, p);
      }
    };
    if (content.kind === 'project') {
      await initProject(work, { name: content.name ?? t.title, description: content.description ?? t.description, git: { env } });
      if (content.files && Object.keys(content.files).length > 0) {
        await write(content.files);
        git(work, ['add', '-A']);
        git(work, ['commit', '--quiet', '-m', 'template files']);
      }
    } else {
      await fsp.mkdir(work);
      git(work, ['init', '--quiet', `--initial-branch=${branch}`]);
      await write(content.files);
      git(work, ['add', '-A']);
      git(work, ['commit', '--quiet', '--allow-empty', '-m', 'template files']);
    }
    await fsp.mkdir(path.dirname(bareDir), { recursive: true });
    git(path.dirname(bareDir), ['init', '--bare', '--quiet', `--initial-branch=${branch}`, bareDir]);
    git(work, ['push', '--quiet', bareDir, `HEAD:refs/heads/${branch}`]);
    if (t.branch !== undefined && t.branch !== branch) git(work, ['push', '--quiet', bareDir, `HEAD:refs/heads/${t.branch}`]);
  } finally {
    await removeTree(tmp);
  }
}

/** The scrypt cost of the harness's password hashes: the cheapest the ACL accepts (spec §13.3: N 2^14 … 2^20). */
export const HARNESS_PASSWORD_N = 2 ** 14;

export interface CloudHarnessOptions {
  users: HarnessUser[];
  /** How users sign in (spec §13.3): `github` (default; the fake GitHub) or `password` (no GitHub at all). */
  auth?: 'github' | 'password';
  /** Logins with `role: admin` (pinned by id in the ACL). */
  admins?: string[];
  /** Overrides of the generated configuration (top-level keys replace; nested objects are merged one level). */
  config?: Partial<CloudConfig>;
  uiDir?: string;
  dashboardDir?: string;
  /** App installations on the fake GitHub; each repository gets a bare repository on its smart HTTP. */
  installations?: FakeInstallation[];
  /** ACL entries beyond the plain users (e.g. limit overrides); default: every user, admins pinned by id. */
  aclYaml?: string;
  clock?: Clock;
  log?: (line: string) => void;
  /** Wraps the process backend's wsd (tests: fake usage numbers, a hostile workspace endpoint …). */
  wrapWsd?: (wsd: WsdApi) => WsdApi;
  /** The workspace manager's idle loop (default 60 s): e2e's idle test runs it every second (startGateway). */
  idleIntervalMs?: number;
  /** The workspace manager's separate usage poll (default none). */
  usageIntervalMs?: number;
  /** *(spec §13.13)* The site store's background sweep (default 60 s): orphans, re-attaches, host changes, leftovers. */
  siteSweepIntervalMs?: number;
  /**
   * *(featured, spec §13.16)* The featured sweep's interval (default 60 s), its unpin grace (default
   * `FEATURED_UNPIN_GRACE_MS`, 10 minutes of the harness's clock) and the card extractions at once (default 4).
   */
  featuredSweepIntervalMs?: number;
  featuredGraceMs?: number;
  siteCardConcurrency?: number;
  /** Template repositories to serve and list in `project_templates` (spec §13.8), in this order. */
  templates?: HarnessTemplate[];
  /**
   * Previews on `<id>.hlg.localhost:<port>`, the same site as the public host (`preview_same_site: true`, like ornio);
   * default false: `<id>.hlgpv.localhost:<port>`, a separate site (spec §13.7, §13.11).
   */
  previewSameSite?: boolean;
  /**
   * *(spec §13.14)* The gateway's `ogDir`: the link-preview pictures (`editor.png`, `editor@2x.png`); `halugraph-cloud
   * dev --og-dir`. Absent: the gateway's default (none from the sources); null: none.
   */
  ogDir?: string | null;
  /**
   * *(installers, spec §13.14 Downloads)* The gateway's `downloadsDir` (`halugraph-cloud dev --downloads-dir`, the cloud
   * e2e). Absent: the gateway's default (none from the sources); null: none.
   */
  downloadsDir?: string | null;
  /** *(installers)* The keys the downloads may be signed by (default: the gateway's — `HALUGRAPH_UPDATE_KEYS` counts here). */
  downloadKeys?: readonly ReleaseKey[];
  /**
   * *(halugraph AI, spec §13.17)* halugraph AI on: `true` for the harness's defaults (`harnessAiConfig`), or what to
   * change of them; `harnessAiModels()` for two models. The fake Gemini and the broker run in process (module header); absent: off, no `ai:`.
   */
  ai?: true | Partial<AiConfig>;
  /** Over what the workspaces inherit of this process's environment (only `WORKSPACE_ENV_PASSTHROUGH` and PATH arrive): the fake agents. */
  workspaceEnv?: Record<string, string>;
  /** *(halugraph AI)* The fake Gemini's default reply (default: its own three chunks). */
  geminiReply?: FakeGeminiReply;
  /** *(the local model)* The fake model server's default reply (default: its own three chunks). */
  localReply?: FakeLocalReply;
}

/** *(halugraph AI)* The harness's halugraph AI (`ai` given), else null. */
export interface HarnessAi {
  /** The fake Gemini: the broker's only upstream. */
  gemini: FakeGemini;
  /** *(the local model)* The fake model server (`power(false)`: the computer is off); null without `ai.local`. */
  local: FakeLocalModel | null;
  /** The broker's state folder, `<data_dir>/halugraph-ai`. */
  stateDir: string;
  /** The broker in process; a new one after `restartBroker()`. */
  readonly broker: AiBrokerProcess;
  /** Close the broker and its usage store and open them again on the same state (a restart of halugraph-ai.service). */
  restartBroker(): Promise<void>;
}

/**
 * *(halugraph AI, spec §13.17)* The harness's `ai:` (`ai:`'s defaults: everyone, $5 / $15, gemini-3.8-flash,
 * thinking medium, 2026's price — from 2000-01-01, so a test's clock always has one) with `over` applied.
 */
export function harnessAiConfig(over: true | Partial<AiConfig> = true): AiConfig {
  const base: AiConfig = {
    access: 'everyone',
    dailyBudgetMicroUsd: 5_000_000,
    totalBudgetMicroUsd: 15_000_000,
    model: 'gemini-3.8-flash',
    thinking: 'medium',
    // the broker in process reaches the fake Gemini on 127.0.0.1 (its upstream is given explicitly)
    upstreamIp: 'ipv4',
    prices: [{ model: 'gemini-3.8-flash', from: '2000-01-01', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 }],
    maxOutputTokens: 32_000,
    contextTokens: 1_048_576,
    maxRequestBytes: 50 * 1024 * 1024,
    concurrencyPerUser: 4,
    concurrencyTotal: 12,
  };
  return over === true ? base : { ...base, ...over };
}

/** *(the local model, spec §13.17)* An `ai.local` for the harness: `ai: harnessAiModels({ local: HARNESS_AI_LOCAL })`. */
export const HARNESS_AI_LOCAL: Readonly<AiLocalConfig> = Object.freeze({ model: 'test-35b', name: 'Test 35B', contextTokens: 524_288 });

/** The two models of `harnessAiModels`, the default first. */
export const HARNESS_AI_MODELS = Object.freeze(['gemini-helium', 'gemini-4-carbon'] as const);

/**
 * *(halugraph AI, spec §13.17)* `harnessAiConfig` with a list of two models, Gemini Helium (the default) and Gemini 4 Carbon
 * at their prices of 2026, from 2000-01-01. With a list the harness's fake Gemini serves each of them and is `strict`.
 */
export function harnessAiModels(over: true | Partial<AiConfig> = true): AiConfig {
  const [helium, carbon] = HARNESS_AI_MODELS;
  return {
    ...harnessAiConfig(over),
    model: helium,
    thinking: 'medium',
    models: [
      { model: helium, thinking: 'medium' },
      { model: carbon, thinking: 'medium', note: 'strongest reasoning' },
    ],
    prices: [
      { model: carbon, from: '2000-01-01', inputPico: 4_000_000, outputPico: 20_000_000, cachedInputPico: 200_000, audioInputPico: 4_000_000 },
      { model: helium, from: '2000-01-01', inputPico: 1_500_000, outputPico: 7_500_000, cachedInputPico: 75_000, audioInputPico: 1_500_000 },
    ],
    ...(over === true ? {} : over),
  };
}

export interface HarnessResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json(): any;
}

export interface RequestOptions {
  method?: string;
  /** Path with query, e.g. "/_/api/me". */
  path: string;
  /** Host header (default the public host); use `previewHost(id)` for previews. */
  host?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Cookie header value. */
  cookie?: string;
}

export interface HarnessSession {
  login: string;
  /** "name=value" of the session cookie. */
  cookie: string;
  request(o: Omit<RequestOptions, 'cookie'>): Promise<HarnessResponse>;
  get(p: string, headers?: Record<string, string>): Promise<HarnessResponse>;
  /** Where the sign-in sent the browser (the callback's Location, or `POST /_/auth/password`'s `redirect`). */
  redirect: string;
  /** A mutating JSON request with the exact Origin and same-origin Fetch Metadata. */
  post(p: string, body?: unknown, headers?: Record<string, string>): Promise<HarnessResponse>;
  put(p: string, body?: unknown, headers?: Record<string, string>): Promise<HarnessResponse>;
  del(p: string, body?: unknown, headers?: Record<string, string>): Promise<HarnessResponse>;
}

/** `previewStart`: the preview host's start of a hand-off (spec §13.7 Preview access). */
export interface HarnessPreviewStart {
  /** "name=value" of the state cookie it set (`hlg_preview_state` over http). */
  stateCookie: string;
  /** The hand-off on the public host, absolute: `<url>/_/preview-handoff?id=…&h=…&r=…`. */
  handoffUrl: string;
  /** The start's answer (a 302). */
  response: HarnessResponse;
}

/** `previewAccess`: a whole hand-off (spec §13.7 Preview access). */
export interface HarnessPreviewAccess {
  /** "name=value" of the access cookie (`hlg_preview` over http): send it as `cookie` to `previewHost(id)`. */
  cookie: string;
  /** "name=value" of the done marker that replaced the state cookie, or null when the callback set none. */
  doneMarker: string | null;
  /** Where the callback sent the browser: `r`, path-absolute on the preview host. */
  location: string;
  /** The three answers in order: the start (302), the hand-off (302), the callback (302). */
  hops: HarnessResponse[];
}

/** How a hand-off walk navigates: a top-level tab (`document`, default) or the Preview frame (`iframe`). */
export interface HarnessPreviewWalk {
  dest?: 'document' | 'iframe';
}

type Gateway = Awaited<ReturnType<typeof startGateway>>;

export interface CloudHarness<G extends FakeGithub | null = FakeGithub> {
  /** "http://hlg.localhost:<port>" (no trailing slash). */
  url: string;
  port: number;
  /** "hlg.localhost:<port>" */
  host: string;
  config: CloudConfig;
  gateway: Gateway;
  /** The fake GitHub; null with `auth: 'password'` (there is none). */
  github: G;
  dataDir: string;
  aclPath: string;
  /** Root of the fake GitHub's bare repositories (`<root>/<owner>/<repo>.git`). */
  gitRoot: string;
  /** Environment for git commands of a test (clean global configuration). */
  gitEnv: NodeJS.ProcessEnv;
  /** "<id>.hlgpv.localhost:<port>", or "<id>.hlg.localhost:<port>" with `previewSameSite`. */
  previewHost(previewId: string): string;
  /**
   * *(spec §13.13)* `login`'s published-site host, "<login>.hlgpub.localhost:<port>" (lower case; the preview port rule).
   * Throws while publishing is off (`config.publish: null`).
   */
  siteHost(login: string): string;
  /** *(spec §13.13)* "http://" + `siteHost(login)`: `siteOriginOf` of the configuration. Throws while publishing is off. */
  siteOrigin(login: string): string;
  /**
   * *(featured, spec §13.16)* The publish domain itself, the apex: "hlgpub.localhost:<port>" (the preview port rule).
   * Throws while publishing is off.
   */
  apexHost(): string;
  /** *(featured, spec §13.16)* `<A>`, "http://" + `apexHost()`: where the Featured page is. Throws while publishing is off. */
  apexOrigin(): string;
  /**
   * *(spec §13.13 Restarts, §13.11)* Close the gateway and start a new one with the same configuration (data folder,
   * port), secrets, clock, builds and wsd — a restart of halugraph-gateway.service: workspaces keep running, sessions,
   * profiles and published sites stay, in-memory operations are gone. → the new gateway (also `gateway` from now on).
   */
  restartGateway(): Promise<Gateway>;
  /** "http://" + `previewHost(id)`. */
  previewOrigin(previewId: string): string;
  /**
   * The preview host's start of a hand-off for `path` (default `/preview/latest/`), as a navigation without a cookie
   * (spec §13.7 Preview access) → the state cookie and the hand-off URL. Throws unless it is a 302 to the hand-off that
   * sets a state cookie.
   */
  previewStart(previewId: string, path?: string, o?: HarnessPreviewWalk): Promise<HarnessPreviewStart>;
  /**
   * The whole hand-off as `session`'s browser walks it: start → hand-off (with the session cookie) → callback (with the
   * state cookie) → the access cookie. Throws with the status of the hop that did not answer as expected (another
   * user's preview: the hand-off's 404).
   */
  previewAccess(session: HarnessSession, previewId: string, path?: string, o?: HarnessPreviewWalk): Promise<HarnessPreviewAccess>;
  request(o: RequestOptions): Promise<HarnessResponse>;
  /** The real sign-in (GitHub: through the fake GitHub; password: the user's password unless `password` is given). */
  signIn(login: string, password?: string): Promise<HarnessSession>;
  /** `auth: 'password'`: one `POST /_/auth/password` as the sign-in screen sends it → the raw answer. */
  tryPassword(login: string, password: string, o?: { return?: string; ip?: string }): Promise<HarnessResponse>;
  writeAcl(yaml: string): Promise<void>;
  /** Commit `files` on `branch` into the bare repository `owner/repo` (created when missing) → the commit sha. */
  seedRepo(fullName: string, files: Record<string, string>, branch?: string): Promise<string>;
  /** The templates' git server (`<url>/templates/<id>.git`, anonymous, read-only) and its folder; null without `templates`. */
  templateGit: { url: string; root: string } | null;
  /** *(halugraph AI)* The fake Gemini and the broker in process; null without `ai`. */
  ai: HarnessAi | null;
  close(): Promise<void>;
}

const PREVIEW_DOMAIN = 'hlgpv.localhost';
/** *(spec §13.13)* The harness's publish domain: a site of its own, apart from `hlg.localhost` and its previews. */
export const PUBLISH_DOMAIN = 'hlgpub.localhost';
/** `previewSameSite`: previews under the public host itself (`<id>.hlg.localhost`), the same site, like ornio. */
const SAME_SITE_PREVIEW_DOMAIN = 'hlg.localhost';
/** Where a hand-off walk lands when the test names no path. */
const DEFAULT_PREVIEW_PATH = '/preview/latest/';

/** The options of `startGateway` the harness passes through as given (absent: the gateway's defaults). */
type HarnessGatewayOptions = Pick<
  StartGatewayOptions,
  'ogDir' | 'downloadsDir' | 'downloadKeys' | 'idleIntervalMs' | 'usageIntervalMs' | 'siteSweepIntervalMs' | 'featuredSweepIntervalMs' | 'featuredGraceMs' | 'siteCardConcurrency'
>;

/**
 * What `startGateway` gets of the harness's options, exactly as given — an absent one stays absent, so the gateway's
 * default applies (*(featured)* the featured sweep every 60 s, the 10-minute grace, 4 card extractions at once).
 * `restartGateway` starts the next gateway with the same.
 */
export function harnessGatewayOptions(o: CloudHarnessOptions): HarnessGatewayOptions {
  const out: HarnessGatewayOptions = {};
  const keys = ['ogDir', 'downloadsDir', 'downloadKeys', 'idleIntervalMs', 'usageIntervalMs', 'siteSweepIntervalMs', 'featuredSweepIntervalMs', 'featuredGraceMs', 'siteCardConcurrency'] as const satisfies readonly (keyof HarnessGatewayOptions & keyof CloudHarnessOptions)[];
  for (const k of keys) if (o[k] !== undefined) (out as Record<string, unknown>)[k] = o[k];
  return out;
}

/** A free TCP port on 127.0.0.1 (the gateway then listens on it; retried on EADDRINUSE). */
/** *(plugins)* The local wsd's environment: `base` through both agent guards (module header). */
export function harnessWsdEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withAgentGuards(base);
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/**
 * *(spec §13.11, §13.13)* A `wrapWsd` for a hostile or scripted workspace: every user's workspace is the test's own
 * server at `endpoint` — one that speaks the supervisor's control API (`x-halugraph-workspace-key` = `endpoint.key`):
 * a lying `site-archive`, a refusal whose `error` says "Sign in again at …", a drip — instead of a real one.
 * `ensureWorkspace` answers it (with the version asked for) and marks the user running, `stopWorkspace` / `stopAll`
 * mark them stopped, `status` lists the running users, `usage` is unknown; the real wsd does the rest (and `close`).
 * The harness applies it once, so the running users stay across `restartGateway()`, as real workspaces do.
 */
export function wsdToEndpoint(endpoint: { host: string; port: number; key: string; startedAt?: string }): (wsd: WsdApi) => WsdApi {
  return (wsd) => {
    const running = new Map<number, { seq: number; version: string }>();
    const at = (version: string): WorkspaceEndpoint => ({ host: endpoint.host, port: endpoint.port, key: endpoint.key, startedAt: endpoint.startedAt ?? '2026-10-01T10:00:00.000Z', version });
    return {
      ...wsd,
      ensureWorkspace: async (r) => {
        running.set(r.user, { seq: r.seq, version: r.version });
        return at(r.version);
      },
      stopWorkspace: async (user) => {
        running.delete(user);
      },
      stopAll: async () => {
        running.clear();
      },
      status: async () => [...running].map(([user, w]) => ({ user, seq: w.seq, endpoint: at(w.version) })),
      usage: async () => null,
      close: () => wsd.close(),
    };
  };
}

/** The ACL of `auth: 'password'` (spec §13.3): `login`, the scrypt hash of each user's password, admins marked. */
export async function passwordAclYaml(users: HarnessUser[], admins: string[]): Promise<string> {
  const lines = ['version: 1', 'users:'];
  for (const u of users) {
    lines.push(`  - login: ${u.login}`);
    if (u.password !== undefined) lines.push(`    password: ${await hashPassword(u.password, { n: HARNESS_PASSWORD_N })}`);
    if (admins.includes(u.login)) lines.push('    role: admin');
  }
  if (users.length === 0) lines[1] = 'users: []';
  return lines.join('\n') + '\n';
}

export function defaultAclYaml(users: HarnessUser[], admins: string[]): string {
  const lines = ['version: 1', 'users:'];
  for (const u of users) {
    lines.push(`  - github: ${u.login}`, `    id: ${u.id}`);
    if (admins.includes(u.login)) lines.push('    role: admin');
  }
  if (users.length === 0) lines[1] = 'users: []';
  return lines.join('\n') + '\n';
}

function merge<T extends object>(base: T, over: Partial<T> | undefined): T {
  if (!over) return base;
  const out = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && b !== null && typeof b === 'object' && !Array.isArray(b) ? { ...(b as object), ...(v as object) } : v;
  }
  return out as T;
}

export function harnessConfig(o: { port: number; dataDir: string; aclPath: string; githubUrl: string; overrides?: Partial<CloudConfig>; previewSameSite?: boolean }): CloudConfig {
  const sameSite = o.previewSameSite === true;
  const base: CloudConfig = {
    publicUrl: `http://hlg.localhost:${o.port}`,
    previewDomain: sameSite ? SAME_SITE_PREVIEW_DOMAIN : PREVIEW_DOMAIN,
    previewSameSite: sameSite,
    previewPort: o.port,
    listen: { kind: 'tcp', host: '127.0.0.1', port: o.port },
    dataDir: o.dataDir,
    aclPath: o.aclPath,
    insecureDev: true,
    auth: 'github',
    github: { appId: 4242, appSlug: 'halugraph-dev', clientId: 'Iv1.harness', apiUrl: o.githubUrl, webUrl: o.githubUrl, gitUrl: o.githubUrl },
    backend: 'process',
    docker: {
      runtime: 'runc',
      subnetPool: '10.213.0.0/16',
      dns: ['1.1.1.1', '9.9.9.9'],
      slice: 'halugraph-ws.slice',
      uidBase: 2000000,
      codexSandbox: 'none',
      wsdSocket: path.join(o.dataDir, 'wsd.sock'),
    },
    store: { images: path.join(o.dataDir, 'images'), mounts: path.join(o.dataDir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 0 },
    firewall: { extraBlocked: [] },
    limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
    capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 0, maxConcurrentJobs: 2 },
    idle: { stopAfterMin: 30, unattendedMaxH: 8 },
    sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
    // published sites (spec §13.13): on, for every allowed user (the gateway's disk minimum is 0 above)
    publish: publishConfig(PUBLISH_DOMAIN, { access: 'everyone' }),
    // the release name from the sources (spec §13.9): what the gateway labels, starts and serves
    version: devReleaseName(),
  };
  // a `publish` override replaces the whole publishing configuration (its limits belong together); null turns it off
  const merged = merge(base, o.overrides);
  return { ...merged, publish: o.overrides?.publish === undefined ? base.publish : o.overrides.publish };
}

function parseSetCookies(h: http.IncomingHttpHeaders): Map<string, string> {
  const jar = new Map<string, string>();
  for (const line of h['set-cookie'] ?? []) {
    const first = line.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return jar;
}

/** "name=value" of the first of `names` that `h` sets to a non-empty value (a deletion is not a cookie), else null. */
function setCookieOf(h: http.IncomingHttpHeaders, names: readonly string[]): string | null {
  const jar = parseSetCookies(h);
  for (const name of names) {
    const v = jar.get(name);
    if (v !== undefined && v !== '') return `${name}=${v}`;
  }
  return null;
}

/** One HTTP request to 127.0.0.1:<port> with an explicit Host header. */
export function rawRequest(port: number, host: string, o: RequestOptions): Promise<HarnessResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host, ...(o.headers ?? {}) };
    if (o.cookie) headers.cookie = o.cookie;
    if (o.body !== undefined) headers['content-length'] = String(Buffer.byteLength(o.body));
    const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json: () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (o.body !== undefined) req.end(o.body);
    else req.end();
  });
}

/**
 * Processes below `pid` (POSIX `ps`), for "nothing is left running" checks; each with its command line.
 * Linux / macOS only (cloud mode is Linux-only, spec §13).
 */
export function descendantProcesses(pid: number = process.pid): { pid: number; ppid: number; args: string }[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' });
  const rows = out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
  const below = new Set<number>([pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!below.has(r.pid) && below.has(r.ppid)) {
        below.add(r.pid);
        grew = true;
      }
    }
  }
  return rows.filter((r) => r.pid !== pid && below.has(r.pid) && !/\bps -A -o\b/.test(r.args));
}

async function removeTree(dir: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// (the GitHub signature is the last one: `ReturnType<typeof startCloudHarness>` is the harness with a fake GitHub)
export function startCloudHarness(o: CloudHarnessOptions & { auth: 'password' }): Promise<CloudHarness<null>>;
export function startCloudHarness(o: CloudHarnessOptions & { auth: 'github' | 'password' }): Promise<CloudHarness<FakeGithub | null>>;
export function startCloudHarness(o: CloudHarnessOptions & { auth?: 'github' }): Promise<CloudHarness>;
export async function startCloudHarness(o: CloudHarnessOptions): Promise<CloudHarness<FakeGithub | null>> {
  // (halugraph AI) never a real Gemini key anywhere near a test (spec §13.17): refused before anything starts
  const keyProblem = geminiKeyEnvProblem(process.env);
  if (keyProblem) throw new Error(`the cloud harness does not start: ${keyProblem}`);
  const log = o.log ?? (() => {});
  const passwordMode = o.auth === 'password';
  const ownTemp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg cloud é-'));
  const dataDir = o.config?.dataDir ?? path.join(ownTemp, 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  const aclPath = o.config?.aclPath ?? path.join(ownTemp, 'acl.yaml');
  const gitRoot = path.join(ownTemp, 'github');
  await fsp.mkdir(gitRoot, { recursive: true });
  const gitHome = path.join(ownTemp, 'git-home');
  await fsp.mkdir(gitHome, { recursive: true });
  const gitConfigFile = path.join(gitHome, '.gitconfig');
  await fsp.writeFile(gitConfigFile, '[user]\n\tname = Harness\n\temail = harness@example.invalid\n[init]\n\tdefaultBranch = main\n');
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: gitHome,
    GIT_CONFIG_GLOBAL: gitConfigFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
    LC_ALL: 'C',
  };
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const admins = o.admins ?? [];
  await fsp.writeFile(aclPath, o.aclYaml ?? (passwordMode ? await passwordAclYaml(o.users, admins) : defaultAclYaml(o.users, admins)), { mode: 0o600 });
  const passwords = new Map(o.users.filter((u) => u.password !== undefined).map((u) => [u.login, u.password!]));

  // the test GitHub App: wsd (here the local stand-in) signs JWTs with the private key, the fake GitHub checks them
  // (auth: password has none of it: no fake GitHub, no App, no client secret)
  const appId = o.config?.github?.appId ?? 4242;
  const clientId = o.config?.github?.clientId ?? 'Iv1.harness';
  let appPrivatePem = '';
  let clientSecret: string | null = null;
  let gh: FakeGithub | null = null;
  if (!passwordMode) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    appPrivatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const appPublicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    clientSecret = randomBytes(20).toString('hex');
    let github: FakeGithub | null = null;
    const gitHandler = createFakeGitHttp({ root: gitRoot, tokenRepo: (token) => github?.tokenRepo(token) ?? null });
    github = await startFakeGithub({
      users: o.users.map((u) => ({ id: u.id, login: u.login, ...(u.name !== undefined ? { name: u.name } : {}) })),
      clientId,
      clientSecret,
      appId,
      appSlug: o.config?.github?.appSlug ?? 'halugraph-dev',
      appPublicKeyPem: appPublicPem,
      installations: o.installations ?? [],
      gitHandler,
      ...(o.clock ? { clock: o.clock } : {}),
    });
    gh = github;
    for (const inst of o.installations ?? []) {
      for (const r of inst.repos) {
        const bare = path.join(gitRoot, inst.account, `${r.name}.git`);
        await fsp.mkdir(path.dirname(bare), { recursive: true });
        git(path.dirname(bare), ['init', '--bare', '-q', `--initial-branch=${r.defaultBranch ?? 'main'}`, bare]);
      }
    }
  }

  // spec §13.8: the template repositories, served anonymously on loopback
  let templateServer: AnonymousGitServer | null = null;
  let templateRoot: string | null = null;
  if (o.templates && o.templates.length > 0) {
    templateRoot = path.join(ownTemp, 'templates-git');
    for (const t of o.templates) await seedTemplateRepo(path.join(templateRoot, 'templates', `${t.id}.git`), t);
    await fsp.mkdir(templateRoot, { recursive: true });
    templateServer = await startAnonymousGitServer({ root: templateRoot });
  }
  const templatesConfig = (): Partial<CloudConfig> => {
    if (o.config?.projectTemplates !== undefined || !templateServer || !o.templates) return {};
    const url = templateServer.url;
    return { projectTemplates: o.templates.map((t) => ({ id: t.id, title: t.title, description: t.description, repo: `${url}/templates/${t.id}.git`, ...(t.branch !== undefined ? { branch: t.branch } : {}) })) };
  };

  const sessionKey = new Uint8Array(randomBytes(32));
  const secrets: GatewaySecrets = clientSecret !== null ? { githubClientSecret: clientSecret, sessionKey } : { sessionKey };
  const clock: Clock = o.clock ?? { now: () => Date.now() };

  // (halugraph AI, spec §13.17) the fake Gemini now; the broker once the configuration is known (below)
  const aiConfig: AiConfig | null = o.ai ? harnessAiConfig(o.ai) : null;
  const aiOverrides = (): Partial<CloudConfig> => (aiConfig ? { ai: aiConfig } : {});
  const gemini: FakeGemini | null = aiConfig ? await startFakeGemini({ key: FAKE_GEMINI_KEY, model: aiConfig.model, ...(aiConfig.models ? { models: aiConfig.models.map((m) => m.model), strict: true as const } : {}), ...(o.geminiReply ? { defaultReply: o.geminiReply } : {}) }) : null;
  // a folder of its own: a socket's path is at most about 100 bytes, and the data folder may be anywhere
  const localDir = aiConfig?.local ? await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-llm-')) : null;
  const localModel = aiConfig?.local && localDir ? await startFakeLocalModel({ socket: path.join(localDir, 'llm.sock'), model: aiConfig.local.model, ...(o.localReply ? { defaultReply: o.localReply } : {}) }) : null;
  const closeFakes = async () => {
    await gemini?.close();
    await localModel?.close();
    if (localDir) await fsp.rm(localDir, { recursive: true, force: true });
  };
  const aiStateDir = path.join(dataDir, 'halugraph-ai');
  let aiBroker: { broker: AiBrokerProcess; usage: AiUsageStore } | null = null;
  const openAiBroker = async (cfg: CloudConfig): Promise<{ broker: AiBrokerProcess; usage: AiUsageStore }> => {
    const [{ createAiBroker }, { openAiUsage }] = await Promise.all([import('../ai/broker'), import('../ai/usage')]);
    await fsp.mkdir(aiStateDir, { recursive: true, mode: 0o700 });
    const usage = await openAiUsage({ dir: aiStateDir, clock, log, totalBudget: () => cfg.ai?.totalBudgetMicroUsd ?? 0 });
    try {
      // the fake's origin is loopback: no remoteUpstream (createAiBroker refuses anything else without it)
      const broker = await createAiBroker({ config: (await brandedConfig(cfg)).config, key: FAKE_GEMINI_KEY, stateDir: aiStateDir, usage, upstream: { origin: gemini!.url, family: 4 }, ...(localModel ? { localSocket: localModel.socket, localTimeouts: { readyEveryMs: 1000 } } : {}), clock, log, version: cfg.version });
      return { broker, usage };
    } catch (e) {
      await usage.close().catch(() => undefined);
      throw e;
    }
  };
  const closeAiBroker = async () => {
    const b = aiBroker;
    aiBroker = null;
    if (!b) return;
    await b.broker.close().catch(() => undefined);
    await b.usage.close().catch(() => undefined);
  };
  const aiTransport = (line: string): Promise<string> => (aiBroker ? aiBroker.broker.control(line) : Promise.reject(new Error('the halugraph AI broker of the harness is not running')));

  let gateway: Gateway | null = null;
  let config: CloudConfig | null = null;
  let localWsd: ReturnType<typeof createLocalWsd> | null = null;
  /** What the gateway was started with (`restartGateway` starts the next one with the same). */
  let startOptions: Parameters<typeof startGateway>[0] | null = null;
  let lastError: unknown = null;
  const fixedPort = o.config?.listen?.kind === 'tcp' && o.config.listen.port > 0 ? o.config.listen.port : null;
  for (let attempt = 0; attempt < 5 && !gateway; attempt++) {
    const port = fixedPort ?? (await freePort());
    if (gh) {
      config = harnessConfig({ port, dataDir, aclPath, githubUrl: gh.url, overrides: { ...aiOverrides(), ...o.config, ...templatesConfig() }, previewSameSite: o.previewSameSite });
      config.github = { ...config.github, apiUrl: gh.url, webUrl: gh.url, gitUrl: gh.url, appId, clientId };
    } else {
      config = harnessConfig({ port, dataDir, aclPath, githubUrl: INERT_GITHUB.apiUrl, overrides: { ...aiOverrides(), ...o.config, ...templatesConfig(), auth: 'password' }, previewSameSite: o.previewSameSite });
      config.github = { ...INERT_GITHUB };
    }
    const githubApp = gh ? createGithubApp({ appId, privateKeyPem: appPrivatePem, apiUrl: gh.url, clock }) : undefined;
    // the OpenCode guards (spec §11.9) and (plugins) the Claude Code ones: the workspaces inherit them, never a model sign-in of the developer's
    const wsd = createLocalWsd({ config, clock, log, env: { ...harnessWsdEnv(process.env), ...o.workspaceEnv }, ...(githubApp ? { githubApp } : {}) });
    localWsd = wsd;
    try {
      // (halugraph AI) the broker in process, before the gateway (its first sync): once, on the data folder
      if (aiConfig && !aiBroker) aiBroker = await openAiBroker(config);
      startOptions = {
        config,
        secrets,
        clock,
        deps: { wsd: o.wrapWsd ? o.wrapWsd(wsd) : wsd },
        ...(o.uiDir !== undefined ? { uiDir: o.uiDir } : {}),
        ...(o.dashboardDir !== undefined ? { dashboardDir: o.dashboardDir } : {}),
        ...harnessGatewayOptions(o),
        ...(aiConfig ? { aiTransport } : {}),
        log,
      };
      gateway = await startGateway(startOptions);
    } catch (e) {
      lastError = e;
      wsd.close();
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || fixedPort !== null) break;
    }
  }
  if (!gateway || !config || !startOptions) {
    await closeAiBroker();
    await closeFakes();
    await gh?.close();
    await templateServer?.close();
    await removeTree(ownTemp);
    throw lastError instanceof Error ? lastError : new Error('the gateway did not start');
  }
  let gw = gateway;
  const cfg = config;
  const port = gw.port;
  // the next gateway listens where this one did (a configuration with port 0 got its real port from the first start)
  const restartOptions: Parameters<typeof startGateway>[0] = { ...startOptions, config: gw.config };
  const host = `hlg.localhost:${port}`;
  const url = `http://${host}`;

  const request = (r: RequestOptions) => rawRequest(port, r.host ?? host, r);

  /** A session as the browser holds it after a sign-in: requests as that user (exact Origin, JSON, Fetch Metadata). */
  function sessionFor(login: string, cookie: string, redirectTo: string): HarnessSession {
    const send = (method: string, p: string, body: unknown, headers: Record<string, string> = {}) =>
      request({
        method,
        path: p,
        cookie,
        headers: { origin: url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers },
        body: body === undefined ? '{}' : JSON.stringify(body),
      });
    return {
      login,
      cookie,
      redirect: redirectTo,
      request: (r) => request({ ...r, cookie }),
      get: (p, headers = {}) => request({ path: p, cookie, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers } }),
      post: (p, body, headers) => send('POST', p, body, headers),
      put: (p, body, headers) => send('PUT', p, body, headers),
      del: (p, body, headers) => send('DELETE', p, body, headers),
    };
  }

  const sessionCookieOf = (h: http.IncomingHttpHeaders): string | null => {
    const jar = parseSetCookies(h);
    const name = [...jar.keys()].find((k) => k === 'hlg_session' || k === '__Host-halugraph');
    return name ? `${name}=${jar.get(name)}` : null;
  };

  function tryPassword(login: string, password: string, t: { return?: string; ip?: string } = {}): Promise<HarnessResponse> {
    return request({
      method: 'POST',
      path: '/_/auth/password',
      headers: {
        origin: url,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
        ...(t.ip !== undefined ? { 'x-halugraph-client-ip': t.ip } : {}),
      },
      body: JSON.stringify({ login, password, ...(t.return !== undefined ? { return: t.return } : {}) }),
    });
  }

  // every password sign-in of the harness comes from its own address (198.18.0.0/15, RFC 2544), so the per-address
  // sign-in limit of spec §13.3 never decides a test that did not ask for it (`tryPassword` takes an explicit one)
  let signIns = 0;
  const nextIp = () => {
    const n = ++signIns;
    return `198.18.${(n >> 8) & 255}.${n & 255}`;
  };

  /** auth: password — the way the sign-in screen goes: /_/auth/login → /_/signin → POST /_/auth/password. */
  async function passwordSignIn(login: string, password: string | undefined): Promise<HarnessSession> {
    const pw = password ?? passwords.get(login);
    if (pw === undefined) throw new Error(`no password for ${login} (give one, or a password in the harness users)`);
    const back = `/${login}/`;
    const ip = nextIp();
    const start = await request({ path: `/_/auth/login?return=${encodeURIComponent(back)}`, headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'x-halugraph-client-ip': ip } });
    const location = typeof start.headers.location === 'string' ? new URL(start.headers.location, url) : null;
    if (start.status !== 302 || !location || location.origin !== url || location.pathname !== '/_/signin') throw new Error(`login start answered ${start.status} ${String(start.headers.location)}: ${start.text.slice(0, 300)}`);
    const screen = await request({ path: location.pathname + location.search, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    if (screen.status !== 200) throw new Error(`the sign-in screen answered ${screen.status}: ${screen.text.slice(0, 300)}`);
    const done = await tryPassword(login, pw, { return: location.searchParams.get('return') ?? back, ip });
    const cookie = sessionCookieOf(done.headers);
    if (done.status !== 200 || !cookie) throw new Error(`sign-in of ${login} was refused (${done.status}): ${done.text.slice(0, 300)}`);
    return sessionFor(login, cookie, String((done.json() as { redirect?: unknown }).redirect));
  }

  async function signIn(login: string, password?: string): Promise<HarnessSession> {
    if (passwordMode) return passwordSignIn(login, password);
    if (!gh) throw new Error('no fake GitHub');
    const start = await request({ path: `/_/auth/login?return=${encodeURIComponent(`/${login}/`)}`, headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    if (start.status !== 302 || typeof start.headers.location !== 'string') throw new Error(`login start answered ${start.status}: ${start.text.slice(0, 300)}`);
    const jar = parseSetCookies(start.headers);
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('login', login);
    const gh2 = await rawRequest(Number(authorize.port), authorize.host, { path: authorize.pathname + authorize.search });
    if (gh2.status !== 302 || typeof gh2.headers.location !== 'string') throw new Error(`fake GitHub answered ${gh2.status}: ${gh2.text.slice(0, 300)}`);
    const callback = new URL(gh2.headers.location);
    const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const done = await rawRequest(port, callback.host, {
      path: callback.pathname + callback.search,
      cookie: cookieHeader,
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    const cookie = sessionCookieOf(done.headers);
    if (done.status !== 302 || !cookie) throw new Error(`login of ${login} was refused (${done.status}): ${done.text.slice(0, 300)}`);
    return sessionFor(login, cookie, String(done.headers.location ?? ''));
  }

  // ---- published sites (spec §13.13): the preview port rule
  const publishDomain = (): string => {
    if (!cfg.publish) throw new Error('publishing is off in this harness (config.publish: null)');
    return cfg.publish.domain;
  };
  const siteOrigin = (login: string) => siteOriginOf(cfg.publicUrl, publishDomain(), cfg.previewPort, login);
  const siteHost = (login: string) => new URL(siteOrigin(login)).host;
  // (featured, spec §13.16) <A>: the scheme of public_url, the publish domain itself, the preview port rule
  const apexOrigin = () => {
    const domain = publishDomain().toLowerCase();
    return `${new URL(cfg.publicUrl).protocol}//${domain}${cfg.previewPort ? `:${cfg.previewPort}` : ''}`;
  };
  const apexHost = () => new URL(apexOrigin()).host;

  /** A restart of halugraph-gateway.service: the same data folder, port, secrets and wsd (spec §13.13 Restarts). */
  async function restartGateway(): Promise<Gateway> {
    await gw.close();
    gw = await startGateway(restartOptions);
    if (gw.port !== port) {
      await gw.close();
      throw new Error(`the restarted gateway listens on ${gw.port}, not ${port}`);
    }
    return gw;
  }

  // ---- preview access (spec §13.7): the hand-off as a browser walks it
  const previewHostOf = (id: string) => `${id}.${cfg.previewDomain}:${port}`;
  const previewOriginOf = (id: string) => `http://${previewHostOf(id)}`;
  // the site of a preview host as the public host sees it (what Sec-Fetch-Site says on the hops between them)
  const previewSite = cfg.previewSameSite ? 'same-site' : 'cross-site';
  const navigation = (site: string, dest: 'document' | 'iframe'): Record<string, string> => ({
    'sec-fetch-site': site,
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': dest,
    ...(dest === 'document' ? { 'sec-fetch-user': '?1' } : {}),
  });
  const stateNames = [PREVIEW_STATE_COOKIE_DEV, PREVIEW_STATE_COOKIE_SECURE] as const;
  const accessNames = [PREVIEW_COOKIE_DEV, PREVIEW_COOKIE_SECURE] as const;
  const answerText = (r: HarnessResponse) => `${r.status} ${typeof r.headers.location === 'string' ? `→ ${r.headers.location} ` : ''}${r.text.slice(0, 200)}`;

  async function previewStart(previewId: string, p: string = DEFAULT_PREVIEW_PATH, w: HarnessPreviewWalk = {}): Promise<HarnessPreviewStart> {
    const dest = w.dest ?? 'document';
    // a tab opened from the address bar (none), or the UI page's Preview frame (the public host's site)
    const response = await request({ path: p, host: previewHostOf(previewId), headers: navigation(dest === 'document' ? 'none' : previewSite, dest) });
    const location = typeof response.headers.location === 'string' ? new URL(response.headers.location, previewOriginOf(previewId)) : null;
    const stateCookie = setCookieOf(response.headers, stateNames);
    if (response.status !== 302 || !location || location.origin !== url || location.pathname !== PREVIEW_HANDOFF_PATH || !stateCookie) {
      throw new Error(`the preview start of ${previewId} answered ${answerText(response)}`);
    }
    return { stateCookie, handoffUrl: location.href, response };
  }

  async function previewAccess(session: HarnessSession, previewId: string, p: string = DEFAULT_PREVIEW_PATH, w: HarnessPreviewWalk = {}): Promise<HarnessPreviewAccess> {
    const dest = w.dest ?? 'document';
    const start = await previewStart(previewId, p, w);
    const handoffUrl = new URL(start.handoffUrl);
    const handoff = await request({ path: handoffUrl.pathname + handoffUrl.search, cookie: session.cookie, headers: navigation(previewSite, dest) });
    const callbackUrl = typeof handoff.headers.location === 'string' ? new URL(handoff.headers.location, url) : null;
    if (handoff.status !== 302 || !callbackUrl || callbackUrl.origin !== previewOriginOf(previewId) || callbackUrl.pathname !== PREVIEW_CALLBACK_PATH) {
      throw new Error(`the preview hand-off of ${previewId} for ${session.login} answered ${answerText(handoff)}`);
    }
    const callback = await request({ path: callbackUrl.pathname + callbackUrl.search, host: previewHostOf(previewId), cookie: start.stateCookie, headers: navigation(previewSite, dest) });
    const cookie = setCookieOf(callback.headers, accessNames);
    const landing = typeof callback.headers.location === 'string' ? callback.headers.location : null;
    if (callback.status !== 302 || !cookie || landing === null) throw new Error(`the preview callback of ${previewId} for ${session.login} answered ${answerText(callback)}`);
    return { cookie, doneMarker: setCookieOf(callback.headers, stateNames), location: landing, hops: [start.response, handoff, callback] };
  }

  async function seedRepo(fullName: string, files: Record<string, string>, branch = 'main'): Promise<string> {
    const [owner, repo] = fullName.split('/');
    const bare = path.join(gitRoot, owner, `${repo}.git`);
    if (!fs.existsSync(bare)) {
      await fsp.mkdir(path.dirname(bare), { recursive: true });
      git(path.dirname(bare), ['init', '--bare', '-q', bare]);
    }
    const work = await fsp.mkdtemp(path.join(ownTemp, 'seed-'));
    try {
      git(work, ['init', '-q', `--initial-branch=${branch}`]);
      for (const [file, content] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(work, file)), { recursive: true });
        await fsp.writeFile(path.join(work, file), content);
      }
      git(work, ['add', '-A']);
      git(work, ['commit', '-q', '-m', 'seed']);
      git(work, ['push', '-q', '--force', bare, `HEAD:refs/heads/${branch}`]);
      return git(work, ['rev-parse', 'HEAD']);
    } finally {
      await removeTree(work);
    }
  }

  return {
    url,
    port,
    host,
    config: cfg,
    get gateway() {
      return gw;
    },
    github: gh,
    dataDir,
    aclPath,
    gitRoot,
    gitEnv,
    previewHost: previewHostOf,
    previewOrigin: previewOriginOf,
    siteHost,
    siteOrigin,
    apexHost,
    apexOrigin,
    restartGateway,
    previewStart,
    previewAccess,
    request,
    signIn,
    tryPassword,
    writeAcl: (yaml) => fsp.writeFile(aclPath, yaml, { mode: 0o600 }),
    seedRepo,
    templateGit: templateServer && templateRoot ? { url: templateServer.url, root: templateRoot } : null,
    ai:
      aiConfig && gemini
        ? {
            gemini,
            local: localModel,
            stateDir: aiStateDir,
            get broker() {
              if (!aiBroker) throw new Error('the halugraph AI broker of the harness is not running');
              return aiBroker.broker;
            },
            async restartBroker() {
              await closeAiBroker();
              aiBroker = await openAiBroker(cfg);
            },
          }
        : null,
    async close() {
      try {
        await gw.close();
      } finally {
        // (halugraph AI) the broker and the fake Gemini after the gateway (its client no longer asks)
        await closeAiBroker();
        await closeFakes();
        // the gateway closes the wsd it was given; this makes sure no workspace outlives the harness
        await localWsd?.shutdown().catch(() => undefined);
        await gh?.close();
        await templateServer?.close();
        // a --data-dir given by the caller (halugraph-cloud dev) is kept
        await removeTree(ownTemp);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow helpers for the integration tests
// ---------------------------------------------------------------------------

/** Poll `fn` until it returns a value other than undefined (or throws the last error after `timeoutMs`). */
export async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 90_000, intervalMs = 250): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (e) {
      last = e;
    }
    if (performance.now() > deadline) throw last instanceof Error ? last : new Error(`timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Poll a gateway operation (`/_/api/operations/<id>` or a project's git operation path) until it ended. */
export async function finishedOperation(s: HarnessSession, path: string, timeoutMs = 120_000): Promise<any> {
  return eventually(async () => {
    const r = await s.get(path);
    if (r.status !== 200) throw new Error(`${path} answered ${r.status}: ${r.text.slice(0, 200)}`);
    const body = r.json();
    const op = body.operation ?? body;
    return op.state === 'running' ? undefined : op;
  }, timeoutMs);
}

/** POST /_/api/projects and wait for the operation → the CloudProject. */
export async function createProject(s: HarnessSession, slug: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = await s.post('/_/api/projects', { slug, ...extra });
  if (r.status !== 202) throw new Error(`creating ${slug} answered ${r.status}: ${r.text.slice(0, 300)}`);
  const op = await finishedOperation(s, `/_/api/operations/${r.json().operation.id}`);
  if (op.state !== 'done') throw new Error(`creating ${slug} failed: ${JSON.stringify(op.error)}`);
  return op.project;
}

/** Load `/<login>/<slug>/` until the UI page (not the starting page) arrives → the page and its terminal token. */
export async function openProject(s: HarnessSession, slug: string, timeoutMs = 120_000): Promise<{ page: HarnessResponse; terminalToken: string; storageScope: string }> {
  return eventually(async () => {
    const page = await s.request({ path: `/${s.login}/${slug}/`, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    const token = /<meta name="halugraph-terminal-token" content="([A-Za-z0-9_-]{43})"/.exec(page.text);
    const scope = /<meta name="halugraph-storage-scope" content="([^"]+)"/.exec(page.text);
    if (page.status === 200 && token && scope) return { page, terminalToken: token[1], storageScope: scope[1] };
    if (page.status !== 200 && page.status !== 503) throw new Error(`opening ${slug} answered ${page.status}: ${page.text.slice(0, 300)}`);
    return undefined;
  }, timeoutMs);
}

/**
 * A minimal UI build (index.html with a relative module script) and dashboard build in `root` → their folders. Each
 * names its build in the title and again in the body: the password-mode sign-in page replaces the dashboard's title
 * (spec §13.14), and the body still says which build a page came from.
 */
export async function makeFakeBuilds(root: string): Promise<{ uiDir: string; dashboardDir: string }> {
  const uiDir = path.join(root, 'ui');
  const dashboardDir = path.join(root, 'dashboard');
  for (const [dir, title] of [
    [uiDir, 'halugraph'],
    [dashboardDir, 'halugraph dashboard'],
  ] as const) {
    await fsp.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><script type="module" crossorigin src="./assets/app.js"></script></head><body><div id="root" data-build="${title}"></div></body></html>\n`,
    );
    await fsp.writeFile(path.join(dir, 'assets', 'app.js'), 'export const app = 1;\n');
  }
  return { uiDir, dashboardDir };
}

/** A `lookup` for http / ws clients that resolves every name (e.g. `hlg.localhost`) to 127.0.0.1. */
export const loopbackLookup = ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
  if (opts?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
}) as never;

// ---------------------------------------------------------------------------
// load-robust measurements (bounded-memory streaming tests)
// ---------------------------------------------------------------------------

let gcFn: (() => void) | null = null;

/**
 * `process.memoryUsage().arrayBuffers` after full garbage collections: what this process *holds* in Buffers, not the
 * garbage a busy stream leaves until the next GC (that depends on GC timing, which changes under load). Turns on
 * `--expose-gc` at run time when the process was started without it.
 */
export async function retainedArrayBuffers(): Promise<number> {
  if (!gcFn) {
    const g = (globalThis as { gc?: () => void }).gc;
    if (typeof g === 'function') gcFn = g;
    else {
      v8.setFlagsFromString('--expose-gc');
      gcFn = vm.runInNewContext('gc') as () => void;
    }
  }
  // twice with a turn of the event loop between: buffers released by callbacks of the first round go in the second
  for (let i = 0; i < 2; i++) {
    gcFn();
    await new Promise((r) => setImmediate(r));
  }
  gcFn();
  return process.memoryUsage().arrayBuffers;
}

/**
 * Wait until a sender is held back by backpressure: `blocked()` (its stream waits for 'drain') stays true and
 * `progress()` does not move over `samples` consecutive checks. Every check runs in a later turn of the event loop,
 * after I/O was polled, so a stream that is only slow (a loaded machine) moves between two checks; no time window
 * decides. Ends early when `progress()` reaches `limit` (the sender was never held back); `timeoutMs` only bounds a
 * broken run.
 */
export async function waitForStall(o: { progress: () => number; blocked: () => boolean; limit: number; samples?: number; intervalMs?: number; timeoutMs?: number }): Promise<{ stalled: boolean; progress: number }> {
  const samples = o.samples ?? 6;
  const deadline = performance.now() + (o.timeoutMs ?? 120_000);
  let last = -1;
  let still = 0;
  for (;;) {
    const now = o.progress();
    if (now >= o.limit) return { stalled: false, progress: now };
    if (o.blocked() && now === last) still++;
    else still = 0;
    last = now;
    if (still >= samples) return { stalled: true, progress: now };
    if (performance.now() > deadline) return { stalled: false, progress: now };
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 25));
    await new Promise((r) => setImmediate(r));
  }
}

export interface PauseRelay {
  /** The relay's port on 127.0.0.1 (give it to the gateway instead of the workspace's). */
  port: number;
  /** Where it forwards (the workspace's real address); connections before it is set are refused. */
  target: { host: string; port: number } | null;
  /**
   * The next connection on which the gateway sends `marker` (e.g. "PUT /p/<slug>/api/assets") stops being read right
   * after that chunk — a workspace that does not read — until `release()`. Resolves once it is held.
   */
  holdOn(marker: string): Promise<void>;
  release(): void;
  close(): Promise<void>;
}

/**
 * A transparent TCP relay between the gateway and a real workspace (`wrapWsd` points the gateway at it) that can stop
 * reading one request's body: the upstream of a streaming test, paused for real without stopping a process.
 */
export async function startPauseRelay(): Promise<PauseRelay> {
  const sockets = new Set<net.Socket>();
  const held = new Set<net.Socket>();
  const draining = new WeakSet<net.Socket>();
  let marker: Buffer | null = null;
  let onHeld: (() => void) | null = null;
  const relay: PauseRelay = {
    port: 0,
    target: null,
    holdOn(m) {
      marker = Buffer.from(m, 'latin1');
      return new Promise<void>((resolve) => (onHeld = resolve));
    },
    release() {
      marker = null;
      for (const s of [...held]) {
        held.delete(s);
        if (!draining.has(s)) s.resume();
      }
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
  const server = net.createServer({ allowHalfOpen: true }, (down) => {
    sockets.add(down);
    down.on('close', () => sockets.delete(down));
    const t = relay.target;
    if (!t) {
      down.destroy();
      return;
    }
    const up = net.connect({ host: t.host, port: t.port, allowHalfOpen: true });
    sockets.add(up);
    up.on('close', () => sockets.delete(up));
    const kill = () => {
      down.destroy();
      up.destroy();
    };
    down.on('error', kill);
    up.on('error', kill);
    down.on('close', () => up.destroy());
    up.on('close', () => down.destroy());
    let tail = Buffer.alloc(0);
    down.on('data', (c: Buffer) => {
      let hit = false;
      if (marker) {
        const scan = Buffer.concat([tail, c]);
        hit = scan.includes(marker);
        tail = Buffer.from(scan.subarray(Math.max(0, scan.length - marker.length + 1)));
      }
      if (!up.write(c)) {
        draining.add(down);
        down.pause();
        up.once('drain', () => {
          draining.delete(down);
          if (!held.has(down)) down.resume();
        });
      }
      if (hit) {
        marker = null;
        held.add(down);
        down.pause();
        onHeld?.();
        onHeld = null;
      }
    });
    up.on('data', (c: Buffer) => {
      if (!down.write(c)) {
        up.pause();
        down.once('drain', () => up.resume());
      }
    });
    down.on('end', () => up.end());
    up.on('end', () => down.end());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  relay.port = (server.address() as net.AddressInfo).port;
  return relay;
}
