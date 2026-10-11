/**
 * Test-only helpers for the opt-in real suites (spec §13.11, ornio only, run by the operator with the owner's
 * approval): why a suite is skipped, a run id, running one container with the workspace options to the end, and the
 * guard runner the root network suite sends every command through (`guardedNetRunner`). Everything a real suite
 * creates is labelled `org.halugraph.test=<run id>`, uses workspace numbers from 900000 (uids from uid_base + 900000),
 * and is removed by `removeLabelled` in `afterAll`. Never imported by product code.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createDockerClient, demuxDockerStream, LABEL_TEST, type ContainerInspect, type ContainerSpec, type DockerClient } from './docker';
import type { CommandResult, CommandRunner } from './runner';
import { realNetnsIdentity, type NetnsId, type NetnsIdentity } from './shaping';

/** Why a real suite cannot run here, or null. */
export function realSkipReason(flag: 'HALUGRAPH_TEST_DOCKER' | 'HALUGRAPH_TEST_LOOP' | 'HALUGRAPH_TEST_NET', env: NodeJS.ProcessEnv = process.env): string | null {
  if (env[flag] !== '1') return `set ${flag}=1 to run it (ornio only, with the owner's approval)`;
  if (process.platform !== 'linux') return 'cloud mode is Linux-only (spec §13)';
  if (flag === 'HALUGRAPH_TEST_LOOP') return process.getuid?.() === 0 ? null : 'not root (loop devices and mounts need root)';
  try {
    fs.accessSync('/var/run/docker.sock', fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return 'not in the docker group';
  }
  return null;
}

export const newRunId = () => `real-${randomBytes(4).toString('hex')}`;

/** How many workspace numbers one run may use: `testSeq(0)` … `testSeq(TEST_SEQ_SPAN - 1)`. */
export const TEST_SEQ_SPAN = 2_000;
/**
 * A run's first test workspace number from a 16-bit random draw: even, 900000 … 997998, so that base + k stays within
 * MAX_SEQ (999999) for every k below TEST_SEQ_SPAN, and `hlg<base + k>` is a bridge `guardedNetRunner` accepts.
 */
export const testSeqBase = (draw: number) => 900_000 + (draw % 49_000) * 2;
/** Drawn once per run (per test file): two workspaces of one run never share a number. */
const runSeqBase = testSeqBase(randomBytes(2).readUInt16BE(0));

/** The k-th workspace number of this test run: 900000 + … + k (spec §13.11), 0 ≤ k < TEST_SEQ_SPAN. */
export function testSeq(k: number): number {
  if (!Number.isInteger(k) || k < 0 || k >= TEST_SEQ_SPAN) throw new Error(`testSeq: k must be a whole number from 0 to ${TEST_SEQ_SPAN - 1}, not ${k}`);
  return runSeqBase + k;
}

/** The image a real suite uses (HALUGRAPH_TEST_IMAGE, default halugraph-workspace:<package version>). */
export function testImageVersion(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HALUGRAPH_TEST_IMAGE_VERSION) return env.HALUGRAPH_TEST_IMAGE_VERSION;
  const pkg = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
  return pkg.version;
}

export async function removeLabelled(docker: DockerClient, runId: string): Promise<void> {
  for (const c of await docker.listContainers(`${LABEL_TEST}=${runId}`, true)) await docker.removeContainer(c.Id).catch(() => undefined);
  for (const n of await docker.listNetworks(`${LABEL_TEST}=${runId}`)) await docker.removeNetwork(n.Id).catch(() => undefined);
}

