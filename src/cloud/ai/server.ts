/**
 * `halugraph-cloud ai-broker` (spec §13.17 Secrets and environment, The broker): the process of
 * `halugraph-ai.service` (user `halugraph-ai`, not in group `halugraph`), around the broker of `broker.ts`. Linux only;
 * never root (exit 1); never with `backend: process` (exit 1 — the process backend runs the broker in-process:
 * `halugraph-cloud dev`, tests).
 *
 * * **cloud.yaml**: the unit's credential copy `$CREDENTIALS_DIRECTORY/cloud.yaml` (`LoadCredential=cloud.yaml:…`),
 *   `--config` overrides; the broker reads the total budget, prices, model and limits from it — a gateway cannot raise
 *   them. A config change needs `systemctl restart halugraph-ai`, and so does a change of the brand pack (*(brands)*: `brand:`; one that
 *   cannot be used → exit 1, as the gateway).
 * * **Google's key**: `$CREDENTIALS_DIRECTORY/gemini-api-key` (`LoadCredential=gemini-api-key:…`), opened without
 *   following a link, trimmed. Missing → the broker runs off (`no gemini-api-key credential`); empty, a control
 *   character, more than 512 bytes, or not a regular file → off (`the gemini-api-key credential is malformed`). Never a
 *   startup error, never logged, never echoed. No environment variable carries a Gemini key.
 * * **Upstream**: Google's fixed address (`GOOGLE_GEMINI_ORIGIN`, `remoteUpstream: true`, which nothing else sets; `ai preflight` calls the same address)
 *   over IPv6 (`ai.upstream_ip: ipv4` → IPv4). A test may give another upstream only if it is loopback (the fake
 *   Gemini); `remoteUpstream` is then never set.
 * * **The local model** (spec §13.17 The local model): with `ai.local`, the broker gets the fixed socket `AI_LOCAL_SOCKET`; nothing about it is
 *   checked here, a missing one only means the state `off`.
 * * **State**: `$STATE_DIRECTORY` (`StateDirectory=halugraph-ai`, default `/var/lib/halugraph-ai`, made 0700): the
 *   usage store (`usage.ts`; one that cannot be opened → the broker gets none and is off, logged) and the broker's own
 *   files (`attachments.json`, `outbox.json`, `safety-salt`).
 * * **Control socket**: `/run/halugraph-ai/control.sock` (`control.ts`); a live one → "another broker is running", exit 1.
 * * **SIGTERM / SIGINT**: control requests are refused `busy`; the broker drains (`drain(AI_DRAIN_MS)`: its
 *   listeners close — the workspaces' forwarders answer their retried 503 —, open keep-alive connections get 503
 *   `busy`, requests in flight get up to 30 s, the rest are aborted and charged as reserved); then the broker closes,
 *   the usage store is flushed (≤ 2 s), the control socket goes; exit 0. `TimeoutStopSec=40` leaves room for it.
 * * An **unhandled rejection** is logged and exits 1 at once (the control socket closed; systemd restarts the unit;
 *   reservations on disk count as spent).
 */
import { constants as fsc } from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { GOOGLE_KEY_MAX_BYTES, googleKeyProblem } from '../aiKey';
import { brandedConfig } from '../brandPack';
import { CloudConfigError, loadCloudConfig } from '../config';
import type { Clock, CloudConfig } from '../contracts';
import { AI_DRAIN_MS, createAiBroker, type AiBroker, type AiBrokerOptions } from './broker';
import { AI_LOCAL_SOCKET } from './local';
import { startControlServer, type ControlServer } from './control';
import { AI_CONTROL_SOCKET, parseControlAnswer } from './protocol';
import { openAiUsage, type AiUsageStore } from './usage';
import { GOOGLE_GEMINI_ORIGIN, upstreamOriginProblem } from './upstream';
import { AI_STATE_DIR } from './usageCli';

/**
 * How long requests in flight get at SIGTERM before they are aborted and charged as reserved (spec §13.17 The broker;
 * broker.ts).
 */
export { AI_DRAIN_MS };
/** How long the broker's close and the store's flush may take at the end (spec §13.17 The broker: ≤ 2 s). */
const FLUSH_MS = 2_000;

/** What `createAiBroker` (broker.ts) gets from the process. */
export type AiBrokerFactoryOptions = AiBrokerOptions;

/** The broker as the process drives it (`AiBroker`, broker.ts). */
export type AiBrokerProcess = Pick<AiBroker, 'control' | 'drain' | 'close'>;

