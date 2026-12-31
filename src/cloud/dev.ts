/**
 * `halugraph-cloud dev` (spec §13.11): cloud mode on a development machine — the fake GitHub and a gateway with
 * the `process` backend on http://hlg.localhost:<port>/ (previews on http://<id>.hlgpv.localhost:<port>), with
 * two fake users: alice (admin) and bob. Never a real GitHub, no Docker, no root, no isolation.
 *
 *   halugraph-cloud dev [--port <n>] [--data-dir <dir>] [--auth password] [--preview-same-site] [--og-dir <dir>]
 *                       [--downloads-dir <dir>] [--signup] [--brand <dir>] [--fake-agents]
 *
 * `--signup` *(spec §13.3 Sign-up with a CD-Key)*, only with `--auth password`: the sign-up is open (`/_/signup`), and the banner
 * prints three CD-Keys, made at every start as a batch `friends-<n>`; a new account has the default 5 GB.
 *
 * `--fake-agents` *(assistants, spec §13.19)*: the workspaces find only the fake `claude` / `codex` / `opencode` of e2e/fake-agents,
 * which ask a question, build a page and give a long answer (`HLG_FAKE_TALKS`): what `npm run assistant:try -- <url> --talk` needs.
 * From a source checkout only.
 *
 * `--preview-same-site` (spec §13.7, §13.11): previews on `http://<id>.hlg.localhost:<port>` — the public host's own
 * site, as halugraph.com's previews are (`preview_same_site: true`) — instead of a site of their own; so the Preview
 * panel's hand-off runs as it does on ornio. Previews open only for their owner either way (§13.7 Preview access).
 *
 * `--auth password` (spec §13.3 Password sign-in): no fake GitHub at all; alice / `alice-demo` (admin) and bob /
 * `bob-demo` sign in with passwords (printed at the start), and Push goes to a git remote the user names — e.g. a
 * bare repository on this machine (spec §13.8 password mode).
 *
 * Both modes offer the template **haluworld** under New project → Start from (spec §13.8 New project from a template): a
 * sample project the harness makes and serves from this machine (`DEV_TEMPLATES`; anonymous smart HTTP on loopback) —
 * the real haluworld lives on GitHub and is configured in cloud.yaml.
 *
 * Published sites *(spec §13.13)*: publishing is on for everyone (`publish_domain: hlgpub.localhost`,
 * `publishing.access: everyone`), so Publish works out of the box; alice's sites are at
 * `http://alice.hlgpub.localhost:<port>/` (the banner says so), bob's at `bob.…` — the preview port rule. *(featured,
 * spec §13.16)* The publish domain itself, `http://hlgpub.localhost:<port>/`, is the Featured page once alice (admin)
 * pins a published work on `/_/admin/` (the banner's `Featured:` line); until then it redirects to halugraph.
 *
 * `--og-dir <dir>` *(spec §13.14)*: the release's link-preview pictures (`editor.png`, `editor@2x.png`, e.g. from
 * `node deploy/workspace/og-shot.mjs --out <dir>`) for the landing page, the share tags and `/_/og/…`; from the sources
 * the gateway has no default, so without it there is no picture.
 *
 * `--downloads-dir <dir>` *(installers, spec §13.14 Downloads)*: a `dist/downloads/` folder (`npm run package -- --out
 * <dir> … --signing-key <test key>`) for the landing page's downloads, `/_/download`, `/install.sh` and `/_/dl/…`; from
 * the sources there is no default. A test-key set is trusted through `HALUGRAPH_UPDATE_KEYS` (dev runs with
 * `insecure_dev`), so `install.sh` can be tried against it (`HALUGRAPH_DOWNLOAD_URL=http://hlg.localhost:<port>`).
 *
 * `--brand <dir>` *(brands, spec §13.18)*: the site wears a brand pack, to try one before it is deployed, e.g. the sample
 * `src/cloud/testing/samplePack`. It is read once at the start; what is wrong with it stands in the terminal, and one that cannot be
 * used stops the start. (`halugraph-cloud brand check <dir>` looks at a pack without starting anything.)
 *
 * `--data-dir <dir>` keeps the state; the folder stays with the `--auth` of its first use (`<dir>/dev-auth`, written
 * once the gateway started; a folder from before it is told by its profiles' ids): GitHub's alice is not the
 * password alice, and a profile of one kind holding the login refuses the other (`cloud-login-rebound`, which dev has
 * no cloud.yaml to `users rebind` with), so the other kind is refused before anything starts.
 *
 * *(halugraph AI, spec §13.17)* halugraph AI is on, with two models to choose from (the harness's `harnessAiModels()`: Gemini
 * Helium, the default, and Gemini 4 Carbon; everyone, $5 a day): the broker runs in process against the strict fake Gemini, whose reply says "halugraph-cloud dev: this is the fake Gemini — no model was asked."
 * (`DEV_GEMINI_TEXT`; the banner's `AI:` line) — never a real Google call or key: dev refuses to start when
 * `GEMINI_API_KEY`, `GOOGLE_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY` is set in its environment (`geminiKeyEnvProblem`,
 * which the harness checks too). In a project: Agent panel → OpenCode → Model for OpenCode → halugraph AI. `--local-model` also offers the
 * local model (spec §13.17): the harness's fake model server, which says `DEV_LOCAL_TEXT` — never a real model server.
 *
 * The gateway serves the project UI and the dashboard from this installation's `dist/ui` and `dist/dashboard`
 * (`npm run build`). Ctrl+C stops everything it started (workspaces, project servers).
 */
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { isPasswordUserId } from './auth/passwords';
import { addBatch, hashCdKey, newCdKey, nextBatchId, updateSignup } from './auth/signupStore';
import { readBrandPack } from './brandPack';
import { publishConfig, signupConfig } from './config';
import type { AiConfig, AiLocalConfig, CloudConfig } from './contracts';
import type { HarnessTemplate } from './testing/harness';
import { appRoot as defaultAppRoot } from './entry';
import { formatCdKey } from '../shared/cdKey';
import { cloudPlatformProblem } from '../shared/cloudNames';
import { geminiDisplayName } from '../shared/halugraphAi';

