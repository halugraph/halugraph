/**
 * The job protocol (spec §13.8 steps 5–7): what `wsd` (or, with the process backend, the gateway's stand-in)
 * writes to a job's stdin and reads from its stdout.
 *
 *   stdin   one JSON line `JobWireRequest` (≤ 64 KiB), then — push only — the bundle until EOF (≤ 2 GiB)
 *   stdout  one JSON line `JobWireResult`; for pull / import with `ok: true` it carries `bundleBytes: N` and
 *           exactly N bytes of bundle follow
 *
 * The token travels only in the request line; nothing of it is ever in a result, an argument or a file.
 *
 * "Push as a new branch" (spec §13.8 steps 3–6): `sourceBranch` (push only) names the branch inside the bundle; the
 * job fetches `refs/heads/<sourceBranch>:refs/heads/<branch>` and pushes `<branch>`. `jobOutcomeOf` is how wsd (and
 * its process-backend stand-in) turns a result into the `JobOutcome` it hands on: a pull / import names the branch
 * it fetched (for an import with branch '' the default branch the job found), never another one.
 */
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import { PassThrough } from 'node:stream';
import type { GitErrorCode } from '../../shared/api';
import { isValidBranchName } from '../../shared/cloudNames';
import type { JobOutcome } from '../contracts';

export const MAX_JOB_LINE_BYTES = 64 * 1024;
/** Largest bundle in either direction (spec §13.8). */
export const MAX_BUNDLE_BYTES = 2 * 1024 ** 3;

export type JobKind = 'push' | 'pull' | 'import';

export interface JobWireRequest {
  /** The installation token (≤ 1 h, one repository, contents: write). */
  token: string;
  /** e.g. "https://github.com" (no trailing slash). */
  gitUrl: string;
  /** "owner/repo". */
  repo: string;
  /** refs/heads/<branch>; for import "" means the repository's default branch. */
  branch: string;
  /** push only: the branch inside the bundle when it differs from `branch` ("Push as a new branch"). */
  sourceBranch?: string;
  kind: JobKind;
  /** Process backend only (the fake GitHub on http://127.0.0.1): also allow plain http. */
  insecureHttp?: boolean;
}

export interface JobWireResult {
  ok: boolean;
  /** push: the remote branch before (null for a new branch). */
  old?: string | null;
  /** push: the pushed commit; pull / import: the fetched commit. */
  new?: string;
  /** import: the branch that was fetched (the default branch when none was given). */
  branch?: string;
  rejected?: boolean;
  code?: GitErrorCode;
  error?: string;
  /** pull / import: the bundle that follows. */
  bundleBytes?: number;
}

const TOKEN_RE = /^[A-Za-z0-9_.-]{1,1024}$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ERROR_CODES: readonly GitErrorCode[] = [
  'no-git',
  'no-remote',
  'no-target',
  'detached-head',
  'nothing-to-push',
  'busy',
  'rejected',
  'auth-required',
  'auth-failed',
  'dirty',
  'merge-conflict',
  'repo-missing',
  'not-a-project',
  'full',
  'timeout',
  'failed',
];

export function isValidGitUrl(url: string, insecureHttp: boolean): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && !(insecureHttp && u.protocol === 'http:')) return false;
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.pathname !== '/' && u.pathname !== '') return false;
  if (url.endsWith('/')) return false;
  return /^[A-Za-z0-9.:[\]-]+$/.test(u.host);
}

export function isValidRepo(repo: string): boolean {
  if (!REPO_RE.test(repo)) return false;
  const name = repo.split('/')[1];
  return name !== '.' && name !== '..' && !/\.git$/i.test(name);
}