/** Create, attach, start, feed `stdin`, collect stdout until exit (or `timeoutMs`, then kill); inspect; keep it. */
export async function runToEnd(docker: DockerClient, name: string, spec: ContainerSpec, o: { stdin?: Buffer; timeoutMs?: number } = {}): Promise<{ id: string; stdout: string; exitCode: number; inspect: ContainerInspect | null }> {
  const s: ContainerSpec = { ...spec, AttachStdin: true, AttachStdout: true, AttachStderr: true, OpenStdin: true, StdinOnce: true, HostConfig: { ...spec.HostConfig, AutoRemove: false } };
  const id = await docker.createContainer(name, s);
  const sock = await docker.attach(id);
  const done = docker.wait(id, 'next-exit');
  await docker.startContainer(id);
  sock.end(o.stdin ?? Buffer.alloc(0));
  const { stdout, stderr } = demuxDockerStream(sock);
  stderr.resume();
  const chunks: Buffer[] = [];
  const reading = (async () => {
    for await (const c of stdout) if (chunks.reduce((n, b) => n + b.length, 0) < 1024 * 1024) chunks.push(c as Buffer);
  })().catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), o.timeoutMs ?? 120_000)));
  let exitCode = -1;
  const r = await Promise.race([done, timeout]);
  clearTimeout(timer);
  if (r === 'timeout') await docker.killContainer(id);
  else exitCode = r;
  await reading;
  return { id, stdout: Buffer.concat(chunks).toString('utf8'), exitCode, inspect: await docker.inspectContainer(id) };
}

export const realDocker = () => createDockerClient();

/** The flags a `tc` / `ip` may start with in the guard's eyes (iproute2: statistics, JSON, one line, IPv4): none changes anything. */
const GUARD_FLAGS = new Set(['-s', '-j', '-o', '-4']);
/** A test workspace's bridge (workspace numbers from 900000, spec §13.11): the only host device the guard lets tc change. */
const TEST_BRIDGE_RE = /^hlg9[0-9]{5}$/;
/** tc's shared filter blocks: a block reaches every device bound to it, not only the one a command names. */
const SHARED_BLOCK_WORDS = new Set(['block', 'ingress_block', 'egress_block']);
/** Inside the namespace: a word that would reach another one (`ip netns …` / `ip net …`, `netns`, `link-netns`, `link-netnsid`). */
const OTHER_NETNS_RE = /^net|netns/i;

/** The leading flags of a `tc` / `ip` argv and the rest; a flag the guard does not know is named instead. */
function iprouteArgv(args: readonly string[]): { rest: readonly string[] } | { flag: string } {
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) if (!GUARD_FLAGS.has(args[i])) return { flag: args[i] };
  return { rest: args.slice(i) };
}

/** A `tc` / `ip` that only reads: `-V` alone, or `<object> show|list …` after the flags of `GUARD_FLAGS`. */
function readOnly(args: readonly string[]): boolean {
  if (args.length === 1 && args[0] === '-V') return true;
  const a = iprouteArgv(args);
  return 'rest' in a && a.rest.length >= 2 && (a.rest[1] === 'show' || a.rest[1] === 'list');
}

/**
 * A runner for the root real suites that refuses (exit 255, nothing run, the line recorded in `refused`) whatever
 * could change the host's own network: `nsenter` only as `--net=<allow.netns()>` (non-null) into a namespace file whose
 * inode is neither this process's nor init's (`/proc/self/ns/net`, `/proc/1/ns/net`; an identity error refuses), then
 * `tc` / `ip` only; outside nsenter, `tc` that changes something only with `dev <allow.bridge>`, `ip` that changes
 * something never; any other file never. Read-only `tc` / `ip` (`-V`, `<obj> show|list …`, `-s`/`-j`/`-o`/`-4` flags
 * first) pass anywhere.
 *
 * Stricter than that in three places, each a way out of what it names: `allow.bridge` must be a test workspace's
 * (`hlg<900000…>`, else it throws at once); a host `tc` change names no device but the bridge (every `dev`) and no
 * shared block (`block`, `ingress_block`, `egress_block`); inside the namespace `tc` / `ip` take only the read-only
 * flags (no `-n` / `-netns` / `-all` / `-b` batch file) and no word that reaches another namespace (`ip netns …`,
 * `netns`, `link-netns`, `link-netnsid`). The identities (`allow.identity`, default `realNetnsIdentity`) are read at
 * every nsenter, never cached, and compared by inode alone (the same inode on another device refuses too).
 */
