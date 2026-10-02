#!/usr/bin/env node
// halugraph-picture — the pictures of a compiled app's link preview (the App node, nodes/output.yaml).
// Shipped by halugraph; do not modify. Reference: tools/doc/halugraph-picture.md.
//
//   node tools/cmd/halugraph-picture.mjs app <id>     agents/compiles/build/<id>/ → agents/compiles/<id>/app/public/og-image.png (1200 × 630)
//   node tools/cmd/halugraph-picture.mjs icon <id>    agents/compiles/<id>/app/public/icon.svg → …/public/apple-touch-icon.png (180 × 180)
//   node tools/cmd/halugraph-picture.mjs remove <id>  removes agents/compiles/<id>/app/public/og-image.png
//
// It serves the folder on 127.0.0.1, port 0 (a free port the system picks; static files with their MIME types, no
// directory listing, nothing outside the folder), runs Playwright's `playwright screenshot` (found on the PATH;
// Windows: playwright.cmd through cmd.exe) into a temporary file under agents/tmp/, checks the PNG (its size, more
// than one colour) and only then moves it into place: a failure changes nothing in the app. It always stops its
// server and the screenshot's processes (the whole tree): after the screenshot, on a failure, at its time limit
// (--timeout) and on Ctrl+C. Exit codes (EXIT): 0 done, 2 usage, 3 no playwright (or no browser for it), 4 nothing
// to take a picture of (no build, no icon.svg), 5 the screenshot failed, 6 timeout. stdout: one JSON line when done;
// stderr: one JSON line {"error", "hint"} otherwise. It installs nothing and asks nothing. Node >= 18, no dependencies.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const EXIT = Object.freeze({ ok: 0, usage: 2, noPlaywright: 3, missing: 4, failed: 5, timeout: 6 });
/** The picture sizes (CSS pixels = PNG pixels: the screenshot runs at device scale 1). */
export const SIZES = Object.freeze({ app: [1200, 630], icon: [180, 180] });
/** How long the page runs before the screenshot (ms): an app starts and draws; an icon only loads. */
export const DEFAULT_WAIT_MS = Object.freeze({ app: 3000, icon: 300 });
/** The whole run, server and browser included (s). */
export const DEFAULT_TIMEOUT_S = 120;
/** After SIGTERM, how long Playwright may close its browser before everything left is killed (POSIX). */
const KILL_GRACE_MS = 2000;
/** The page that shows icon.svg at 180 × 180 (served by this helper only; a file of that name is never read). */
export const ICON_PAGE = '/.halugraph-picture-icon.html';
const ICON_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><title>icon</title><style>html,body{margin:0;width:180px;height:180px;overflow:hidden;background:#fff}' +
  'img{display:block;width:180px;height:180px}</style></head><body><img src="icon.svg" alt=""></body></html>';
const COMPILE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
});

/** The Content-Type of a served file (by its extension, any letter case). */
export function contentType(file) {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** The path of a request target, still encoded (`//x` is a path here, never a host). Throws when malformed. */
export function pathOf(rawUrl) {
  return (rawUrl.startsWith('/') ? new URL(`http://127.0.0.1${rawUrl}`) : new URL(rawUrl, 'http://127.0.0.1')).pathname;
}

/**
 * The file a request path names inside `root`, or null when it must not be served: a malformed escape, a NUL or
 * backslash, a `.` / `..` segment (also encoded), on Windows a `:` and the other characters no file name has
 * (drive letters, alternate data streams). `dir` = the path names a folder (its index.html is served, never a
 * listing). Pure: `platform` picks the path rules.
 */
export function requestFile(root, rawUrl, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  let pathname;
  try {
    pathname = decodeURIComponent(pathOf(rawUrl));
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\')) return null;
  const segments = pathname.split('/').filter((s) => s !== '');
  for (const s of segments) {
    if (s === '.' || s === '..') return null;
    if (platform === 'win32' && /[:*?"<>|]/.test(s)) return null;
  }
  const file = p.join(root, ...segments);
  const rel = p.relative(root, file);
  if (rel.startsWith('..') || p.isAbsolute(rel)) return null;
  return { file, dir: segments.length === 0 || pathname.endsWith('/') };
}

const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Serves `folder` on 127.0.0.1, port 0 (GET / HEAD; static files only). `pages` maps a request path to an HTML text
 * this server answers itself. Resolves to { port, url, close() } — close() ends every connection too.
 */
export function serveFolder(folder, pages = {}) {
  const root = fs.realpathSync(folder);
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return send(405, 'method not allowed\n');
    }
    let pathname = '';
    try {
      pathname = pathOf(req.url ?? '/');
    } catch {
      // answered as not found below
    }
    if (Object.prototype.hasOwnProperty.call(pages, pathname)) return send(200, pages[pathname], 'text/html; charset=utf-8');
    const target = requestFile(root, req.url ?? '/');
    if (!target) return send(404, 'not found\n');
    fileToServe(root, target.file)
      .then((file) => {
        if (!file) return send(404, 'not found\n');
        res.writeHead(200, { 'Content-Type': contentType(file.path), 'Content-Length': file.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (req.method === 'HEAD') return res.end();
        const stream = fs.createReadStream(file.path);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      })
      .catch(() => send(500, 'error\n'));
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      for (const s of sockets) s.destroy();
    });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      resolve({ port, url: `http://127.0.0.1:${port}/`, close, server });
    });
  });
}