/** *(halugraph AI, spec §13.17)* What the fake Gemini of `halugraph-cloud dev` answers to every request. */
export const DEV_GEMINI_TEXT = 'halugraph-cloud dev: this is the fake Gemini — no model was asked.';

/** *(the local model)* What the fake model server of `--local-model` answers. */
export const DEV_LOCAL_TEXT = 'halugraph-cloud dev: this is the fake local model — no model was asked.';

/** *(halugraph AI)* Variables that may carry a Gemini key: their presence refuses `halugraph-cloud dev` and the harness. */
export const GEMINI_KEY_ENV_NAMES: readonly string[] = Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']);

/**
 * *(halugraph AI, spec §13.17 Secrets and environment, §13.11)* Why `env` must not start a development or test
 * gateway: a variable of `GEMINI_KEY_ENV_NAMES` is set (also empty, in any letter case) — never a real Gemini key near
 * the fake. Names the variables, never their values; null when there is none.
 */
export function geminiKeyEnvProblem(env: Readonly<Record<string, string | undefined>>): string | null {
  const set = Object.keys(env).filter((k) => env[k] !== undefined && GEMINI_KEY_ENV_NAMES.includes(k.toUpperCase()));
  if (set.length === 0) return null;
  return `${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} set: halugraph AI here talks to the fake Gemini only, never with a real key — unset ${set.length === 1 ? 'it' : 'them'} first`;
}

/** *(spec §13.13)* The dev setup's publish domain: a site of its own, apart from `hlg.localhost` and the previews. */
export const DEV_PUBLISH_DOMAIN = 'hlgpub.localhost';