/** Parse and validate a request line; every field is checked, unknown keys are refused. */
export function parseJobRequest(line: string): { ok: true; request: JobWireRequest } | { ok: false; error: string } {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { ok: false, error: 'the request line is not JSON' };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'the request is not an object' };
  const r = v as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!['token', 'gitUrl', 'repo', 'branch', 'sourceBranch', 'kind', 'insecureHttp'].includes(k)) return { ok: false, error: `unknown field ${JSON.stringify(k)}` };
  if (r.kind !== 'push' && r.kind !== 'pull' && r.kind !== 'import') return { ok: false, error: 'kind must be push, pull or import' };
  if (r.insecureHttp !== undefined && typeof r.insecureHttp !== 'boolean') return { ok: false, error: 'insecureHttp must be a boolean' };
  const insecureHttp = r.insecureHttp === true;
  if (typeof r.token !== 'string' || !TOKEN_RE.test(r.token)) return { ok: false, error: 'token is missing or malformed' };
  if (typeof r.gitUrl !== 'string' || !isValidGitUrl(r.gitUrl, insecureHttp)) return { ok: false, error: 'gitUrl must be an https origin' };
  if (typeof r.repo !== 'string' || !isValidRepo(r.repo)) return { ok: false, error: 'repo must be owner/name' };
  if (typeof r.branch !== 'string') return { ok: false, error: 'branch must be a string' };
  if (!(r.branch === '' && r.kind === 'import') && !isValidBranchName(r.branch)) return { ok: false, error: 'branch is not a valid branch name' };
  if (r.sourceBranch !== undefined) {
    if (r.kind !== 'push') return { ok: false, error: 'sourceBranch is for a push only' };
    if (typeof r.sourceBranch !== 'string' || !isValidBranchName(r.sourceBranch)) return { ok: false, error: 'sourceBranch is not a valid branch name' };
  }
  const sourceBranch = r.sourceBranch as string | undefined;
  return { ok: true, request: { token: r.token, gitUrl: r.gitUrl, repo: r.repo, branch: r.branch, ...(sourceBranch !== undefined ? { sourceBranch } : {}), kind: r.kind, ...(insecureHttp ? { insecureHttp } : {}) } };
}

export function encodeJobRequest(r: JobWireRequest): string {
  return JSON.stringify(r) + '\n';
}

/** Parse a result line from an (untrusted) job; null when it is not a well-formed result. */
export function parseJobResult(line: string): JobWireResult | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  return asJobResult(v);
}

/** The well-formed fields of an (untrusted) result that was already parsed; null when it is not a result. */
export function asJobResult(v: unknown): JobWireResult | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (typeof r.ok !== 'boolean') return null;
  const out: JobWireResult = { ok: r.ok };
  if (r.old === null) out.old = null;
  else if (typeof r.old === 'string' && SHA_RE.test(r.old)) out.old = r.old;
  if (typeof r.new === 'string' && SHA_RE.test(r.new)) out.new = r.new;
  if (typeof r.branch === 'string' && isValidBranchName(r.branch)) out.branch = r.branch;
  if (r.rejected === true) out.rejected = true;
  if (typeof r.code === 'string' && (ERROR_CODES as readonly string[]).includes(r.code)) out.code = r.code as GitErrorCode;
  if (typeof r.error === 'string') out.error = Array.from(stripControls(r.error)).slice(0, 500).join('');
  if (r.bundleBytes !== undefined) {
    if (typeof r.bundleBytes !== 'number' || !Number.isSafeInteger(r.bundleBytes) || r.bundleBytes < 0 || r.bundleBytes > MAX_BUNDLE_BYTES) return null;
    out.bundleBytes = r.bundleBytes;
  }
  if (out.ok && r.bundleBytes !== undefined && out.new === undefined) return null;
  return out;
}

/**
 * The `JobOutcome` for a job's result (spec §13.8): push → old / new / rejected; pull / import → the branch it
 * fetched: the one asked for, or — import with branch '' — the default branch the job found. A successful pull /
 * import that names no branch (where one is needed) or another branch than the one asked for is a failure.
 */
export function jobOutcomeOf(asked: { kind: JobKind; branch: string }, res: JobWireResult): JobOutcome {
  const out: JobOutcome = { ok: res.ok };
  if (res.old !== undefined) out.old = res.old;
  if (res.new !== undefined) out.new = res.new;
  if (res.rejected) out.rejected = true;
  if (asked.kind !== 'push') {
    const branch = res.branch ?? (res.ok && asked.branch !== '' ? asked.branch : undefined);
    if (res.ok && branch === undefined) return { ok: false, code: 'failed', error: 'the job did not say which branch it fetched' };
    if (res.ok && asked.branch !== '' && branch !== asked.branch) return { ok: false, code: 'failed', error: 'the job fetched another branch than the one asked for' };
    if (branch !== undefined) out.branch = branch;
  }
  if (res.code) out.code = res.code;
  if (res.error) out.error = res.error;
  if (!out.ok && !out.code) out.code = 'failed';
  return out;
}

/** Control characters (a line break could forge a journal line) become one space each run. */
export function stripControls(text: string): string {
  let out = '';
  let space = false;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    const ctl = c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029;
    if (ctl) {
      if (!space) out += ' ';
      space = true;
    } else {
      out += ch;
      space = false;
    }
  }
  return out;
}