/** A regular file inside `root` (a folder → its index.html; links followed, but never out of root), or null. */
async function fileToServe(root, file) {
  let st = await fs.promises.stat(file).catch(() => null);
  if (st && st.isDirectory()) {
    file = path.join(file, 'index.html');
    st = await fs.promises.stat(file).catch(() => null);
  }
  if (!st || !st.isFile()) return null;
  const real = await fs.promises.realpath(file).catch(() => null);
  if (!real || !inside(root, real)) return null;
  return { path: real, size: st.size };
}

/**
 * The first `name` on the PATH, or null. POSIX: an executable file `<dir>/<name>`. Windows: `<dir>/<name><ext>` for
 * each extension of PATHEXT (npm puts `playwright.cmd` there; a file without an extension cannot be started). Pure
 * apart from `isFile` (a test passes its own).
 */
export function findOnPath(name, { env = process.env, platform = process.platform, isFile = defaultIsFile(platform) } = {}) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const pathKey = win ? Object.keys(env).find((k) => k.toUpperCase() === 'PATH') : 'PATH';
  const dirs = String((pathKey && env[pathKey]) || '')
    .split(win ? ';' : ':')
    .map((d) => (win ? d.trim().replace(/^"(.*)"$/, '$1') : d))
    .filter((d) => d !== '');
  const extKey = win ? Object.keys(env).find((k) => k.toUpperCase() === 'PATHEXT') : undefined;
  const exts = win
    ? String((extKey && env[extKey]) || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => /^\.[a-z0-9]+$/.test(e))
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = p.join(dir, name + ext);
      if (isFile(file)) return file;
    }
  }
  return null;
}

