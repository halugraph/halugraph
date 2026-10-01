/**
 * `halugraph-cloud dev` (spec §13.11): cloud mode on a development machine — the fake GitHub and a gateway with
 * the `process` backend on http://hlg.localhost:<port>/ (previews on http://<id>.hlgpv.localhost:<port>), with
 * two fake users: alice (admin) and bob. Never a real GitHub, no Docker, no root, no isolation.
 *
 *   halugraph-cloud dev [--port <n>] [--data-dir <dir>]
 *
 * The gateway serves the project UI and the dashboard from this installation's `dist/ui` and `dist/dashboard`
 * (`npm run build`). Ctrl+C stops everything it started (workspaces, project servers).
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { CloudConfig } from './contracts';
import { appRoot as defaultAppRoot } from './entry';
import { cloudPlatformProblem } from '../shared/cloudNames';

/** The fake GitHub accounts of the dev setup. */
export const DEV_USERS: readonly { id: number; login: string; name: string }[] = [
  { id: 1001, login: 'alice', name: 'Alice' },
  { id: 1002, login: 'bob', name: 'Bob' },
];
export const DEV_ADMINS: readonly string[] = ['alice'];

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

export interface DevInstallation {
  id: number;
  account: string;
  repos: { id: number; name: string; private?: boolean; defaultBranch?: string }[];
  users: { id: number; push: boolean }[];
}

/** What runDev passes to `startCloudHarness` (src/cloud/testing/harness.ts). */
export interface DevHarnessOptions {
  users: { id: number; login: string; name: string }[];
  admins: string[];
  installations: DevInstallation[];
  config?: Partial<CloudConfig>;
  uiDir?: string;
  dashboardDir?: string;
}

export interface DevHarness {
  /** e.g. "http://hlg.localhost:43123" (with or without the trailing slash). */
  url: string;
  close(): Promise<void>;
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
}

export const DEV_USAGE = `usage: halugraph-cloud dev [--port <n>] [--data-dir <dir>]

Cloud mode on this machine for trying it out: a fake GitHub and a gateway with the
process backend on http://hlg.localhost:<port>/ — development only (no isolation).

  --port <n>        the gateway's port (default: a free one); previews use the same port
  --data-dir <dir>  keep users, sessions and workspaces in <dir> (default: a temporary folder)
  -h, --help        this text`;

type Parsed = { help: true } | { help: false; port: number | null; dataDir: string | null };

function parseArgs(argv: readonly string[]): Parsed | string {
  let port: number | null = null;
  let dataDir: string | null = null;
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
    } else if (a.startsWith('-')) return `unknown option ${a}`;
    else return `unexpected argument ${a}`;
  }
  return { help: false, port, dataDir };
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

async function importHarness(): Promise<(o: DevHarnessOptions) => Promise<DevHarness>> {
  const mod = (await import('./testing/harness')) as unknown as { startCloudHarness: (o: DevHarnessOptions) => Promise<DevHarness> };
  return mod.startCloudHarness;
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
  const root = deps.appRoot ?? defaultAppRoot();
  const exists = deps.exists ?? existsSync;
  const uiDir = join(root, 'dist', 'ui');
  const dashboardDir = join(root, 'dist', 'dashboard');
  for (const [dir, what] of [
    [uiDir, 'dist/ui (the project UI)'],
    [dashboardDir, 'dist/dashboard (the dashboard)'],
  ] as const) {
    if (!exists(join(dir, 'index.html'))) err(`halugraph-cloud dev: warning: ${what} is missing — run "npm run build" in ${root} first, or those pages answer 404`);
  }
  const config: Partial<CloudConfig> = {};
  if (parsed.port !== null) {
    config.listen = { kind: 'tcp', host: '127.0.0.1', port: parsed.port };
    config.previewPort = parsed.port;
  }
  if (parsed.dataDir !== null) config.dataDir = parsed.dataDir;
  const options: DevHarnessOptions = {
    users: DEV_USERS.map((u) => ({ ...u })),
    admins: [...DEV_ADMINS],
    installations: DEV_INSTALLATIONS.map((i) => ({ ...i, repos: i.repos.map((r) => ({ ...r })), users: i.users.map((u) => ({ ...u })) })),
    ...(Object.keys(config).length > 0 ? { config } : {}),
    uiDir,
    dashboardDir,
  };

  let harness: DevHarness;
  try {
    const start = deps.startHarness ?? (await importHarness());
    harness = await start(options);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    err(`halugraph-cloud dev: could not start: ${message}`);
    if ((e as { code?: string }).code === 'EADDRINUSE') err('halugraph-cloud dev: hint: the port is taken — pick another with --port, or leave it out for a free one');
    return 1;
  }
  const base = harness.url.replace(/\/+$/, '');
  out('');
  out('halugraph cloud mode — development only (process backend, fake GitHub, no isolation)');
  out('');
  out(`  Open:     ${base}/`);
  out(`  Sign in:  as alice (admin) or bob — the fake GitHub shows a button for each`);
  out('  GitHub:   fake repositories alice/synth-sketches, alice/drum-machine, bob/first-app (push targets)');
  out(`  Admin:    ${base}/_/admin/  (alice)`);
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