export function encodeJobResult(r: JobWireResult): string {
  return JSON.stringify(r) + '\n';
}

/**
 * Read one line (without the newline) of at most `maxBytes` from `stream`; what was read past it is pushed back
 * (`unshift`) so the caller can keep reading the stream. null when the stream ended first; an error when the
 * line is too long.
 */
export async function readLine(stream: Readable, maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    let chunk: Buffer | null = stream.read() as Buffer | null;
    if (chunk === null) {
      if (stream.readableEnded || stream.destroyed) return null;
      await new Promise<void>((resolve) => {
        const done = () => {
          for (const ev of ['readable', 'end', 'close', 'error']) stream.off(ev, done);
          resolve();
        };
        for (const ev of ['readable', 'end', 'close', 'error']) stream.on(ev, done);
      });
      continue;
    }
    if (typeof chunk === 'string') chunk = Buffer.from(chunk);
    const nl = chunk.indexOf(0x0a);
    if (nl >= 0) {
      chunks.push(chunk.subarray(0, nl));
      size += nl;
      if (size > maxBytes) throw new Error('the line is too long');
      const rest = chunk.subarray(nl + 1);
      if (rest.length > 0) stream.unshift(rest);
      return Buffer.concat(chunks).toString('utf8');
    }
    chunks.push(chunk);
    size += chunk.length;
    if (size > maxBytes) throw new Error('the line is too long');
  }
}

/**
 * Exactly `n` bytes of `stream` as a new Readable (errors if the stream ends early); the source is paused when
 * the consumer is slow.
 */
export function takeBytes(stream: Readable, n: number): Readable {
  const out = new PassThrough();
  let left = n;
  if (left === 0) {
    out.end();
    return out;
  }
  const onData = (chunk: Buffer) => {
    if (left <= 0) return;
    const part = chunk.length > left ? chunk.subarray(0, left) : chunk;
    left -= part.length;
    if (chunk.length > part.length) stream.unshift(chunk.subarray(part.length));
    const ok = out.write(part);
    if (left === 0) {
      cleanup();
      out.end();
      return;
    }
    if (!ok) {
      stream.pause();
      out.once('drain', () => stream.resume());
    }
  };
  const onEnd = () => {
    cleanup();
    if (left > 0) out.destroy(new Error(`the bundle ended ${left} bytes early`));
  };
  const onError = (e: Error) => {
    cleanup();
    out.destroy(e);
  };
  const cleanup = () => {
    stream.off('data', onData);
    stream.off('end', onEnd);
    stream.off('error', onError);
    stream.off('close', onEnd);
  };
  stream.on('data', onData);
  stream.on('end', onEnd);
  stream.on('close', onEnd);
  stream.on('error', onError);
  out.on('close', () => {
    if (left > 0) {
      cleanup();
      stream.destroy();
    }
  });
  return out;
}

/** Write the request line, then (push) pipe the bundle, then end stdin. Rejects when writing fails. */
export async function writeJobInput(stdin: Writable, request: JobWireRequest, bundle: Readable | null): Promise<void> {
  const w = (data: string | Buffer) =>
    new Promise<void>((resolve, reject) => {
      stdin.write(data, (e) => (e ? reject(e) : resolve()));
    });
  await w(encodeJobRequest(request));
  if (bundle) {
    let total = 0;
    for await (const chunk of bundle) {
      total += (chunk as Buffer).length;
      if (total > MAX_BUNDLE_BYTES) throw new Error('the bundle is larger than 2 GiB');
      if (!stdin.write(chunk as Buffer)) await once(stdin, 'drain');
    }
  }
  await new Promise<void>((resolve) => stdin.end(() => resolve()));
}

/** Read the result line and, for a bundle-carrying result, the bundle stream of exactly `bundleBytes`. */
export async function readJobOutput(stdout: Readable): Promise<{ result: JobWireResult; bundle?: Readable }> {
  const line = await readLine(stdout, MAX_JOB_LINE_BYTES);
  if (line === null) return { result: { ok: false, code: 'failed', error: 'the job ended without a result' } };
  const result = parseJobResult(line);
  if (!result) return { result: { ok: false, code: 'failed', error: 'the job sent an invalid result' } };
  if (result.ok && result.bundleBytes !== undefined) return { result, bundle: takeBytes(stdout, result.bundleBytes) };
  return { result };
}
