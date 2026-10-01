/**
 * Test-only helpers for the workspace tests (never imported by product code, so never bundled).
 *
 * `writeFakeProjectServer(dir)` writes a plain-Node stand-in for `halugraph-cloud project-server` and returns
 * a `CommandFor` that runs it. It reads the spec file like the real one, listens on two loopback ports (main +
 * preview), prints the ready line, and answers what the supervisor and the proxy tests need:
 *
 *   POST /api/shutdown            → 200, then exits (exit code 0)
 *   GET  /api/activity            → <root>/fake-activity.json, else an idle answer
 *   GET  /api/git/remote          → a fixed GitRemoteInfo
 *   POST /api/git/pull            → records the body in <root>/fake-pull.json (+ a copy of the bundle) → 202 operation;
 *                                   GET /api/git/operations/<id> → done (or <root>/fake-pull-result.json)
 *   POST /upload                  → counts the streamed body → {bytes}
 *   GET  /slow                    → never answers (abort propagation)
 *   anything else                 → {method, url, headers} (headers as received)
 *   upgrade                       → 101, then echoes every byte (a WebSocket pipe test)
 *   preview listener              → text "preview <url> <host>"
 *
 * Markers in the project root change its behaviour: `fake-already-running` → prints
 * `{"alreadyRunning":{"pid":4242}}` and exits 3; `fake-no-ready` → never prints the line; `fake-grandchild` →
 * starts a detached grandchild (its pid in <root>/fake-grandchild.pid); `fake-ignore-shutdown` → ignores
 * SIGTERM and /api/shutdown. Its own pid goes to <root>/fake-pid.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { CommandFor } from './runner';

export const FAKE_TOKEN = 'T'.repeat(43);

const SCRIPT = String.raw`
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

const specFile = process.argv[3];
const spec = JSON.parse(fs.readFileSync(specFile, 'utf8'));
const root = spec.root;
const has = (m) => fs.existsSync(path.join(root, m));
fs.writeFileSync(path.join(root, 'fake-pid'), String(process.pid));
fs.writeFileSync(path.join(root, 'fake-spec.json'), JSON.stringify({ ...spec, env: { HOME: process.env.HOME, HALUGRAPH_USER_LOGIN: process.env.HALUGRAPH_USER_LOGIN ?? null }, argv: process.argv.slice(2) }));
if (has('fake-already-running')) {
  console.log(JSON.stringify({ alreadyRunning: { pid: 4242, url: 'http://127.0.0.1:1/' } }));
  process.exit(3);
}
const ignore = has('fake-ignore-shutdown');
if (has('fake-grandchild')) {
  const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true });
  fs.writeFileSync(path.join(root, 'fake-grandchild.pid'), String(g.pid));
}
const json = (res, status, body) => { const t = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(t) }); res.end(t); };
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
let main;
const preview = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('preview ' + req.url + ' ' + req.headers.host); });
const exit = () => { if (ignore) return; main.close(); preview.close(); process.exit(0); };
main = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'POST' && u.pathname === '/api/shutdown') { json(res, 200, { ok: true }); res.on('finish', () => setTimeout(exit, 20)); return; }
  if (u.pathname === '/api/activity') {
    const f = path.join(root, 'fake-activity.json');
    return json(res, 200, fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { lastIoAt: null, lastAgentActivityAt: null, compileActive: false, uiClients: 0 });
  }
  if (u.pathname === '/api/git/remote') return json(res, 200, { branch: 'main', head: 'a'.repeat(40), repoRoot: root, nested: false, remote: null, url: null, upstream: null, ahead: null, behind: null, uncommitted: 1 });
  if (req.method === 'POST' && u.pathname === '/api/git/pull') {
    const body = JSON.parse((await readBody(req)).toString('utf8'));
    let copy = null;
    try { copy = fs.readFileSync(body.bundle).toString('base64'); } catch {}
    fs.writeFileSync(path.join(root, 'fake-pull.json'), JSON.stringify({ body, copy, contentType: req.headers['content-type'], remote: req.socket.remoteAddress }));
    return json(res, 202, { id: 'op-1', kind: 'pull', state: 'running', startedAt: new Date().toISOString() });
  }
  if (u.pathname === '/api/git/operations/op-1') {
    const f = path.join(root, 'fake-pull-result.json');
    if (fs.existsSync(f)) return json(res, 200, JSON.parse(fs.readFileSync(f, 'utf8')));
    return json(res, 200, { id: 'op-1', kind: 'pull', state: 'done', startedAt: new Date().toISOString(), result: { merged: true, fastForward: true, head: 'b'.repeat(40) } });
  }
  if (req.method === 'POST' && u.pathname === '/upload') { let n = 0; req.on('data', (d) => (n += d.length)); req.on('end', () => json(res, 200, { bytes: n })); return; }
  if (u.pathname === '/slow') { fs.writeFileSync(path.join(root, 'fake-slow-started'), '1'); req.on('close', () => fs.writeFileSync(path.join(root, 'fake-slow-aborted'), '1')); return; }
  json(res, 200, { method: req.method, url: req.url, headers: req.headers });
});
main.on('upgrade', (req, socket, head) => {
  fs.writeFileSync(path.join(root, 'fake-upgrade.json'), JSON.stringify({ url: req.url, headers: req.headers }));
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Fake: yes\r\n\r\n');
  if (head.length) socket.write(head);
  socket.on('data', (d) => socket.write(d));
  socket.on('error', () => {});
});
main.listen(0, '127.0.0.1', () => preview.listen(0, '127.0.0.1', () => {
  if (has('fake-no-ready')) return;
  console.log('some noise first');
  console.log(JSON.stringify({ ready: { port: main.address().port, previewPort: preview.address().port, terminalToken: ${JSON.stringify(FAKE_TOKEN)} } }));
}));
process.on('SIGTERM', exit);
if (process.argv.includes('--exit-with-stdin')) { process.stdin.on('end', () => { if (!ignore) process.exit(0); }); process.stdin.resume(); }
`;

/** Write the fake project server into `dir`; returns the command builder for `ProjectRunner` / `startSupervisor`. */
export async function writeFakeProjectServer(dir: string): Promise<CommandFor> {
  const file = path.join(dir, 'fake-project-server.mjs');
  await fsp.writeFile(file, SCRIPT);
  return (sub) => ({ command: process.execPath, args: [file, ...sub], env: {} });
}