function defaultIsFile(platform) {
  return (file) => {
    try {
      if (!fs.statSync(file).isFile()) return false;
      if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
}

/** One argument for cmd.exe: double-quoted (a `"` inside is doubled; line breaks cannot be passed). */
export function quoteForCmd(arg) {
  if (/[\r\n\0]/.test(arg)) throw new Error(`cannot pass a line break to cmd.exe: ${JSON.stringify(arg)}`);
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * How to start `program` with `args`. Windows `.cmd` / `.bat` run through cmd.exe: `cmd /d /s /c ""<program>" "<arg>"…"`
 * with verbatim arguments (/s strips only the outer pair of quotes); anything else is started directly. Pure.
 */
export function commandFor(program, args, platform = process.platform, comspec = process.env.ComSpec) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(program)) {
    const line = [program, ...args].map(quoteForCmd).join(' ');
    return { command: comspec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
  }
  return { command: program, args: [...args], windowsVerbatimArguments: false };
}

/** The `playwright screenshot` arguments for a picture of `url` saved as `out` (a file name in the child's folder). */
export function screenshotArgs(url, out, [width, height], waitMs) {
  return ['screenshot', '--viewport-size', `${width}, ${height}`, '--wait-for-timeout', String(waitMs), url, out];
}

/** Every process below `pid` in a process table of [pid, ppid] pairs (children before grandchildren). Pure. */
export function descendantsOf(pid, table) {
  const children = new Map();
  for (const [p, pp] of table) {
    if (!children.has(pp)) children.set(pp, []);
    children.get(pp).push(p);
  }
  const out = [];
  const queue = [pid];
  const seen = new Set(queue);
  while (queue.length) {
    for (const c of children.get(queue.shift()) ?? []) {
      if (seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}

/** [pid, ppid] of every process (POSIX: /proc on Linux, else `ps`); empty when neither can be read. */
function processTable() {
  const table = [];
  try {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        table.push([Number(name), ppid]);
      } catch {
        // the process ended meanwhile
      }
    }
    if (table.length) return table;
  } catch {
    // no /proc (macOS): ps below
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000 });
  for (const line of String(r.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)/.exec(line);
    if (m) table.push([Number(m[1]), Number(m[2])]);
  }
  return table;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height of a PNG, or null when `buf` is no PNG. */
export function pngSize(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/**
 * The pixels of an 8-bit, non-interlaced grey / grey+alpha / RGB / RGBA PNG (what browsers write): { width, height,
 * channels, data } with the filters undone. null for any other PNG (or a broken one).
 */
export function decodePng(buf) {
  const size = pngSize(buf);
  if (!size) return null;
  const { width, height } = size;
  const bitDepth = buf[24];
  const colourType = buf[25];
  const interlace = buf[28];
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colourType];
  if (bitDepth !== 8 || interlace !== 0 || !channels || width === 0 || height === 0) return null;
  const idat = [];
  for (let at = 8; at + 8 <= buf.length; ) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IDAT') idat.push(buf.subarray(at + 8, at + 8 + length));
    if (type === 'IEND') break;
    at += 12 + length;
  }
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;
  const data = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    const prev = row - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[row + x - channels] : 0;
      const b = y > 0 ? data[prev + x] : 0;
      const c = x >= channels && y > 0 ? data[prev + x - channels] : 0;
      let v = raw[src + x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) return null;
      data[row + x] = v & 0xff;
    }
  }
  return { width, height, channels, data };
}

/** True when every pixel of the PNG has the same colour (a blank page); null when it cannot be decoded. */
export function isOneColour(buf) {
  const img = decodePng(buf);
  if (!img) return null;
  const { channels, data } = img;
  for (let i = channels; i < data.length; i += channels) {
    for (let k = 0; k < channels; k++) if (data[i + k] !== data[k]) return false;
  }
  return true;
}

/** The exit code for a failed `playwright screenshot`: no browser installed → noPlaywright, else failed. Pure. */
export function failureCode(stderr) {
  return /Executable doesn't exist|playwright install/i.test(stderr) ? EXIT.noPlaywright : EXIT.failed;
}

const USAGE = 'usage: node tools/cmd/halugraph-picture.mjs app|icon|remove <compile id> [--wait <ms>] [--timeout <s>]';

/** The command line → { mode, id, waitMs, timeoutS } or { error }. Pure. */
export function parseArgs(argv) {
  const rest = [];
  let waitMs;
  let timeoutS = DEFAULT_TIMEOUT_S;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--wait' || a === '--timeout') {
      const v = argv[++i];
      const n = Number(v);
      if (v === undefined || !/^\d+$/.test(v)) return { error: `${a} needs a whole number` };
      if (a === '--wait') {
        if (n > 60_000) return { error: '--wait is at most 60000 (ms)' };
        waitMs = n;
      } else {
        if (n < 1 || n > 3600) return { error: '--timeout is 1 … 3600 (s)' };
        timeoutS = n;
      }
      continue;
    }
    if (a.startsWith('-')) return { error: `unknown option ${a}` };
    rest.push(a);
  }
  const [mode, id, extra] = rest;
  if (!mode) return { error: 'name what to do: app, icon or remove' };
  if (!['app', 'icon', 'remove'].includes(mode)) return { error: `unknown command ${mode} (app, icon or remove)` };
  if (!id) return { error: `${mode} needs the compile id` };
  if (!COMPILE_ID.test(id) || id.includes('..')) return { error: `not a compile id: ${JSON.stringify(id)}` };
  if (extra !== undefined) return { error: `unexpected argument ${JSON.stringify(extra)}` };
  return { mode, id, waitMs: waitMs ?? DEFAULT_WAIT_MS[mode] ?? 0, timeoutS };
}