export interface RunAiBrokerIo {
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** `process.getuid` (tests). */
  getuid?: () => number;
  /** `process.platform` (tests). */
  platform?: string;
  /** Resolves when the process is asked to stop (default: SIGTERM / SIGINT). */
  stopSignal?: Promise<void>;
  /** Where `unhandledRejection` is listened for (default `process`). */
  processEvents?: Pick<NodeJS.EventEmitter, 'on' | 'off'>;
  clock?: Clock;
  /** Tests: the control socket (default `AI_CONTROL_SOCKET`). */
  controlSocket?: string;
  /** Tests: the drain time (default `AI_DRAIN_MS`). */
  drainMs?: number;
  /** Tests only: the upstream (the fake Gemini) instead of Google's fixed address — loopback only (else exit 1). */
  upstream?: { origin: string; family: 4 | 6 };
  /** Tests: the local model's socket (default `AI_LOCAL_SOCKET`). */
  localSocket?: string;
  /** Tests: the broker (default broker.ts's `createAiBroker`) and the usage store (default usage.ts's `openAiUsage`). */
  createBroker?: (o: AiBrokerFactoryOptions) => Promise<AiBrokerProcess>;
  openUsage?: typeof openAiUsage;
  /** Tests: reads the brand pack (default brandPack.ts's `brandedConfig`, which takes only root's packs here). */
  brandedConfig?: typeof brandedConfig;
}

export const AI_BROKER_USAGE = [
  'usage: halugraph-cloud ai-broker [--config <cloud.yaml>]',
  '',
  "halugraph AI's broker (spec §13.17): Gemini for OpenCode in workspaces — Google's key, the budgets, one socket",
  "per running workspace. Run by halugraph-ai.service as user halugraph-ai (never root, never with backend: process).",
  '  --config <file>  cloud.yaml (default $CREDENTIALS_DIRECTORY/cloud.yaml: the unit\'s credential copy)',
  "Google's key comes from $CREDENTIALS_DIRECTORY/gemini-api-key; the usage from $STATE_DIRECTORY.",
].join('\n');

/** The key credential (module header): the key, null when there is none, 'malformed' otherwise. Never thrown, never logged. */
export async function readGeminiKey(credentialsDir: string | undefined): Promise<string | null | 'malformed'> {
  return credentialsDir ? readGeminiKeyFile(path.join(credentialsDir, 'gemini-api-key')) : null;
}