export function guardedNetRunner(inner: CommandRunner, allow: { bridge: string; netns: () => string | null; identity?: NetnsIdentity }): CommandRunner & { refused: string[] } {
  if (!TEST_BRIDGE_RE.test(allow.bridge)) throw new Error(`guardedNetRunner: not a test workspace's bridge (hlg<900000…>): ${JSON.stringify(allow.bridge)}`);
  const identityOf = allow.identity ?? realNetnsIdentity;
  const identity = async (file: string): Promise<NetnsId> => {
    try {
      return await identityOf(file);
    } catch (e) {
      return { error: (e as Error).message };
    }
  };
  const refused: string[] = [];

  /** Why `nsenter args` is refused, or null. */
  async function nsenterProblem(args: readonly string[]): Promise<string | null> {
    const p = allow.netns();
    if (!p) return 'no namespace is allowed yet (the test has no container key)';
    if (args[0] !== `--net=${p}`) return `nsenter only as --net=${p} (one word), then tc or ip`;
    const prog = args[1];
    if (prog !== 'tc' && prog !== 'ip') return `nsenter runs only tc or ip, not ${prog ?? 'nothing'}`;
    const innerArgs = args.slice(2);
    if (!(innerArgs.length === 1 && innerArgs[0] === '-V')) {
      const a = iprouteArgv(innerArgs);
      if ('flag' in a) return `the flag ${a.flag} of ${prog} inside the namespace`;
      const out = a.rest.find((w) => OTHER_NETNS_RE.test(w));
      if (out !== undefined) return `${prog} ${out}: it would reach another namespace`;
    }
    // read at every call: the key's namespace now, against this process's and init's
    const [file, self, init] = await Promise.all([identity(p), identity('/proc/self/ns/net'), identity('/proc/1/ns/net')]);
    if ('error' in file) return `${p}: ${file.error}`;
    if ('error' in self) return `/proc/self/ns/net: ${self.error}`;
    if ('error' in init) return `/proc/1/ns/net: ${init.error}`;
    if (file.ino === self.ino) return `${p} is this process's own network namespace`;
    if (file.ino === init.ino) return `${p} is init's network namespace`;
    return null;
  }

  /** Why a host-side `tc` / `ip` is refused, or null. */
  function hostProblem(file: 'tc' | 'ip', args: readonly string[]): string | null {
    if (readOnly(args)) return null;
    if (file === 'ip') return 'ip that changes something on the host';
    const a = iprouteArgv(args);
    if ('flag' in a) return `the flag ${a.flag} of tc`;
    const devs: (string | undefined)[] = a.rest.flatMap((w, i) => (w === 'dev' ? [a.rest[i + 1]] : []));
    if (devs.length === 0) return `tc that changes something without dev ${allow.bridge}`;
    const wrong = devs.findIndex((d) => d !== allow.bridge);
    if (wrong >= 0) return `tc that changes something on dev ${devs[wrong] ?? '(none)'}, not ${allow.bridge}`;
    const block = a.rest.find((w) => SHARED_BLOCK_WORDS.has(w));
    if (block !== undefined) return `tc with a shared block (${block}): it reaches other devices`;
    return null;
  }

  return {
    refused,
    async run(file, args, o): Promise<CommandResult> {
      const why = file === 'nsenter' ? await nsenterProblem(args) : file === 'tc' || file === 'ip' ? hostProblem(file, args) : `${file} is not tc, ip or nsenter`;
      if (why === null) return inner.run(file, args, o);
      const line = [file, ...args].join(' ');
      refused.push(line);
      return { code: 255, stdout: '', stderr: `guardedNetRunner: refused ${line}: ${why}` };
    },
  };
}