/** The fake GitHub accounts of the dev setup. */
export const DEV_USERS: readonly { id: number; login: string; name: string }[] = [
  { id: 1001, login: 'alice', name: 'Alice' },
  { id: 1002, login: 'bob', name: 'Bob' },
];
export const DEV_ADMINS: readonly string[] = ['alice'];

/** `--auth password`: the same two users with demo passwords (spec §13.11). */
export const DEV_PASSWORD_USERS: readonly { id: number; login: string; name: string; password: string }[] = [
  { id: 1001, login: 'alice', name: 'Alice', password: 'alice-demo' },
  { id: 1002, login: 'bob', name: 'Bob', password: 'bob-demo' },
];

/** The halugraph App installed on a few fake repositories, so push targets and import work out of the box. */
export const DEV_INSTALLATIONS: readonly DevInstallation[] = [
  {
    id: 11,
    account: 'alice',
    repos: [
      { id: 5001, name: 'synth-sketches', private: true },
      { id: 5002, name: 'drum-machine' },
    ],
    users: [{ id: 1001, push: true }],
  },
  { id: 12, account: 'bob', repos: [{ id: 5101, name: 'first-app', private: true }], users: [{ id: 1002, push: true }] },
];

/** The templates of the dev setup: a haluworld sample served from this machine (spec §13.8, §13.11). */
export const DEV_TEMPLATES: readonly HarnessTemplate[] = [
  {
    id: 'haluworld',
    title: 'haluworld',
    description: 'Hello, world: a small halugraph project to start from (a sample served by this dev server).',
    content: { kind: 'project', name: 'haluworld', description: 'Hello, world: a small halugraph project to start from.' },
  },
];

export interface DevInstallation {
  id: number;
  account: string;
  repos: { id: number; name: string; private?: boolean; defaultBranch?: string }[];
  users: { id: number; push: boolean }[];
}

/** What runDev passes to `startCloudHarness` (src/cloud/testing/harness.ts). */
export interface DevHarnessOptions {
  /** `password`: sign in with passwords, no fake GitHub (src/cloud/testing/harness.ts `auth`). */
  auth?: 'password';
  users: { id: number; login: string; name: string; password?: string }[];
  admins: string[];
  installations: DevInstallation[];
  config?: Partial<CloudConfig>;
  uiDir?: string;
  dashboardDir?: string;
  /** Template repositories the harness serves (spec §13.8): `DEV_TEMPLATES`. */
  templates?: HarnessTemplate[];
  /** `--preview-same-site`: previews on `<id>.hlg.localhost` (src/cloud/testing/harness.ts `previewSameSite`). */
  previewSameSite?: boolean;
  /** `--og-dir`: the gateway's `ogDir` (spec §13.14), the link-preview pictures; absent: the gateway's default. */
  ogDir?: string;
  /** *(installers)* `--downloads-dir`: the gateway's `downloadsDir` (spec §13.14 Downloads); absent: the gateway's default. */
  downloadsDir?: string;
  /** The gateway's and the workspaces' log lines; dev shows only the verdict on `--downloads-dir` (C-F3). */
  log?: (line: string) => void;
  /** `--fake-agents`: `fakeAgentsEnv`. */
  workspaceEnv?: Record<string, string>;
  /** *(halugraph AI)* On, with the harness's two models (src/cloud/testing/harness.ts `harnessAiModels`). */
  ai?: AiConfig;
  /** *(halugraph AI)* The fake Gemini's reply: `DEV_GEMINI_TEXT`. */
  geminiReply?: { chunks: string[] };
  /** *(the local model)* The fake model server's reply: `DEV_LOCAL_TEXT`. */
  localReply?: { chunks: string[] };
}

export interface DevHarness {
  /** e.g. "http://hlg.localhost:43123" (with or without the trailing slash). */
  url: string;
  /** *(sign-up)* The gateway's data folder, where `--signup` puts its CD-Keys. */
  dataDir: string;
  close(): Promise<void>;
}

type AuthKind = 'github' | 'password';