/** Where a mode of compile `id` reads and writes, as absolute paths under the project root. */
export function planFor(root, mode, id) {
  const app = path.join(root, 'agents', 'compiles', id, 'app');
  const pub = path.join(app, 'public');
  if (mode === 'icon') return { app, serve: pub, need: path.join(pub, 'icon.svg'), page: ICON_PAGE, out: path.join(pub, 'apple-touch-icon.png'), size: SIZES.icon };
  const build = path.join(root, 'agents', 'compiles', 'build', id);
  return { app, serve: build, need: path.join(build, 'index.html'), page: '/', out: path.join(pub, 'og-image.png'), size: SIZES.app };
}

class Failure extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

/** The running screenshot's child process (stopped by `stopChild`, also from the exit handler). */
let running = null;

/** taskkill.exe by its full path (the PATH may not name System32). */
const taskkill = () => path.win32.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'taskkill.exe');

/** Stops the child and every process below it. POSIX: SIGTERM to its group, then SIGKILL to what is left. */
async function stopChild(child, platform = process.platform) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    spawnSync(taskkill(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return;
  }
  const below = descendantsOf(child.pid, processTable()); // before anything ends (orphans lose their parent link)
  const signal = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      // the group is gone
    }
  };
  if (child.exitCode === null && child.signalCode === null) {
    signal('SIGTERM'); // Playwright closes its browser on SIGTERM
    await new Promise((resolve) => {
      const t = setTimeout(resolve, KILL_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  signal('SIGKILL');
  for (const pid of below) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** Last resort on process exit (synchronous): kill what is still running. */
function stopChildNow() {
  const child = running;
  if (!child || !child.pid) return;
  running = null;
  if (process.platform === 'win32') {
    spawnSync(taskkill(), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 15_000 });
    return;
  }
  const below = descendantsOf(child.pid, processTable());
  for (const pid of [-child.pid, child.pid, ...below]) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/** Runs `playwright screenshot` in `cwd`; resolves with { code, stderr }. */
function runScreenshot(playwright, args, cwd) {
  const cmd = commandFor(playwright, args);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd.command, cmd.args, {
      cwd,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: cmd.windowsVerbatimArguments,
      detached: process.platform !== 'win32', // its own process group: stopped as a whole
    });
    running = child;
    let stderr = '';
    child.stderr.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d.toString('utf8');
    });
    child.once('error', (err) => {
      running = null;
      reject(err);
    });
    // 'close' once stderr ended; a process left below it may hold stderr open: then 1 s after 'exit'
    let late = null;
    const done = (code, signal) => {
      clearTimeout(late);
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGKILL'); // whatever is left in its process group
        } catch {
          // nothing left
        }
      }
      if (running === child) running = null;
      resolve({ code: code ?? (signal ? 128 : 1), stderr });
    };
    child.once('close', done);
    child.once('exit', (code, signal) => {
      late = setTimeout(() => done(code, signal), 1000);
    });
  });
}

/** The line of stderr that says why (the last one naming an error, else the last one; no colour codes). Pure. */
export function reasonOf(stderr) {
  const lines = String(stderr)
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim())
    .filter(Boolean);
  const telling = lines.filter((l) => /error|ERR_|failed|exception|doesn't exist|timeout/i.test(l) && !/^at /.test(l));
  return (telling.length ? telling : lines).slice(-1)[0] ?? '';
}

