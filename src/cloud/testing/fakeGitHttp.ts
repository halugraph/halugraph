/**
 * Smart HTTP git for the fake GitHub (spec §13.11): `/<owner>/<repo>.git/{info/refs,git-upload-pack,
 * git-receive-pack}` through `git http-backend` as a CGI, behind Basic auth `x-access-token:<token>` that is
 * valid only for the repository `tokenRepo(token)` names (like an installation token limited to one repository).
 *
 * `anonymousRead` (spec §13.8 New project from a template, §13.11): a public, read-only server like a public
 * repository's host — no Authorization needed, only `info/refs?service=git-upload-pack` and `git-upload-pack`;
 * `git-receive-pack` (also its `info/refs`) answers 403 "Read only.", anything else 404. `startAnonymousGitServer`
 * serves it on 127.0.0.1 (templates of the harness, `halugraph-cloud dev`, the workspace's template tests).
 *
 * Repositories are bare folders `<root>/<owner>/<repo>.git`. The handler returns false for any other path, so
 * the fake GitHub can route the rest. http-backend runs with `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`
 * and HOME = the root, so the developer's own git configuration never changes what the tests see.
 *
 * Test-only: never imported by product code.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

export interface FakeGitHttpOptions {
  root: string;
  /** "owner/repo" a token may use, or null for an unknown / revoked token (not needed with `anonymousRead`). */
  tokenRepo?: (token: string) => string | null;
  /** A public read-only server: no authentication, upload-pack only (receive-pack 403). */
  anonymousRead?: boolean;
  /** Every request that reached a repository path (for assertions). */
  record?: { method: string; path: string; repo: string; user: string | null; status: number }[];
}

const PATH_RE = /^\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\.git\/(info\/refs|git-upload-pack|git-receive-pack|HEAD)$/;

export function createFakeGitHttp(o: FakeGitHttpOptions): (req: IncomingMessage, res: ServerResponse) => boolean {
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://git.test');
    if (!/^\/[^/]+\/[^/]+\.git\//.test(url.pathname)) return false;
    const m = PATH_RE.exec(url.pathname);
    const note = (status: number, user: string | null) => o.record?.push({ method: req.method ?? '', path: url.pathname, repo: m ? `${m[1]}/${m[2]}` : '', user, status });
    const deny = (status: number, message: string, user: string | null) => {
      note(status, user);
      req.resume();
      res.writeHead(status, { 'content-type': 'text/plain', ...(status === 401 ? { 'www-authenticate': 'Basic realm="GitHub"' } : {}) });
      res.end(message + '\n');
    };
    if (!m || m[2] === '.' || m[2] === '..') {
      deny(404, 'Repository not found.', null);
      return true;
    }
    const repo = `${m[1]}/${m[2]}`;
    let user: string | null = null;
    if (o.anonymousRead) {
      const service = url.searchParams.get('service');
      const receive = m[3] === 'git-receive-pack' || (m[3] === 'info/refs' && service === 'git-receive-pack');
      if (receive) {
        deny(403, 'Read only.', null);
        return true;
      }
      const upload = (m[3] === 'git-upload-pack' && req.method === 'POST') || (m[3] === 'info/refs' && service === 'git-upload-pack' && req.method === 'GET');
      if (!upload) {
        deny(404, 'Not found.', null);
        return true;
      }
    } else {
      const auth = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(String(req.headers.authorization ?? ''));
      const decoded = auth ? Buffer.from(auth[1], 'base64').toString('utf8') : '';
      const sep = decoded.indexOf(':');
      user = sep >= 0 ? decoded.slice(0, sep) : null;
      const token = sep >= 0 ? decoded.slice(sep + 1) : '';
      if (user !== 'x-access-token' || token === '') {
        deny(401, 'Authentication required.', user);
        return true;
      }
      const allowed = o.tokenRepo?.(token) ?? null;
      if (allowed === null) {
        deny(401, 'Invalid username or token.', user);
        return true;
      }
      if (allowed.toLowerCase() !== repo.toLowerCase()) {
        deny(403, `Permission to ${repo} denied.`, user);
        return true;
      }
    }
    const dir = path.join(o.root, m[1], `${m[2]}.git`);
    if (!fs.existsSync(path.join(dir, 'HEAD'))) {
      deny(404, 'Repository not found.', user);
      return true;
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: o.root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROJECT_ROOT: o.root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: url.pathname,
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: url.search.replace(/^\?/, ''),
      CONTENT_TYPE: String(req.headers['content-type'] ?? ''),
      REMOTE_ADDR: '127.0.0.1',
    };
    if (!o.anonymousRead) env.REMOTE_USER = 'x-access-token';
    if (req.headers['content-length'] !== undefined) env.CONTENT_LENGTH = String(req.headers['content-length']);
    if (req.headers['content-encoding'] !== undefined) env.HTTP_CONTENT_ENCODING = String(req.headers['content-encoding']);
    if (req.headers['git-protocol'] !== undefined) env.HTTP_GIT_PROTOCOL = String(req.headers['git-protocol']);
    const cgi = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    req.pipe(cgi.stdin);
    cgi.stdin.on('error', () => undefined);
    cgi.stderr.resume();
    let head = Buffer.alloc(0);
    let headersDone = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const crlf = head.indexOf('\r\n\r\n');
      const lf = head.indexOf('\n\n');
      const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf + 4 : lf >= 0 ? lf + 2 : -1;
      if (end < 0) return;
      headersDone = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString('latin1').split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i <= 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 500;
        else headers[k] = v;
      }
      note(status, user);
      res.writeHead(status, headers);
      res.write(head.subarray(end));
    });
    cgi.stdout.on('end', () => {
      if (!headersDone) {
        note(500, user);
        res.writeHead(500, { 'content-type': 'text/plain' });
      }
      res.end();
    });
    cgi.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    // a client that went away early: stop the CGI (never after a complete answer)
    res.on('close', () => {
      if (!res.writableFinished && cgi.exitCode === null) cgi.kill('SIGKILL');
    });
    return true;
  };
}

export interface AnonymousGitServer {
  /** "http://127.0.0.1:<port>" (no trailing slash); repositories at `<url>/<owner>/<repo>.git`. */
  url: string;
  close(): Promise<void>;
}

/**
 * A public, read-only smart HTTP git server on 127.0.0.1 (`anonymousRead`): the bare repositories under `root`
 * (`<root>/<owner>/<repo>.git`, e.g. `<root>/templates/haluworld.git` served at `<url>/templates/haluworld.git`).
 */
export async function startAnonymousGitServer(o: { root: string; record?: FakeGitHttpOptions['record'] }): Promise<AnonymousGitServer> {
  const handler = createFakeGitHttp({ root: o.root, anonymousRead: true, ...(o.record ? { record: o.record } : {}) });
  const server = http.createServer((req, res) => {
    if (!handler(req, res)) {
      req.resume();
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found.\n');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
