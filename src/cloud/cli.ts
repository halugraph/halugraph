/**
 * `halugraph-cloud <subcommand> …` (spec §13.1): the second binary, started by `bin/halugraph-cloud.js` (bundled as
 * `dist/server/cloud.mjs`). Each subcommand lives in its own module, loaded on demand (a `workspace` or `job` child
 * never loads the gateway). Every `runX(argv)` returns the exit code.
 *
 * *(installers)* `downloads --check <dir> [--release <R>]` (`gateway/downloads.ts` `runDownloads`): reads a
 * `dist/downloads/` folder exactly as the gateway would; it takes no `--config`.
 *
 * *(brands, spec §13.18)* `brand check <dir>` (`brandCli.ts` `runBrandCli`): a brand pack, read as the gateway would; no
 * `--config` either.
 *
 * *(halugraph AI, spec §13.17)* `ai-broker` (`ai/server.ts` `runAiBroker`): the broker service
 * (`halugraph-ai.service`, user `halugraph-ai`; its cloud.yaml is the unit's credential copy, `--config` overrides);
 * `ai usage [--day D] [--json]` (`ai/usageCli.ts` `runAiUsage`): one day of its usage, read-only, as root;
 * `ai preflight --key-file F` (`ai/preflightCli.ts` `runAiPreflight`): the owner's check of the configured models at Google.
 *
 * Windows: exit 1 with `cloudPlatformProblem` (cloud mode runs on Linux; the process backend also on macOS). An unknown
 * subcommand → exit 2.
 */
import { cloudPlatformProblem } from '../shared/cloudNames';

type Runner = (argv: string[]) => Promise<number>;
type Loader = () => Promise<Runner>;

export const CLOUD_SUBCOMMANDS = ['gateway', 'wsd', 'workspace', 'project-server', 'job', 'doctor', 'acl', 'users', 'cdkeys', 'audit', 'workspaces', 'sites', 'volume', 'downloads', 'brand', 'ai-broker', 'ai', 'dev'] as const;
export type CloudSubcommand = (typeof CLOUD_SUBCOMMANDS)[number];

/** Literal dynamic imports (the bundler follows them). */
export const DEFAULT_LOADERS: Record<CloudSubcommand, Loader> = {
  gateway: async () => (await import('./gateway/server')).runGateway,
  wsd: async () => (await import('./wsd/server')).runWsd,
  workspace: async () => (await import('./workspace/supervisor')).runSupervisor,
  'project-server': async () => (await import('./workspace/projectServer')).runProjectServer,
  job: async () => (await import('./job/job')).runJob,
  doctor: async () => (await import('./doctor')).runDoctor,
  acl: async () => (await import('./auth/cli')).runAclCli,
  users: async () => (await import('./auth/cli')).runUsersCli,
  cdkeys: async () => (await import('./auth/cdkeysCli')).runCdkeysCli,
  audit: async () => (await import('./auth/cli')).runAuditCli,
  workspaces: async () => (await import('./gateway/workspacesCli')).runWorkspacesCli,
  sites: async () => (await import('./gateway/sitesCli')).runSitesCli,
  volume: async () => (await import('./wsd/volumeCli')).runVolumeCli,
  downloads: async () => (await import('./gateway/downloads')).runDownloads,
  brand: async () => (await import('./brandCli')).runBrandCli,
  'ai-broker': async () => (await import('./ai/server')).runAiBroker,
  ai: async () => (await import('./ai/usageCli')).runAiUsage,
  dev: async () => (await import('./dev')).runDev,
};

const DESCRIPTIONS: Record<CloudSubcommand, string> = {
  gateway: 'the web front: login, dashboard, UI files, routing, previews (halugraph-gateway.service)',
  wsd: 'the privileged workspace daemon on its unix socket (halugraph-wsd.service)',
  workspace: 'the supervisor inside a workspace (internal)',
  'project-server': 'one hosted project server (internal)',
  job: 'one push / pull / import job (internal)',
  doctor: 'check the host, the configuration and the deployment [--json] [--slow]',
  acl: 'acl check [file]: validate the ACL; acl passwd <login> [--role admin]: add a user or set a password, acl hash: a password hash (auth: password)',
  users: 'users {list,revoke,rebind,retire}; users {passwd,delete}: accounts made with a CD-Key',
  cdkeys: 'cdkeys {create,list,revoke}: the CD-Keys people sign up with (auth: password, signup: in cloud.yaml)',
  audit: 'audit verify: check the audit chain',
  workspaces: 'workspaces {list,stop,stop-all}',
  sites: "sites {list,unpublish,block,unblock,featured,pin,unpin,rebuild-index}: published sites, their takedowns and the Featured page's pins (spec §13.13, §13.16)",
  volume: 'volume {check,shrink}',
  downloads: 'downloads --check <dir> [--release <R>]: check the desktop packages as the gateway reads them (spec §13.14); release.sh runs it',
  brand: "brand check <dir> [--strict] [--json]: check a brand pack, cloud.yaml's brand: (spec §13.18)",
  'ai-broker': "halugraph AI's broker: Gemini for OpenCode in workspaces, Google's key, the budgets (halugraph-ai.service, spec §13.17)",
  ai: 'ai usage [--day YYYY-MM-DD] [--json]: one UTC day of halugraph AI usage, read-only (root); ai preflight --key-file <file>: ask Google whether the models of cloud.yaml work (costs a little)',
  dev: 'a development gateway on hlg.localhost with two fake users: a fake GitHub, or passwords with --auth password',
};

export function cloudUsage(): string {
  const width = Math.max(...CLOUD_SUBCOMMANDS.map((s) => s.length));
  return [
    'usage: halugraph-cloud <subcommand> [options]',
    '',
    'Cloud mode (spec §13). Every subcommand takes --config <cloud.yaml> (default /etc/halugraph/cloud.yaml)',
    'except workspace, project-server, downloads and brand (ai-broker: the unit\'s copy, $CREDENTIALS_DIRECTORY/cloud.yaml). Subcommands:',
    ...CLOUD_SUBCOMMANDS.map((s) => `  ${s.padEnd(width)}  ${DESCRIPTIONS[s]}`),
  ].join('\n');
}

export interface RunOptions {
  /** Node's `process.platform` (tests). */
  platform?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Subcommand modules (tests). */
  loaders?: Partial<Record<string, Loader>>;
}

export async function run(argv: string[], o: RunOptions = {}): Promise<number> {
  const out = o.stdout ?? ((l: string) => console.log(l));
  const err = o.stderr ?? ((l: string) => console.error(l));
  const problem = cloudPlatformProblem(o.platform ?? process.platform);
  if (problem) {
    err(problem);
    return 1;
  }
  const [sub, ...rest] = argv;
  if (sub === undefined) {
    err(cloudUsage());
    return 2;
  }
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    out(cloudUsage());
    return 0;
  }
  const loaders: Partial<Record<string, Loader>> = { ...DEFAULT_LOADERS, ...o.loaders };
  const load = (CLOUD_SUBCOMMANDS as readonly string[]).includes(sub) ? loaders[sub] : undefined;
  if (!load) {
    err(`halugraph-cloud: unknown subcommand ${JSON.stringify(sub)}`);
    err(cloudUsage());
    return 2;
  }
  try {
    const runner = await load();
    return await runner(rest);
  } catch (e) {
    err(`halugraph-cloud ${sub}: ${(e as Error)?.message ?? String(e)}`);
    return 1;
  }
}