/** One picture: serve, screenshot, check, move into place. Throws a Failure. */
async function takePicture(root, opts, state) {
  const plan = planFor(root, opts.mode, opts.id);
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  if (!fs.existsSync(plan.need)) {
    throw new Failure(EXIT.missing, `nothing to take a picture of: ${rel(plan.need)} is missing`, opts.mode === 'app' ? 'build the app first (process/compile.md Step 9)' : 'write public/icon.svg first');
  }
  if (!fs.existsSync(plan.app)) throw new Failure(EXIT.missing, `no app folder: ${rel(plan.app)} is missing`, 'check the compile id');
  const playwright = findOnPath('playwright');
  if (!playwright) throw new Failure(EXIT.noPlaywright, 'playwright is not on the PATH', 'no picture this time: leave it out (never install tools for it)');
  let served;
  try {
    served = await serveFolder(plan.serve, opts.mode === 'icon' ? { [ICON_PAGE]: ICON_HTML } : {});
  } catch (err) {
    throw new Failure(EXIT.failed, `cannot serve the app on 127.0.0.1: ${err.message}`, 'no picture this time (a sandbox may block local servers)');
  }
  state.close = served.close;
  if (state.cancelled) throw new Failure(EXIT.timeout, 'stopped', 'no picture this time');
  const tmp = path.join(root, 'agents', 'tmp', `halugraph-picture-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  fs.mkdirSync(tmp, { recursive: true });
  state.tmp = tmp;
  const url = `http://127.0.0.1:${served.port}${plan.page}`;
  let result;
  try {
    result = await runScreenshot(playwright, screenshotArgs(url, 'picture.png', plan.size, opts.waitMs), tmp);
  } catch (err) {
    throw new Failure(EXIT.noPlaywright, `playwright could not be started: ${err.message}`, 'no picture this time: leave it out (never install tools for it)');
  }
  await served.close();
  state.close = null;
  if (result.code !== 0) {
    const code = failureCode(result.stderr);
    const why = reasonOf(result.stderr) || `exit code ${result.code}`;
    throw new Failure(code, code === EXIT.noPlaywright ? `playwright has no browser installed: ${why}` : `the screenshot failed: ${why}`, 'no picture this time: leave it out (never install tools for it)');
  }
  const shot = path.join(tmp, 'picture.png');
  const png = fs.existsSync(shot) ? fs.readFileSync(shot) : null;
  const size = png && pngSize(png);
  const [width, height] = plan.size;
  if (!size) throw new Failure(EXIT.failed, 'the screenshot failed: playwright wrote no PNG', 'no picture this time');
  if (size.width !== width || size.height !== height) throw new Failure(EXIT.failed, `the screenshot is ${size.width} × ${size.height}, not ${width} × ${height}`, 'no picture this time');
  if (isOneColour(png) === true) throw new Failure(EXIT.failed, 'the screenshot is blank (one colour)', 'the page showed nothing: no picture this time');
  if (state.cancelled) throw new Failure(EXIT.timeout, 'stopped', 'no picture this time');
  fs.mkdirSync(path.dirname(plan.out), { recursive: true });
  try {
    fs.renameSync(shot, plan.out);
  } catch {
    fs.copyFileSync(shot, plan.out);
  }
  return { file: rel(plan.out), width, height, url };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const opts = parseArgs(process.argv.slice(2));
  const fail = (code, error, hint) => {
    process.stderr.write(`${JSON.stringify({ error, hint })}\n`);
    process.exitCode = code;
  };
  if (opts.help) {
    process.stdout.write(`${USAGE}\nReference: tools/doc/halugraph-picture.md\n`);
    return;
  }
  if (opts.error) return fail(EXIT.usage, opts.error, USAGE);
  if (opts.mode === 'remove') {
    const file = planFor(root, 'app', opts.id).out;
    const existed = fs.existsSync(file);
    fs.rmSync(file, { force: true });
    process.stdout.write(`${JSON.stringify({ file: path.relative(root, file).split(path.sep).join('/'), removed: existed })}\n`);
    return;
  }
  const state = { close: null, tmp: null, cancelled: false };
  let finished = false;
  const cleanUp = async () => {
    await stopChild(running);
    running = null;
    if (state.close) await state.close().catch(() => {});
    state.close = null;
    if (state.tmp) fs.rmSync(state.tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    state.tmp = null;
  };
  const finish = async (code, out) => {
    if (finished) return;
    finished = true;
    state.cancelled = true; // a picture still in flight is never moved into place
    clearTimeout(timer);
    await cleanUp();
    if (out.error) fail(code, out.error, out.hint);
    else process.stdout.write(`${JSON.stringify(out)}\n`);
    process.exitCode = code;
    setTimeout(() => process.exit(code), 1000).unref(); // nothing may keep it running
  };
  const timer = setTimeout(() => {
    void finish(EXIT.timeout, { error: `the screenshot took longer than ${opts.timeoutS} s`, hint: 'no picture this time (stopped)' });
  }, opts.timeoutS * 1000);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(sig, () => void finish(130, { error: `stopped (${sig})`, hint: 'no picture this time' }));
  }
  process.on('exit', stopChildNow);
  try {
    void finish(EXIT.ok, await takePicture(root, opts, state));
  } catch (err) {
    if (err instanceof Failure) void finish(err.code, { error: err.message, hint: err.hint });
    else void finish(1, { error: `unexpected: ${err && err.stack ? err.stack.split('\n')[0] : err}`, hint: 'no picture this time' });
  }
}

if (!globalThis.__halugraphPictureLibrary) void main();