/** The same for a file named by the caller (`ai preflight --key-file`). */
export async function readGeminiKeyFile(file: string): Promise<string | null | 'malformed'> {
  let fh: FileHandle;
  try {
    fh = await fsp.open(file, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : 'malformed';
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > 4 * GOOGLE_KEY_MAX_BYTES) return 'malformed';
    const key = (await fh.readFile('utf8')).trim();
    if (googleKeyProblem(key) !== null) return 'malformed';
    return key;
  } catch {
    return 'malformed';
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Wait for `p`, but at most `ms` (an unref'd timer). */
function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

/** `halugraph-cloud ai-broker …` → the exit code. */
export async function runAiBroker(argv: readonly string[], io: RunAiBrokerIo = {}): Promise<number> {
  const out = io.stdout ?? ((l: string) => console.log(l));
  const err = io.stderr ?? ((l: string) => console.error(l));
  const env = io.env ?? process.env;
  let configPath: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      out(AI_BROKER_USAGE);
      return 0;
    } else if (a === '--config') {
      const v = argv[++i];
      if (v === undefined || v === '' || v.startsWith('--')) {
        err('halugraph-cloud ai-broker: --config needs a file');
        return 2;
      }
      configPath = v;
    } else if (a.startsWith('--config=')) configPath = a.slice('--config='.length);
    else {
      err(`halugraph-cloud ai-broker: unknown option ${JSON.stringify(a)}`);
      err(AI_BROKER_USAGE);
      return 2;
    }
  }
  if ((io.platform ?? process.platform) !== 'linux') {
    err('halugraph-cloud ai-broker: halugraph AI runs on Linux only (spec §13.17)');
    return 1;
  }
  if ((io.getuid ?? (() => process.getuid?.() ?? 0))() === 0) {
    err('halugraph-cloud ai-broker: must not run as root (halugraph-ai.service runs it as user halugraph-ai)');
    return 1;
  }
  const credentials = env.CREDENTIALS_DIRECTORY;
  if (configPath === null) {
    if (!credentials) {
      err('halugraph-cloud ai-broker: no cloud.yaml: $CREDENTIALS_DIRECTORY is not set (run it as halugraph-ai.service, or give --config)');
      return 1;
    }
    configPath = path.join(credentials, 'cloud.yaml');
  }
  let config: CloudConfig;
  try {
    // (brands, spec §13.18) the pack as the gateway reads it: a brand that does not list `site` turns the broker off
    config = (await (io.brandedConfig ?? brandedConfig)(await loadCloudConfig(configPath))).config;
  } catch (e) {
    err(`halugraph-cloud ai-broker: ${configPath}: ${e instanceof CloudConfigError ? e.message : (e as Error).message}`);
    return 1;
  }
  if (config.backend === 'process') {
    err('halugraph-cloud ai-broker: refused with backend: process — the process backend runs the broker in-process (halugraph-cloud dev, tests)');
    return 1;
  }
  let upstream: AiBrokerFactoryOptions['upstream'];
  let remote: { remoteUpstream?: true } = {};
  if (io.upstream) {
    const problem = upstreamOriginProblem(io.upstream.origin, false);
    if (problem) {
      err(`halugraph-cloud ai-broker: ${problem}`);
      return 1;
    }
    upstream = { ...io.upstream };
  } else {
    upstream = { origin: GOOGLE_GEMINI_ORIGIN, family: config.ai?.upstreamIp === 'ipv4' ? 4 : 6 };
    remote = { remoteUpstream: true };
  }
  const clock = io.clock ?? { now: () => Date.now() };
  const log = out;
  const key = await readGeminiKey(credentials);
  const stateDir = env.STATE_DIRECTORY ? env.STATE_DIRECTORY.split(':')[0] : AI_STATE_DIR;
  try {
    await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(stateDir, 0o700);
  } catch (e) {
    err(`halugraph-cloud ai-broker: the state folder ${stateDir} cannot be used: ${(e as Error).message}`);
    return 1;
  }

  const openUsage = io.openUsage ?? openAiUsage;
  let usage: AiUsageStore | null = null;
  try {
    usage = await openUsage({ dir: stateDir, clock, log, totalBudget: () => config.ai?.totalBudgetMicroUsd ?? 0 });
  } catch (e) {
    log(`ai: the usage store in ${stateDir} cannot be opened (${(e as Error).message}); halugraph AI is off`);
  }
  const createBroker = io.createBroker ?? createAiBroker;
  let broker: AiBrokerProcess;
  try {
    broker = await createBroker({ config, key, stateDir, usage, upstream, ...remote, ...(config.ai?.local ? { localSocket: io.localSocket ?? AI_LOCAL_SOCKET } : {}), clock, log, version: config.version });
  } catch (e) {
    err(`halugraph-cloud ai-broker: the broker could not start: ${(e as Error).message}`);
    await usage?.close().catch(() => undefined);
    return 1;
  }
  const socketPath = io.controlSocket ?? AI_CONTROL_SOCKET;
  let control: ControlServer;
  try {
    control = await startControlServer({ path: socketPath, broker, log });
  } catch (e) {
    err(`halugraph-cloud ai-broker: ${(e as Error).message}`);
    await waitAtMost(broker.close(), FLUSH_MS);
    await waitAtMost(usage?.close() ?? Promise.resolve(), FLUSH_MS);
    return 1;
  }

  // what the broker says of itself, once (never the key)
  const hello = parseControlAnswer('hello', await broker.control('{"verb":"hello"}').catch(() => ''));
  const stateText = !hello.ok ? 'state unknown' : hello.answer.state.on ? 'on' : `off: ${hello.answer.state.reason}`;
  out(`halugraph-cloud ai-broker ${config.version} listening on ${socketPath} — halugraph AI ${stateText}`);

  const events = io.processEvents ?? process;
  let fatal: ((e: unknown) => void) | null = null;
  const fatalSignal = new Promise<unknown>((resolve) => (fatal = resolve));
  const onRejection = (e: unknown) => fatal?.(e);
  events.on('unhandledRejection', onRejection);
  const stop =
    io.stopSignal ??
    new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
      process.once('SIGINT', () => resolve());
    });
  const ended = await Promise.race([stop.then(() => ({ fatal: false as const })), fatalSignal.then((e) => ({ fatal: true as const, e }))]);
  events.off('unhandledRejection', onRejection);

  if (ended.fatal) {
    const e = ended.e as Error | undefined;
    err(`halugraph-cloud ai-broker: an unhandled rejection: ${e?.stack ?? String(ended.e)} — exiting (systemd restarts it)`);
    await waitAtMost(control.close(), FLUSH_MS);
    await waitAtMost(broker.close(), FLUSH_MS);
    return 1;
  }
  const drainMs = io.drainMs ?? AI_DRAIN_MS;
  out(`halugraph-cloud ai-broker: stopping — requests in flight get up to ${Math.round(drainMs / 1000)} s`);
  control.stopping();
  await waitAtMost(broker.drain(drainMs), drainMs + 5_000);
  await waitAtMost(broker.close(), FLUSH_MS);
  await waitAtMost(usage?.close() ?? Promise.resolve(), FLUSH_MS);
  await control.close();
  return 0;
}
