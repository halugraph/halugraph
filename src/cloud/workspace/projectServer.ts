/**
 * `halugraph-cloud project-server <spec.json> [--exit-with-stdin]` (internal; spec §13.1): the §5 server for one
 * project in hosted mode, started by the supervisor (runner.ts). It reads the spec file (`ProjectServerSpec`),
 * calls `startServer({ root, host: '127.0.0.1', port: 0, previewPort: 0, open: false, uiDir: null,
 * allowOrigins: [publicOrigin], maxAttachmentMb, hosted: { info, previewBaseUrl, codexSandbox, push?, agentFiles,
 * dismissAgentFiles } })` (*(M7, zip)* the agent-files record, agentFiles.ts) and prints
 * one line on stdout once listening:
 *
 *   {"ready":{"port":N,"previewPort":M,"terminalToken":"…"}}
 *
 * or, when a server already runs for the project (started from a terminal; exit code 3 like `halugraph`, §5.2),
 * `{"alreadyRunning":{"pid":N,"url":"…"}}`; any other failure prints `{"error":{"message","hint"?}}` (exit 1).
 * It stops cleanly on SIGTERM / SIGINT, on `POST /api/shutdown`, and — with `--exit-with-stdin` — when its
 * stdin pipe ends (the supervisor is gone).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { AlreadyRunningError, StartupError, startServer, type HostedStartOptions, type RunningServer, type StartOptions } from '../../server/server';
import { readAgentFilesRecord, removeAgentFilesRecord } from './agentFiles';
import { asStartOptions, TERMINAL_TOKEN_RE } from './protocol';
import type { ProjectServerSpec } from './runner';

/** Validate a spec file's JSON; a string is the problem. */
export function parseProjectServerSpec(v: unknown): ProjectServerSpec | string {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return 'the spec is not a JSON object';
  const s = v as Record<string, unknown>;
  if (typeof s.root !== 'string' || !path.isAbsolute(s.root)) return 'root must be an absolute path';
  const hosted = s.hosted as { project?: unknown } | undefined;
  const slug = typeof hosted?.project === 'string' ? hosted.project : '';
  const checked = asStartOptions(s, slug);
  if (!checked.ok) return checked.error;
  const { hosted: info, previewBaseUrl, publicOrigin, maxAttachmentMb, codexSandbox, push } = checked.value;
  const out: ProjectServerSpec = { root: s.root, hosted: info, previewBaseUrl, publicOrigin, maxAttachmentMb, codexSandbox };
  if (push !== undefined) out.push = push;
  return out;
}

/** The StartOptions of a hosted project server (spec §13.1). */
export function hostedStartOptions(spec: ProjectServerSpec, log: (line: string) => void): StartOptions {
  // *(M7, zip; spec §11.6, §13.15 Agent files)* the launcher's note of an imported project, and Hide this note
  const hosted: HostedStartOptions = { info: spec.hosted, previewBaseUrl: spec.previewBaseUrl, codexSandbox: spec.codexSandbox, agentFiles: readAgentFilesRecord, dismissAgentFiles: removeAgentFilesRecord };
  // auth: password: Push runs in the workspace — the server serves remote / push / pull itself (spec §13.8)
  if (spec.push !== undefined) hosted.push = spec.push;
  return {
    root: spec.root,
    host: '127.0.0.1',
    port: 0,
    explicitPort: true,
    previewPort: 0,
    open: false,
    uiDir: null,
    allowOrigins: [spec.publicOrigin],
    maxAttachmentMb: spec.maxAttachmentMb,
    hosted,
    log,
  };
}

/** The terminal token of a running server (`RunningServer.terminalToken`) when it has the shape the gateway accepts. */
export function terminalTokenOf(server: RunningServer): string | null {
  const token: unknown = server.terminalToken;
  return typeof token === 'string' && TERMINAL_TOKEN_RE.test(token) ? token : null;
}

export interface ProjectServerDeps {
  start?: (opts: StartOptions) => Promise<RunningServer>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Arm a 3 s force-exit after the stop (default true; false when called in-process by a test). */
  forceExit?: boolean;
}

/** `halugraph-cloud project-server <spec.json> [--exit-with-stdin]` → exit code. */
export async function runProjectServer(argv: readonly string[], deps: ProjectServerDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const fail = (message: string, hint?: string, code = 1): number => {
    out(JSON.stringify({ error: hint ? { message, hint } : { message } }));
    err(`halugraph-cloud project-server: ${message}${hint ? `\n  hint: ${hint}` : ''}`);
    return code;
  };
  const file = argv[0];
  const rest = argv.slice(1);
  if (!file || file.startsWith('--') || rest.some((a) => a !== '--exit-with-stdin')) return fail('usage: halugraph-cloud project-server <spec.json> [--exit-with-stdin]', undefined, 2);
  const exitWithStdin = rest.includes('--exit-with-stdin');

  let spec: ProjectServerSpec;
  try {
    const parsed = parseProjectServerSpec(JSON.parse(await fsp.readFile(file, 'utf8')) as unknown);
    if (typeof parsed === 'string') return fail(`invalid spec ${file}: ${parsed}`);
    spec = parsed;
  } catch (e) {
    return fail(`cannot read the spec ${file}: ${(e as Error).message}`);
  }

  let server: RunningServer;
  try {
    server = await (deps.start ?? startServer)(hostedStartOptions(spec, (line) => err(line)));
  } catch (e) {
    if (e instanceof AlreadyRunningError) {
      out(JSON.stringify({ alreadyRunning: { pid: e.pid, url: e.url } }));
      err(e.message);
      return 3;
    }
    if (e instanceof StartupError) return fail(e.message, e.hint);
    return fail((e as Error)?.message ?? String(e));
  }
  const token = terminalTokenOf(server);
  if (!token) {
    await server.close();
    return fail('the project server has no usable terminal token');
  }
  const port = Number(new URL(server.url).port);
  const previewPort = Number(new URL(server.previewBaseUrl).port);
  out(JSON.stringify({ ready: { port, previewPort, terminalToken: token } }));

  const stop = (): void => void server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const stdin = process.stdin;
  if (exitWithStdin) {
    stdin.on('end', stop);
    stdin.on('close', stop);
    stdin.on('error', stop);
    stdin.resume();
  }
  await server.closed;
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  if (exitWithStdin) {
    stdin.off('end', stop);
    stdin.off('close', stop);
    stdin.destroy();
  }
  if (deps.forceExit !== false) setTimeout(() => process.exit(0), 3000).unref();
  return 0;
}