/** The file in a `--data-dir` folder that records the `--auth` of its first use (`github` or `password`). */
export const DEV_AUTH_FILE = 'dev-auth';

/** What `--auth` a dev data folder was first used with. */
export interface DataDirAuth {
  /** The kind, or null: a new folder (or one that does not say, and whose profiles do not tell). */
  read(dataDir: string): Promise<AuthKind | null>;
  /** Records the kind at the folder's first use (never changes one already recorded). */
  record(dataDir: string, kind: AuthKind): Promise<void>;
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;

/**
 * `DataDirAuth` in the folder itself: `<dir>/dev-auth` (0600, created once, never replaced). A folder without it (used
 * before it existed, or with a damaged one) is told by its profiles' folders, `users/<id>`: ids above 2^50 are password
 * users (spec §13.3), the others GitHub ones; none, or both kinds, tell nothing.
 */
export function fileDataDirAuth(): DataDirAuth {
  return {
    async read(dataDir) {
      try {
        const text = (await fsp.readFile(join(dataDir, DEV_AUTH_FILE), 'utf8')).trim();
        if (text === 'github' || text === 'password') return text;
      } catch (e) {
        if (errCode(e) !== 'ENOENT') throw e;
      }
      let names: string[];
      try {
        names = await fsp.readdir(join(dataDir, 'users'));
      } catch (e) {
        if (errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR') return null;
        throw e;
      }
      const kinds = new Set(names.filter((n) => /^[1-9][0-9]{0,15}$/.test(n)).map((n) => (isPasswordUserId(Number(n)) ? 'password' : 'github')));
      return kinds.size === 1 ? [...kinds][0] : null;
    },
    async record(dataDir, kind) {
      try {
        await fsp.writeFile(join(dataDir, DEV_AUTH_FILE), `${kind}\n`, { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (errCode(e) !== 'EEXIST') throw e;
      }
    },
  };
}

export interface DevDeps {
  startHarness?: (o: DevHarnessOptions) => Promise<DevHarness>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  platform?: string;
  /** The halugraph folder (dist/ui, dist/dashboard). */
  appRoot?: string;
  exists?: (path: string) => boolean;
  /** Resolves when the dev setup should stop (default: SIGINT or SIGTERM). */
  waitForStop?: () => Promise<void>;
  /** The `--auth` a `--data-dir` folder was first used with (default: `fileDataDirAuth()`). */
  dataDirAuth?: DataDirAuth;
  /** *(halugraph AI)* The environment checked for a Gemini key (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
}

export const DEV_USAGE = `usage: halugraph-cloud dev [--port <n>] [--data-dir <dir>] [--auth password] [--preview-same-site]
                           [--og-dir <dir>] [--downloads-dir <dir>] [--signup] [--brand <dir>] [--fake-agents]
                           [--local-model]

Cloud mode on this machine for trying it out: a gateway with the process backend on
http://hlg.localhost:<port>/ and a fake GitHub (or, with --auth password, password
sign-in) — development only (no isolation).

  --port <n>        the gateway's port (default: a free one); previews use the same port
  --data-dir <dir>  keep users, sessions and workspaces in <dir> (default: a temporary folder);
                    the folder stays with the --auth of its first use
  --auth password   sign in with passwords instead (alice / alice-demo, bob / bob-demo; no fake GitHub)
  --preview-same-site  previews on <id>.hlg.localhost, the site of halugraph itself (like halugraph.com),
                    instead of <id>.hlgpv.localhost, a site of their own
  --og-dir <dir>    the landing page's editor screenshot: editor.png (1200 × 630) and editor@2x.png
                    in <dir>, e.g. from node deploy/workspace/og-shot.mjs --out <dir> (default: none)
  --downloads-dir <dir>  the desktop packages for the landing page and /_/download: a dist/downloads/
                    folder (npm run package; default: none); a test-key set needs its public key in
                    HALUGRAPH_UPDATE_KEYS
  --signup          with --auth password: open the sign-up page and print three CD-Keys for it
  --brand <dir>     the name and look of a brand pack (spec §13.18), e.g. src/cloud/testing/samplePack;
                    after a change to the pack, start again
  --fake-agents     workspaces find only the fake claude / codex / opencode of e2e/fake-agents, for
                    npm run assistant:try -- <url> --talk (from a source checkout)
  --local-model     halugraph AI also offers a local model: a fake model server, no real one
  -h, --help        this text`;

/** What makes a workspace use the fake agents of a source checkout, whatever is installed on this machine. */
export function fakeAgentsEnv(root: string, path: string | undefined): Record<string, string> {
  const dir = join(root, 'e2e', 'fake-agents');
  return { HALUGRAPH_AGENT_PATH: dir, PATH: [dir, ...(path ? [path] : [])].join(delimiter), HLG_FAKE_NODE: process.execPath, HLG_FAKE_TALKS: '1' };
}

type Parsed = { help: true } | { help: false; port: number | null; dataDir: string | null; auth: AuthKind; previewSameSite: boolean; ogDir: string | null; downloadsDir: string | null; signup: boolean; brandDir: string | null; fakeAgents: boolean; localModel: boolean };

function parseArgs(argv: readonly string[]): Parsed | string {
  let port: number | null = null;
  let dataDir: string | null = null;
  let auth: AuthKind = 'github';
  let previewSameSite = false;
  let ogDir: string | null = null;
  let downloadsDir: string | null = null;
  let signup = false;
  let brandDir: string | null = null;
  let fakeAgents = false;
  let localModel = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (a === '--port') {
      const v = argv[++i];
      if (v === undefined || !/^\d{1,5}$/.test(v) || Number(v) > 65535) return `--port wants a port number 0…65535 (got ${v ?? 'nothing'})`;
      port = Number(v);
    } else if (a === '--data-dir') {
      const v = argv[++i];
      if (v === undefined || v === '') return '--data-dir wants a folder';
      dataDir = resolve(v);
    } else if (a === '--auth') {
      const v = argv[++i];
      if (v !== 'github' && v !== 'password') return `--auth wants github or password (got ${v === undefined ? 'nothing' : JSON.stringify(v)})`;
      auth = v;
    } else if (a === '--og-dir') {
      const v = argv[++i];
      if (v === undefined || v === '') return '--og-dir wants a folder';
      ogDir = resolve(v);
    } else if (a === '--downloads-dir') {
      const v = argv[++i];
      if (v === undefined || v === '') return '--downloads-dir wants a folder';
      downloadsDir = resolve(v);
    } else if (a === '--brand') {
      const v = argv[++i];
      if (v === undefined || v === '') return '--brand wants a folder with a brand.yaml';
      brandDir = resolve(v);
    } else if (a === '--preview-same-site') previewSameSite = true;
    else if (a === '--signup') signup = true;
    else if (a === '--fake-agents') fakeAgents = true;
    else if (a === '--local-model') localModel = true;
    else if (a.startsWith('-')) return `unknown option ${a}`;
    else return `unexpected argument ${a}`;
  }
  if (signup && auth !== 'password') return '--signup needs --auth password (with GitHub there is no sign-up)';
  return { help: false, port, dataDir, auth, previewSameSite, ogDir, downloadsDir, signup, brandDir, fakeAgents, localModel };
}

function waitForSignal(): Promise<void> {
  return new Promise((resolveStop) => {
    const on = () => {
      process.off('SIGINT', on);
      process.off('SIGTERM', on);
      // a second Ctrl+C while closing leaves at once
      const force = () => process.exit(130);
      process.once('SIGINT', force);
      process.once('SIGTERM', force);
      resolveStop();
    };
    process.on('SIGINT', on);
    process.on('SIGTERM', on);
  });
}

/** How many CD-Keys `--signup` prints. */
export const DEV_CD_KEYS = 3;

/** *(sign-up)* `DEV_CD_KEYS` new CD-Keys in the data folder of a dev gateway, a batch of their own. → the keys. */
async function devCdKeys(dataDir: string): Promise<string[]> {
  const keys = Array.from({ length: DEV_CD_KEYS }, () => newCdKey());
  await updateSignup({ dataDir }, (d) => addBatch(d, { id: nextBatchId(d, 'friends'), note: 'friends', createdAt: new Date().toISOString(), hashes: keys.map(hashCdKey) }));
  return keys.map(formatCdKey);
}

async function importHarness(): Promise<{ startCloudHarness: (o: DevHarnessOptions) => Promise<DevHarness>; harnessAiModels: (over?: Partial<AiConfig>) => AiConfig; HARNESS_AI_LOCAL: AiLocalConfig }> {
  return (await import('./testing/harness')) as unknown as Awaited<ReturnType<typeof importHarness>>;
}

export async function runDev(argv: readonly string[], deps: DevDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const platformProblem = cloudPlatformProblem(deps.platform ?? process.platform);
  if (platformProblem) {
    err(platformProblem);
    return 1;
  }
  const parsed = parseArgs(argv);
  if (typeof parsed === 'string') {
    err(`halugraph-cloud dev: ${parsed}\n${DEV_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    out(DEV_USAGE);
    return 0;
  }
  // (halugraph AI) never a real Gemini key near the fake: refused before anything starts
  const keyProblem = geminiKeyEnvProblem(deps.env ?? process.env);
  if (keyProblem) {
    err(`halugraph-cloud dev: ${keyProblem}`);
    return 1;
  }
  let brandName: string | null = null;
  if (parsed.brandDir !== null) {
    const r = await readBrandPack(parsed.brandDir);
    if (!r.ok) {
      err(`halugraph-cloud dev: ${r.problem}`);
      return 1;
    }
    brandName = r.pack.brand.name;
    for (const p of r.pack.problems) err(`halugraph-cloud dev: brand: ${p.key} ${p.message}`);
  }
  // a data folder stays with the --auth of its first use: the other kind's alice and bob could not sign in there
  const dataDirAuth = deps.dataDirAuth ?? fileDataDirAuth();
  if (parsed.dataDir !== null) {
    let first: AuthKind | null;
    try {
      first = await dataDirAuth.read(parsed.dataDir);
    } catch (e) {
      err(`halugraph-cloud dev: cannot read ${parsed.dataDir}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    if (first !== null && first !== parsed.auth) {
      const who = first === 'password' ? 'password users' : 'fake GitHub accounts';
      err(
        `halugraph-cloud dev: ${parsed.dataDir} was first used with --auth ${first}: its alice and bob are ${who}, ` +
          `which --auth ${parsed.auth} cannot sign in as (their logins are taken) — run with --auth ${first}, or give another --data-dir`,
      );
      return 1;
    }
  }
  const root = deps.appRoot ?? defaultAppRoot();
  const exists = deps.exists ?? existsSync;
  if (parsed.fakeAgents && !exists(join(root, 'e2e', 'fake-agents', 'fake-agent.mjs'))) {
    err('halugraph-cloud dev: --fake-agents needs a source checkout (e2e/fake-agents is not here)');
    return 1;
  }
  const uiDir = join(root, 'dist', 'ui');
  const dashboardDir = join(root, 'dist', 'dashboard');
  for (const [dir, what] of [
    [uiDir, 'dist/ui (the project UI)'],
    [dashboardDir, 'dist/dashboard (the dashboard)'],
  ] as const) {
    if (!exists(join(dir, 'index.html'))) err(`halugraph-cloud dev: warning: ${what} is missing — run "npm run build" in ${root} first, or those pages answer 404`);
  }
  // published sites on for everyone (spec §13.13): halugraph-cloud dev is where Publish is tried out
  const config: Partial<CloudConfig> = { publish: publishConfig(DEV_PUBLISH_DOMAIN, { access: 'everyone' }) };
  if (parsed.port !== null) {
    config.listen = { kind: 'tcp', host: '127.0.0.1', port: parsed.port };
    config.previewPort = parsed.port;
  }
  if (parsed.dataDir !== null) config.dataDir = parsed.dataDir;
  if (parsed.brandDir !== null) config.brandDir = parsed.brandDir;
  // (assistants, spec §13.19) `local`: npm run assistant:try
  config.assistants = { clients: ['claude', 'chatgpt', 'local'], extra: [] };
  if (parsed.signup) config.signup = signupConfig();
  const passwordMode = parsed.auth === 'password';
  const options: DevHarnessOptions = {
    ...(passwordMode ? { auth: 'password' as const } : {}),
    users: passwordMode ? DEV_PASSWORD_USERS.map((u) => ({ ...u })) : DEV_USERS.map((u) => ({ ...u })),
    admins: [...DEV_ADMINS],
    // password mode has no GitHub: no fake App installations either
    installations: passwordMode ? [] : DEV_INSTALLATIONS.map((i) => ({ ...i, repos: i.repos.map((r) => ({ ...r })), users: i.users.map((u) => ({ ...u })) })),
    config,
    uiDir,
    dashboardDir,
    templates: structuredClone([...DEV_TEMPLATES]),
    ...(parsed.previewSameSite ? { previewSameSite: true } : {}),
    ...(parsed.ogDir !== null ? { ogDir: parsed.ogDir } : {}),
    ...(parsed.downloadsDir !== null ? { downloadsDir: parsed.downloadsDir } : {}),
    ...(parsed.fakeAgents ? { workspaceEnv: fakeAgentsEnv(root, (deps.env ?? process.env).PATH) } : {}),
    // (halugraph AI, spec §13.17) the fake Gemini says what it is; the models (`ai`) come with the harness, below
    geminiReply: { chunks: [DEV_GEMINI_TEXT] },
    ...(parsed.localModel ? { localReply: { chunks: [DEV_LOCAL_TEXT] } } : {}),
  };
  // (installers) the gateway's verdict on --downloads-dir is shown: a set it refuses (a test key not in
  // HALUGRAPH_UPDATE_KEYS, say) would otherwise only show as 404s for /install.sh and /_/download
  let downloadsRefused: string | null = null;
  if (parsed.downloadsDir !== null) {
    options.log = (line) => {
      const m = /^gateway: (no downloads \((.*)\)|HALUGRAPH_UPDATE_KEYS .*)$/.exec(line);
      if (!m) return;
      if (m[2] !== undefined) downloadsRefused = m[2];
      err(`halugraph-cloud dev: ${m[1]}`);
    };
  }

  let harness: DevHarness;
  try {
    const mod = await importHarness();
    options.ai = mod.harnessAiModels(parsed.localModel ? { local: mod.HARNESS_AI_LOCAL } : {});
    harness = await (deps.startHarness ?? mod.startCloudHarness)(options);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    err(`halugraph-cloud dev: could not start: ${message}`);
    if ((e as { code?: string }).code === 'EADDRINUSE') err('halugraph-cloud dev: hint: the port is taken — pick another with --port, or leave it out for a free one');
    return 1;
  }
  // the harness made the folder: its first use is recorded now (a start that failed records nothing)
  if (parsed.dataDir !== null) {
    await dataDirAuth.record(parsed.dataDir, parsed.auth).catch((e: unknown) => err(`halugraph-cloud dev: warning: could not record --auth ${parsed.auth} in ${parsed.dataDir} (${e instanceof Error ? e.message : String(e)})`));
  }
  let cdKeys: string[] = [];
  if (parsed.signup) {
    try {
      cdKeys = await devCdKeys(harness.dataDir);
    } catch (e) {
      err(`halugraph-cloud dev: warning: could not make CD-Keys: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const base = harness.url.replace(/\/+$/, '');
  out('');
  if (passwordMode) {
    const [alice, bob] = DEV_PASSWORD_USERS;
    out('halugraph cloud mode — development only (process backend, password sign-in, no isolation)');
    out('');
    out(`  Open:     ${base}/`);
    out(`  Sign in:  ${alice.login} / ${alice.password} (admin) or ${bob.login} / ${bob.password}`);
    if (parsed.signup) {
      out(`  Sign up:  ${base}/_/signup — with one of these CD-Keys (each makes one account):`);
      for (const key of cdKeys) out(`            ${key}`);
    }
    out('  Push:     to a git remote you name when Push asks — e.g. a bare repository on this machine:');
    out('            git init --bare ~/hlg-demo.git, then give Push its full path');
  } else {
    out('halugraph cloud mode — development only (process backend, fake GitHub, no isolation)');
    out('');
    out(`  Open:     ${base}/`);
    out(`  Sign in:  as alice (admin) or bob — the fake GitHub shows a button for each`);
    out('  GitHub:   fake repositories alice/synth-sketches, alice/drum-machine, bob/first-app (push targets)');
  }
  out('  Template: haluworld — New project → Start from (a sample this dev server serves; the real one is on GitHub)');
  const port = new URL(base).port;
  out(
    parsed.previewSameSite
      ? `  Previews: http://<preview id>.hlg.localhost:${port}/ — the site of halugraph itself (like halugraph.com); only for their owner`
      : `  Previews: http://<preview id>.hlgpv.localhost:${port}/ — a site of their own; only for their owner`,
  );
  out(`  Sites:    http://alice.${DEV_PUBLISH_DOMAIN}:${port}/ — alice's published projects (bob's at http://bob.${DEV_PUBLISH_DOMAIN}:${port}/); everyone may publish`);
  out(`  Featured: http://${DEV_PUBLISH_DOMAIN}:${port}/ — the Featured page, once alice pins a published work on the admin page`);
  out(`  Admin:    ${base}/_/admin/  (alice)`);
  const models = (options.ai?.models ?? []).map((m) => geminiDisplayName(m.model)).join(' or ');
  out(`  AI:       halugraph AI with the fake Gemini (it answers "this is the fake Gemini — no model was asked") — in a project: Agent panel → OpenCode → Model for OpenCode → halugraph AI → ${models}`);
  if (options.ai?.local) out(`  Local:    the local model "${options.ai.local.name}" is a fake model server too — the last one of the same list`);
  if (parsed.brandDir !== null) out(`  Brand:    ${brandName}, from ${parsed.brandDir} (start again after a change)`);
  out(`  MCP:      ${base}/_/mcp — try it: npm run assistant:try -- ${base}${passwordMode ? ` --password ${DEV_PASSWORD_USERS[1].password}` : ''}`);
  if (parsed.fakeAgents) out(`  Agents:   only the fake ones of e2e/fake-agents — a whole conversation: npm run assistant:try -- ${base} --talk${passwordMode ? ` --password ${DEV_PASSWORD_USERS[1].password}` : ''}`);
  if (parsed.ogDir !== null) out(`  Picture:  ${parsed.ogDir} (the landing page's editor screenshot)`);
  if (parsed.downloadsDir !== null) {
    out(
      downloadsRefused === null
        ? `  Downloads: ${parsed.downloadsDir} — served (signed with a release key, or a test key in HALUGRAPH_UPDATE_KEYS)`
        : `  Downloads: ${parsed.downloadsDir} — not served: ${downloadsRefused} (a set signed with a test key needs its public key in HALUGRAPH_UPDATE_KEYS: npm run package printed it)`,
    );
  }
  if (parsed.dataDir !== null) out(`  Data:     ${parsed.dataDir}`);
  out('  Stop:     Ctrl+C (stops the workspaces and project servers it started)');
  out('');

  await (deps.waitForStop ?? waitForSignal)();
  out('halugraph-cloud dev: stopping…');
  try {
    await harness.close();
  } catch (e) {
    err(`halugraph-cloud dev: stopping failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  return 0;
}
