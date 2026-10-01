/**
 * Test-only helpers for the opt-in real suites (spec §13.11, ornio only, run by the operator with the owner's
 * approval): why a suite is skipped, a run id, and running one container with the workspace options to the end.
 * Everything a real suite creates is labelled `org.halugraph.test=<run id>`, uses workspace numbers from 900000
 * (uids from uid_base + 900000), and is removed by `removeLabelled` in `afterAll`. Never imported by product code.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createDockerClient, demuxDockerStream, LABEL_TEST, type ContainerInspect, type ContainerSpec, type DockerClient } from './docker';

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

/** A workspace number for a test run: 900000 + k (spec §13.11). */
export const testSeq = (k: number) => 900_000 + (randomBytes(2).readUInt16BE(0) % 50_000) * 2 + k;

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
