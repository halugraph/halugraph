/**
 * The picture helper `project/tools/cmd/halugraph-picture.mjs` (the App node's link preview, nodes/output.yaml):
 * it serves a compile's build (or its icon.svg) on 127.0.0.1 port 0, runs `playwright screenshot`, checks the PNG
 * and moves it into the app — and never leaves a server, a browser or a temp file behind.
 *
 *  - The pure parts on every OS, for both platforms (path rules, PATH lookup, the cmd.exe call, PNG decoding).
 *  - The static server in-process: MIME types, no listing, no way out of the folder, port 0 on 127.0.0.1 only.
 *  - The helper as the agent runs it (`node tools/cmd/halugraph-picture.mjs …`, from a temp project with spaces
 *    and unicode) against a FAKE `playwright` on the PATH (a sh script / a .cmd): the exact command line, every
 *    documented exit code, the time limit with the whole process tree killed (checked in the OS process table).
 *  - The real thing: the vite-app template built with the repo's Vite and photographed with the repo's
 *    Playwright (node_modules/.bin on the PATH) — when its Chromium is installed (`playwright install --dry-run
 *    chromium` names the folders); otherwise those tests say why in their title.
 */
import { spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeRng } from '../src/shared/testHelpers';
import { forceKill, removeTreeSync, spawnNodeWatched } from '../src/server/testSpawn';
import { processEntry } from './mcpRelayHarness';
import { copyDir, IS_WINDOWS, linkDir } from './testPlatform';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..');
const PROJECT = path.join(HERE, 'project');
const HELPER = path.join(PROJECT, 'tools', 'cmd', 'halugraph-picture.mjs');
const ID = '20260928-181500';

interface PictureLib {
  EXIT: { ok: number; usage: number; noPlaywright: number; missing: number; failed: number; timeout: number };
  SIZES: { app: [number, number]; icon: [number, number] };
  DEFAULT_WAIT_MS: { app: number; icon: number };
  ICON_PAGE: string;
  ICON_FILES: { touch: string; small: string; large: string; maskable: string };
  iconPictures(sheet: Buffer, fallback?: [number, number, number]): Record<string, Buffer> | null;
  hexColour(v: unknown): [number, number, number] | null;
  MIME: Record<string, string>;
  contentType(file: string): string;
  requestFile(root: string, rawUrl: string, platform?: NodeJS.Platform): { file: string; dir: boolean } | null;
  serveFolder(folder: string, pages?: Record<string, string>): Promise<{ port: number; url: string; close(): Promise<void>; server: http.Server }>;
  findOnPath(name: string, opts?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; isFile?: (file: string) => boolean }): string | null;
  quoteForCmd(arg: string): string;
  commandFor(program: string, args: string[], platform?: NodeJS.Platform, comspec?: string): { command: string; args: string[]; windowsVerbatimArguments: boolean };
  screenshotArgs(url: string, out: string, size: [number, number], waitMs: number): string[];
  descendantsOf(pid: number, table: Array<[number, number]>): number[];
  pngSize(buf: Buffer): { width: number; height: number } | null;
  decodePng(buf: Buffer): { width: number; height: number; channels: number; data: Buffer } | null;
  isOneColour(buf: Buffer): boolean | null;
  failureCode(stderr: string): number;
  reasonOf(stderr: string): string;
  parseArgs(argv: string[]): { help?: true; error?: string; mode?: string; id?: string; waitMs?: number; timeoutS?: number };
  planFor(root: string, mode: 'app' | 'icon', id: string): { app: string; serve: string; need: string; page: string; out: string; size: [number, number] };
}

(globalThis as Record<string, unknown>).__halugraphPictureLibrary = true;
const lib = (await import(pathToFileURL(HELPER).href)) as PictureLib;
const { EXIT } = lib;

// ---------------------------------------------------------------------------
// PNG test images (an encoder independent of the helper's decoder)
// ---------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
/** An 8-bit PNG of `pixels` (channels 1–4), each row written with the filter `filterOf(y)`. */
function encodePng(width: number, height: number, channels: 1 | 2 | 3 | 4, pixels: Buffer, filterOf: (y: number) => number = () => 0): Buffer {
  const colourType = { 1: 0, 2: 4, 3: 2, 4: 6 }[channels];
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  const px = (y: number, x: number) => (y < 0 || x < 0 ? 0 : pixels[y * stride + x]);
  for (let y = 0; y < height; y++) {
    const f = filterOf(y);
    raw[y * (stride + 1)] = f;
    for (let x = 0; x < stride; x++) {
      const v = px(y, x);
      const a = px(y, x - channels);
      const b = px(y - 1, x);
      const c = px(y - 1, x - channels);
      const paeth = () => {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      };
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth();
      raw[y * (stride + 1) + 1 + x] = (v - pred) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const solid = (width: number, height: number, rgb: [number, number, number]) => Buffer.from(Array.from({ length: width * height }, () => rgb).flat());
/** A 1200 × 630 RGB picture: background plus a block in another colour. */
function pictureWithBlock(width = 1200, height = 630): Buffer {
  const px = solid(width, height, [15, 17, 21]);
  for (let y = height >> 2; y < height >> 1; y++) for (let x = width >> 2; x < width >> 1; x++) px.set([61, 90, 254], (y * width + x) * 3);
  return encodePng(width, height, 3, px, (y) => y % 5);
}

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

describe('pure parts (both platforms on every OS)', () => {
  it('exit codes are distinct and documented in tools/doc/halugraph-picture.md', () => {
    const codes = Object.values(EXIT);
    expect(new Set(codes).size).toBe(codes.length);
    expect(EXIT).toEqual({ ok: 0, usage: 2, noPlaywright: 3, missing: 4, failed: 5, timeout: 6 });
    const doc = fs.readFileSync(path.join(PROJECT, 'tools', 'doc', 'halugraph-picture.md'), 'utf8');
    for (const code of codes) expect(doc, `exit ${code}`).toMatch(new RegExp(`^\\| \`${code}\` \\|`, 'm'));
  });

  it('is listed in tools/README.md (the tools/doc ↔ tools/cmd convention) and kept unmodified like the other shipped tools', () => {
    const readme = fs.readFileSync(path.join(PROJECT, 'tools', 'README.md'), 'utf8');
    expect(readme).toContain('| `tools/cmd/halugraph-picture.mjs` | `tools/doc/halugraph-picture.md` |');
    expect(readme).toContain('[`halugraph-picture`](doc/halugraph-picture.md)');
    expect(readme).toMatch(/Do not modify [^\n]*`tools\/cmd\/halugraph-picture\.mjs`/);
    const src = fs.readFileSync(HELPER, 'utf8');
    expect(src.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(src).toContain('Reference: tools/doc/halugraph-picture.md');
    // Node >= 18 and no dependencies: node: built-ins only
    for (const m of src.matchAll(/^import .* from '([^']+)';$/gm)) expect(m[1], m[1]).toMatch(/^node:/);
  });

  it('serves the right MIME types (a module script or stylesheet with a wrong one does not run)', () => {
    expect(lib.contentType('index.html')).toBe('text/html; charset=utf-8');
    expect(lib.contentType('assets/index-x1.js')).toBe('text/javascript; charset=utf-8');
    expect(lib.contentType('a.MJS')).toBe('text/javascript; charset=utf-8');
    expect(lib.contentType('assets/index.css')).toBe('text/css; charset=utf-8');
    expect(lib.contentType('icon.svg')).toBe('image/svg+xml');
    expect(lib.contentType('og-image.png')).toBe('image/png');
    expect(lib.contentType('photo.JPG')).toBe('image/jpeg');
    expect(lib.contentType('dsp.wasm')).toBe('application/wasm');
    expect(lib.contentType('font.woff2')).toBe('font/woff2');
    expect(lib.contentType('chime.wav')).toBe('audio/wav');
    expect(lib.contentType('model.glb')).toBe('model/gltf-binary');
    expect(lib.contentType('no-extension')).toBe('application/octet-stream');
  });

  it('maps request paths into the folder and refuses every way out (POSIX rules)', () => {
    const root = '/srv/build dir';
    expect(lib.requestFile(root, '/', 'linux')).toEqual({ file: root, dir: true });
    expect(lib.requestFile(root, '/assets/index-x.js?v=1#top', 'linux')).toEqual({ file: '/srv/build dir/assets/index-x.js', dir: false });
    expect(lib.requestFile(root, '/sub/', 'linux')).toEqual({ file: '/srv/build dir/sub', dir: true });
    expect(lib.requestFile(root, '/%C3%BCber%20uns.html', 'linux')?.file).toBe('/srv/build dir/über uns.html');
    for (const bad of ['/..%2f..%2fetc%2fpasswd', '/a/..%2F..%2Fsecret', '/..%5csecret', '/a%00.js', '/%', '/a%2f%2e%2f/b']) {
      expect(lib.requestFile(root, bad, 'linux'), bad).toBeNull();
    }
    // the URL parser folds dot segments (also encoded ones) before decoding: they stay inside
    expect(lib.requestFile(root, '/../../etc/passwd', 'linux')).toEqual({ file: '/srv/build dir/etc/passwd', dir: false });
    expect(lib.requestFile(root, '/%2e%2e/secret', 'linux')).toEqual({ file: '/srv/build dir/secret', dir: false });
    expect(lib.requestFile(root, '/x\\..\\y', 'linux')).toEqual({ file: '/srv/build dir/y', dir: false }); // a raw \\ is a / in http URLs
    // `//host/x` is a path here, never a host
    expect(lib.requestFile(root, '//etc/passwd', 'linux')).toEqual({ file: '/srv/build dir/etc/passwd', dir: false });
  });

  it('refuses drive letters, alternate data streams and reserved characters (Windows rules)', () => {
    const root = 'C:\\Users\\Ada Lovelace\\art\\agents\\compiles\\build\\x';
    expect(lib.requestFile(root, '/assets/a.js', 'win32')).toEqual({ file: `${root}\\assets\\a.js`, dir: false });
    for (const bad of ['/C:/Windows/win.ini', '/index.html:stream', '/a%3Ab', '/a*.js', '/a%22b', '/..%5c..%5cboot.ini', '/x%7Cy']) {
      expect(lib.requestFile(root, bad, 'win32'), bad).toBeNull();
    }
  });

  it('finds playwright on the PATH like the shell does (POSIX: executable files only; Windows: PATHEXT, any case of Path)', () => {
    const files = new Set(['/opt/a/playwright', '/opt/b/playwright', 'C:\\npm\\playwright', 'C:\\npm\\playwright.cmd', 'C:\\npm\\playwright.ps1', 'D:\\tools\\playwright.exe']);
    const isFile = (f: string) => files.has(f);
    expect(lib.findOnPath('playwright', { env: { PATH: '/usr/bin::/opt/a:/opt/b' }, platform: 'linux', isFile })).toBe('/opt/a/playwright');
    expect(lib.findOnPath('playwright', { env: { PATH: '/usr/bin' }, platform: 'darwin', isFile })).toBeNull();
    expect(lib.findOnPath('playwright', { env: {}, platform: 'linux', isFile })).toBeNull();
    // Windows: never the extensionless sh script npm also writes, never .ps1 (not in PATHEXT)
    expect(lib.findOnPath('playwright', { env: { Path: 'C:\\Windows\\System32;"C:\\npm"', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, platform: 'win32', isFile })).toBe('C:\\npm\\playwright.cmd');
    expect(lib.findOnPath('playwright', { env: { PATH: 'C:\\npm;D:\\tools' }, platform: 'win32', isFile })).toBe('C:\\npm\\playwright.cmd');
    expect(lib.findOnPath('playwright', { env: { path: 'D:\\tools;C:\\npm', pathext: '.exe;.cmd' }, platform: 'win32', isFile })).toBe('D:\\tools\\playwright.exe');
    expect(lib.findOnPath('playwright', { env: { PATH: 'C:\\Windows' }, platform: 'win32', isFile })).toBeNull();
  });

  it('finds a real file on this machine’s PATH (the default check: POSIX needs the executable bit, Windows a PATHEXT extension)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg picture path ✨ '));
    try {
      const other = path.join(dir, 'other dir');
      fs.mkdirSync(other);
      if (IS_WINDOWS) {
        fs.writeFileSync(path.join(dir, 'playwright'), '#!/bin/sh\n'); // npm's sh shim: cannot be started on Windows
        fs.writeFileSync(path.join(other, 'playwright.cmd'), '@echo off\r\n');
        expect(lib.findOnPath('playwright', { env: { Path: `${dir};${other}`, PATHEXT: '.EXE;.CMD' } })).toBe(path.join(other, 'playwright.cmd'));
      } else {
        fs.writeFileSync(path.join(dir, 'playwright'), '#!/bin/sh\n', { mode: 0o644 }); // not executable: skipped
        fs.writeFileSync(path.join(other, 'playwright'), '#!/bin/sh\n', { mode: 0o755 });
        expect(lib.findOnPath('playwright', { env: { PATH: `${dir}:${other}` } })).toBe(path.join(other, 'playwright'));
      }
      expect(lib.findOnPath('playwright', { env: { PATH: path.join(dir, 'missing') } })).toBeNull();
    } finally {
      removeTreeSync(dir);
    }
  });

  it('starts a Windows .cmd through cmd.exe with every argument quoted, anything else directly', () => {
    const args = lib.screenshotArgs('http://127.0.0.1:43123/', 'picture.png', [1200, 630], 3000);
    expect(args).toEqual(['screenshot', '--viewport-size', '1200, 630', '--wait-for-timeout', '3000', 'http://127.0.0.1:43123/', 'picture.png']);
    const cmd = lib.commandFor('C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\playwright.cmd', args, 'win32', 'C:\\Windows\\system32\\cmd.exe');
    expect(cmd).toEqual({
      command: 'C:\\Windows\\system32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\playwright.cmd" "screenshot" "--viewport-size" "1200, 630" "--wait-for-timeout" "3000" "http://127.0.0.1:43123/" "picture.png""'],
      windowsVerbatimArguments: true,
    });
    expect(lib.commandFor('C:\\npm\\playwright.CMD', ['x'], 'win32', '').command).toBe('cmd.exe'); // no ComSpec
    expect(lib.commandFor('C:\\tools\\playwright.exe', args, 'win32')).toEqual({ command: 'C:\\tools\\playwright.exe', args, windowsVerbatimArguments: false });
    expect(lib.commandFor('/usr/local/bin/playwright', args, 'linux')).toEqual({ command: '/usr/local/bin/playwright', args, windowsVerbatimArguments: false });
    expect(lib.quoteForCmd('say "hi"')).toBe('"say ""hi"""');
    expect(() => lib.quoteForCmd('a\nb')).toThrow(/line break/);
  });

  it('finds every process below a pid (the browser Playwright started, and its helpers)', () => {
    const table: Array<[number, number]> = [[1, 0], [10, 1], [11, 10], [12, 10], [13, 11], [20, 1], [21, 20], [13, 11]];
    expect(lib.descendantsOf(10, table).sort((a, b) => a - b)).toEqual([11, 12, 13]);
    expect(lib.descendantsOf(20, table)).toEqual([21]);
    expect(lib.descendantsOf(99, table)).toEqual([]);
    expect(lib.descendantsOf(5, [[6, 5], [5, 6]])).toEqual([6]); // a broken table never loops
  });

  it('reads the size of a PNG and refuses what is not one', () => {
    expect(lib.pngSize(encodePng(3, 2, 3, solid(3, 2, [1, 2, 3])))).toEqual({ width: 3, height: 2 });
    expect(lib.pngSize(Buffer.from('not a png at all, not at all'))).toBeNull();
    expect(lib.pngSize(Buffer.alloc(0))).toBeNull();
  });

  it('decodes every filter type and pixel format a browser writes (seeded random pictures)', () => {
    for (const seed of [1, 2, 3, 42, 1234]) {
      const rng = makeRng(seed);
      for (const channels of [1, 2, 3, 4] as const) {
        const width = 1 + rng.int(17);
        const height = 1 + rng.int(9);
        const pixels = Buffer.from(Array.from({ length: width * height * channels }, () => rng.int(256)));
        const png = encodePng(width, height, channels, pixels, () => rng.int(5));
        const img = lib.decodePng(png);
        expect(img, `seed ${seed}, ${channels} channels`).not.toBeNull();
        expect({ width: img!.width, height: img!.height, channels: img!.channels }).toEqual({ width, height, channels });
        expect(img!.data.equals(pixels), `seed ${seed}, ${channels} channels`).toBe(true);
      }
    }
  });

  it('calls a one-colour picture blank — any other pixel makes it a picture', () => {
    expect(lib.isOneColour(encodePng(40, 20, 3, solid(40, 20, [255, 255, 255]), (y) => y % 5))).toBe(true);
    expect(lib.isOneColour(encodePng(40, 20, 4, Buffer.alloc(40 * 20 * 4, 7)))).toBe(true);
    const one = solid(40, 20, [255, 255, 255]);
    one[(19 * 40 + 39) * 3] = 254; // the very last pixel differs
    expect(lib.isOneColour(encodePng(40, 20, 3, one, (y) => (y * 3) % 5))).toBe(false);
    expect(lib.isOneColour(pictureWithBlock())).toBe(false);
    expect(lib.isOneColour(Buffer.from('no png'))).toBeNull();
  });

  it('tells a missing browser from a failed screenshot, and names the line that says why', () => {
    expect(lib.reasonOf('Navigating to x\n\x1b[31mpage.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/\x1b[39m\n    at main (cli.js:1)\n')).toBe('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/');
    // a crashed node: the error line, not the version trailer
    expect(lib.reasonOf("node:internal/modules/cjs/loader:1228\r\n  throw err;\r\nError: Cannot find module 'C:\\x.mjs'\r\n    at Module._resolveFilename (node:internal)\r\n\r\nNode.js v22.20.0\r\n")).toBe("Error: Cannot find module 'C:\\x.mjs'");
    expect(lib.reasonOf('just this\n')).toBe('just this');
    expect(lib.reasonOf('')).toBe('');
    expect(lib.failureCode("browserType.launch: Executable doesn't exist at /root/.cache/ms-playwright/chromium-1243/chrome")).toBe(EXIT.noPlaywright);
    expect(lib.failureCode('Please run the following command to download new browsers:\n    npx playwright install')).toBe(EXIT.noPlaywright);
    expect(lib.failureCode('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:41000/')).toBe(EXIT.failed);
    expect(lib.failureCode('')).toBe(EXIT.failed);
  });

  it('parses the command line strictly (a compile id can never leave agents/compiles)', () => {
    expect(lib.parseArgs(['app', ID])).toEqual({ mode: 'app', id: ID, waitMs: 3000, timeoutS: 120 });
    expect(lib.parseArgs(['icon', `${ID}-2`, '--timeout', '30'])).toEqual({ mode: 'icon', id: `${ID}-2`, waitMs: 300, timeoutS: 30 });
    expect(lib.parseArgs(['--wait', '500', 'app', ID])).toMatchObject({ mode: 'app', waitMs: 500 });
    expect(lib.parseArgs(['remove', ID])).toMatchObject({ mode: 'remove', id: ID });
    expect(lib.parseArgs(['--help'])).toEqual({ help: true });
    for (const bad of [[], ['app'], ['shoot', ID], ['app', '../x'], ['app', '..'], ['app', 'a/b'], ['app', 'a\\b'], ['app', ID, 'extra'], ['app', ID, '--wait'], ['app', ID, '--wait', '-1'], ['app', ID, '--wait', '99999'], ['app', ID, '--timeout', '0'], ['app', ID, '--port', '4173']]) {
      expect(lib.parseArgs(bad).error, bad.join(' ')).toBeTruthy();
    }
  });

  it('reads and writes the documented places of compile <id>', () => {
    const root = path.join(os.tmpdir(), 'p');
    const c = (...p: string[]) => path.join(root, 'agents', 'compiles', ...p);
    expect(lib.planFor(root, 'app', ID)).toMatchObject({ serve: c('build', ID), need: c('build', ID, 'index.html'), page: '/', out: c(ID, 'app', 'public', 'og-image.png'), size: [1200, 630] });
    expect(lib.planFor(root, 'icon', ID)).toMatchObject({ serve: c(ID, 'app', 'public'), need: c(ID, 'app', 'public', 'icon.svg'), page: lib.ICON_PAGE, out: c(ID, 'app', 'public', 'apple-touch-icon.png'), size: lib.SIZES.icon });
  });
});

// ---------------------------------------------------------------------------
// The icons: one screenshot of icon.svg on white and on black → every PNG
// ---------------------------------------------------------------------------

type Rgba = [number, number, number, number];
/** The sheet a browser would draw for an icon whose colour at (u, v) ∈ [0, 1)² is `at(u, v)` (RGBA). */
function iconSheet(at: (u: number, v: number) => Rgba): Buffer {
  const [width, height] = lib.SIZES.icon;
  const px = Buffer.alloc(width * height * 3);
  let left = 0;
  for (const size of [512, 410, 192, 180]) {
    for (const [top, ground] of [[0, 255], [512, 0]]) {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const c = at((x + 0.5) / size, (y + 0.5) / size);
          for (let k = 0; k < 3; k++) px[((top + y) * width + left + x) * 3 + k] = Math.round((c[k] * c[3] + ground * (255 - c[3])) / 255);
        }
      }
    }
    left += size;
  }
  return encodePng(width, height, 3, px);
}
/** The pixel (x, y) of a PNG as RGBA. */
function pixel(png: Buffer, x: number, y: number): number[] {
  const img = lib.decodePng(png)!;
  const p = Array.from(img.data.subarray((y * img.width + x) * img.channels, (y * img.width + x + 1) * img.channels));
  return img.channels === 4 ? p : [...p, 255];
}
const inDisc = (u: number, v: number, r: number) => (u - 0.5) ** 2 + (v - 0.5) ** 2 < r * r;

describe('the icons of an installable app (pure)', () => {
  const F = lib.ICON_FILES;

  it('an icon with its own background: four PNGs of the right size, each the whole picture', () => {
    const out = lib.iconPictures(iconSheet((u, v) => (inDisc(u, v, 0.3) ? [255, 0, 102, 255] : [17, 34, 51, 255])))!;
    expect(Object.keys(out).sort()).toEqual([F.touch, F.small, F.large, F.maskable].sort());
    expect(Object.fromEntries(Object.entries(out).map(([k, b]) => [k, lib.pngSize(b)!.width]))).toEqual({ [F.touch]: 180, [F.small]: 192, [F.large]: 512, [F.maskable]: 512 });
    for (const [name, png] of Object.entries(out)) {
      const mid = lib.pngSize(png)!.width / 2;
      expect(pixel(png, mid, mid), name).toEqual([255, 0, 102, 255]);
      expect(pixel(png, 1, 1), name).toEqual([17, 34, 51, 255]); // full bleed: the icon's own background
    }
    // not shrunk: the disc's edge (0.3 of the icon) stays inside the safe circle (0.4)
    expect(pixel(out[F.maskable], 256 + Math.round(512 * 0.29), 256)).toEqual([255, 0, 102, 255]);
    expect(pixel(out[F.maskable], 256 + Math.round(512 * 0.31), 256)).toEqual([17, 34, 51, 255]);
  });

  it('a gradient background runs to the edges of the maskable icon: no square in a frame', () => {
    const out = lib.iconPictures(iconSheet((u, v) => (inDisc(u, v, 0.3) ? [255, 255, 255, 255] : [Math.round(255 * u), 40, Math.round(255 * v), 255])))!;
    const img = lib.decodePng(out[F.maskable])!;
    const at = (x: number, y: number) => Array.from(img.data.subarray((y * 512 + x) * img.channels, (y * 512 + x) * img.channels + 3));
    for (let x = 1; x < 512; x++) {
      for (const y of [4, 80]) for (let k = 0; k < 3; k++) expect(Math.abs(at(x, y)[k] - at(x - 1, y)[k]), `${x},${y}`).toBeLessThanOrEqual(2);
    }
    expect(at(2, 2)[0]).toBeLessThan(5);
    expect(at(509, 2)[0]).toBeGreaterThan(250);
  });

  it('rounded corners stay transparent in the plain icons and get the icon’s background where a system cuts its own shape', () => {
    const corner = (u: number, v: number) => Math.hypot(Math.max(0.2 - u, u - 0.8, 0), Math.max(0.2 - v, v - 0.8, 0)) > 0.2;
    const out = lib.iconPictures(iconSheet((u, v) => (corner(u, v) ? [0, 0, 0, 0] : [200, 100, 0, 255])))!;
    for (const n of [F.small, F.large]) expect(pixel(out[n], 0, 0)[3], n).toBe(0);
    for (const n of [F.touch, F.maskable]) expect(pixel(out[n], 0, 0), n).toEqual([200, 100, 0, 255]);
  });

  it('half-transparent pixels keep their colour and opacity', () => {
    const out = lib.iconPictures(iconSheet((u, v) => (inDisc(u, v, 0.4) ? [255, 0, 0, 128] : [0, 0, 0, 0])))!;
    const [r, g, b, a] = pixel(out[F.large], 256, 256);
    expect(Math.abs(r - 255)).toBeLessThanOrEqual(2);
    expect([g, b]).toEqual([0, 0]);
    expect(Math.abs(a - 128)).toBeLessThanOrEqual(1);
  });

  it('an icon without a background: the manifest’s background colour, else white', () => {
    const sheet = iconSheet((u, v) => (inDisc(u, v, 0.3) ? [255, 0, 102, 255] : [0, 0, 0, 0]));
    const maskable = lib.iconPictures(sheet, [1, 2, 3])![F.maskable];
    expect(pixel(maskable, 2, 2)).toEqual([1, 2, 3, 255]);
    // its picture at 80 %: the motif may reach the edges, a system's cut must not touch it
    expect(pixel(maskable, 256 + Math.round(512 * 0.23), 256)).toEqual([255, 0, 102, 255]);
    expect(pixel(maskable, 256 + Math.round(512 * 0.25), 256)).toEqual([1, 2, 3, 255]);
    expect(pixel(lib.iconPictures(sheet)![F.touch], 2, 2)).toEqual([255, 255, 255, 255]);
    expect(lib.hexColour('#0f1115')).toEqual([15, 17, 21]);
    expect(lib.hexColour('#fff')).toEqual([255, 255, 255]);
    for (const bad of ['red', '#12', undefined, 5]) expect(lib.hexColour(bad)).toBeNull();
  });

  it('a blank icon (nothing drawn, or one colour) and a picture that is no sheet give nothing', () => {
    expect(lib.iconPictures(iconSheet(() => [0, 0, 0, 0]))).toBeNull();
    expect(lib.iconPictures(iconSheet(() => [9, 9, 9, 255]))).toBeNull();
    expect(lib.iconPictures(pictureWithBlock())).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The static server, in-process
// ---------------------------------------------------------------------------

/** One raw HTTP/1.1 request (no client-side path normalization), → status, headers and body. */
function rawGet(port: number, target: string, method = 'GET'): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    const parts: Buffer[] = [];
    socket.on('data', (d) => parts.push(d));
    socket.on('error', reject);
    socket.on('end', () => {
      const text = Buffer.concat(parts).toString('utf8');
      const [head, ...body] = text.split('\r\n\r\n');
      const [statusLine, ...lines] = head.split('\r\n');
      const headers: Record<string, string> = {};
      for (const l of lines) headers[l.slice(0, l.indexOf(':')).toLowerCase()] = l.slice(l.indexOf(':') + 1).trim();
      resolve({ status: Number(statusLine.split(' ')[1]), headers, body: body.join('\r\n\r\n') });
    });
  });
}

describe('the static server (in-process)', () => {
  let world: string;
  let root: string;
  beforeAll(() => {
    world = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg picture serve ✨ '));
    root = path.join(world, 'build dir');
    fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(root, 'empty'));
    fs.mkdirSync(path.join(root, 'with index'));
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>app</title>');
    fs.writeFileSync(path.join(root, 'assets', 'index-x.js'), 'console.log(1)');
    fs.writeFileSync(path.join(root, 'assets', 'index-x.css'), 'body{}');
    fs.writeFileSync(path.join(root, 'assets', 'dsp.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d]));
    fs.writeFileSync(path.join(root, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(path.join(root, 'with index', 'index.html'), 'inner');
    fs.writeFileSync(path.join(root, 'über uns.html'), 'unicode');
    fs.writeFileSync(path.join(world, 'secret.txt'), 'SECRET');
    fs.mkdirSync(path.join(world, 'outside'));
    fs.writeFileSync(path.join(world, 'outside', 'secret.txt'), 'SECRET');
    linkDir(path.join(world, 'outside'), path.join(root, 'link')); // POSIX: a symlink; Windows: a junction
  });
  afterAll(() => removeTreeSync(world));

  it('listens on 127.0.0.1 only, on a port the system picks (port 0), and two at once never share one', async () => {
    const a = await lib.serveFolder(root);
    const b = await lib.serveFolder(root);
    try {
      for (const s of [a, b]) {
        const addr = s.server.address() as net.AddressInfo;
        expect(addr.address).toBe('127.0.0.1');
        expect(addr.port).toBe(s.port);
        expect(s.port).toBeGreaterThan(0);
        expect(s.url).toBe(`http://127.0.0.1:${s.port}/`);
      }
      expect(a.port).not.toBe(b.port);
      expect(fs.readFileSync(HELPER, 'utf8')).toMatch(/\.listen\(0, '127\.0\.0\.1'/);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('serves files with their MIME type, index.html for folders, and never lists a folder', async () => {
    const s = await lib.serveFolder(root);
    try {
      const get = (p: string, m?: string) => rawGet(s.port, p, m);
      expect(await get('/')).toMatchObject({ status: 200, body: '<!doctype html><title>app</title>', headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' } });
      expect(await get('/assets/index-x.js')).toMatchObject({ status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } });
      expect(await get('/assets/index-x.css')).toMatchObject({ status: 200, headers: { 'content-type': 'text/css; charset=utf-8' } });
      expect(await get('/assets/dsp.wasm')).toMatchObject({ status: 200, headers: { 'content-type': 'application/wasm', 'content-length': '4' } });
      expect(await get('/icon.svg')).toMatchObject({ status: 200, headers: { 'content-type': 'image/svg+xml' } });
      expect(await get('/%C3%BCber%20uns.html')).toMatchObject({ status: 200, body: 'unicode' });
      expect(await get('/with%20index/')).toMatchObject({ status: 200, body: 'inner' });
      expect((await get('/assets/')).status).toBe(404); // no listing
      expect((await get('/empty')).status).toBe(404);
      expect((await get('/missing.js')).status).toBe(404);
      const head = await get('/index.html', 'HEAD');
      expect(head).toMatchObject({ status: 200, body: '' });
      expect(Number(head.headers['content-length'])).toBeGreaterThan(0);
      const post = await get('/', 'POST');
      expect(post).toMatchObject({ status: 405, headers: { allow: 'GET, HEAD' } });
    } finally {
      await s.close();
    }
  });

  it('never serves anything outside the folder: dot segments, encoded slashes, backslashes, links', async () => {
    const s = await lib.serveFolder(root);
    try {
      for (const target of ['/../secret.txt', '/..%2fsecret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt', '/..%5csecret.txt', '/assets/..%2f..%2fsecret.txt', '/link/secret.txt', '//secret.txt', `/${encodeURIComponent(path.join(world, 'secret.txt'))}`]) {
        const r = await rawGet(s.port, target);
        expect(r.body, target).not.toContain('SECRET');
        expect(r.status, target).toBe(404);
      }
    } finally {
      await s.close();
    }
  });

  it('answers its own pages (the icon page) without touching the folder', async () => {
    const s = await lib.serveFolder(root, { [lib.ICON_PAGE]: '<p>icon</p>' });
    try {
      expect(await rawGet(s.port, lib.ICON_PAGE)).toMatchObject({ status: 200, body: '<p>icon</p>', headers: { 'content-type': 'text/html; charset=utf-8' } });
    } finally {
      await s.close();
    }
  });

  it('close() ends keep-alive connections too: the port is free afterwards', async () => {
    const s = await lib.serveFolder(root);
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => http.get({ host: '127.0.0.1', port: s.port, path: '/', agent }, (res) => res.resume().on('end', resolve)).on('error', reject));
    await s.close();
    agent.destroy();
    await expect(rawGet(s.port, '/')).rejects.toThrow(/ECONNREFUSED/);
  });
});

// ---------------------------------------------------------------------------
// The helper as the agent runs it
// ---------------------------------------------------------------------------

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

/** A temp project (path with spaces and unicode) holding the seeded helper, as `halugraph init` makes it. */
function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg picture ✨ '));
  fs.mkdirSync(path.join(dir, 'tools', 'cmd'), { recursive: true });
  fs.copyFileSync(HELPER, path.join(dir, 'tools', 'cmd', 'halugraph-picture.mjs'));
  fs.writeFileSync(path.join(dir, '.hlg'), 'halugraph: 0.1.0\nname: picture\n');
  fs.mkdirSync(path.join(dir, 'agents', 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents', 'tmp', 'README.md'), 'scratch\n');
  fs.mkdirSync(path.join(dir, 'agents', 'compiles', ID, 'app', 'public'), { recursive: true });
  return dir;
}

/** A fake build: index.html in agents/compiles/build/<id>/. */
function fakeBuild(project: string): void {
  const dir = path.join(project, 'agents', 'compiles', 'build', ID);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head><title>fake</title></head><body>app</body></html>');
  fs.writeFileSync(path.join(dir, 'assets', 'index-x.js'), 'console.log(1)');
}

/** The process environment with PATH replaced (Windows: whatever the key's letter case). */
function withPath(dirs: string[], extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (k.toUpperCase() !== 'PATH') env[k] = v;
  env.PATH = dirs.join(path.delimiter);
  return { ...env, ...extra };
}

/** This machine's PATH without any folder that holds a playwright (the workspace image installs one globally). */
const PATH_WITHOUT_PLAYWRIGHT = (process.env.PATH ?? process.env.Path ?? '').split(path.delimiter).filter((d) => d && !lib.findOnPath('playwright', { env: { PATH: d, PATHEXT: process.env.PATHEXT } }));

const children = new Set<ChildProcess>();
/** Processes a fake playwright started: killed at the end whatever the helper did. */
const strays = new Set<number>();
afterAll(() => {
  for (const c of children) forceKill(c);
  for (const pid of strays) if (processEntry(pid)) forceKill(pid);
});

/** Runs `node tools/cmd/halugraph-picture.mjs <args>` in `project` (cwd = the project root, as the agent does). */
function runHelper(project: string, args: string[], env: NodeJS.ProcessEnv, limitMs = 90_000): Promise<Run> {
  const started = performance.now();
  const child = spawnNodeWatched([path.join('tools', 'cmd', 'halugraph-picture.mjs'), ...args], { cwd: project, env });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (d) => (stdout += d));
  child.stderr!.on('data', (d) => (stderr += d));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      forceKill(child);
      reject(new Error(`the helper did not end within ${limitMs} ms\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, limitMs);
    child.on('close', (code) => {
      clearTimeout(t);
      children.delete(child);
      resolve({ code, stdout, stderr, ms: performance.now() - started });
    });
  });
}

/** stderr is exactly one JSON line {"error", "hint"}. */
function oneErrorLine(r: Run): { error: string; hint: string } {
  const lines = r.stderr.split('\n').filter((l) => l !== '');
  expect(lines, r.stderr).toHaveLength(1);
  const parsed = JSON.parse(lines[0]) as { error: string; hint: string };
  expect(parsed.error).toBeTruthy();
  expect(parsed.hint).toBeTruthy();
  expect(r.stdout).toBe('');
  return parsed;
}

const FAKE_SOURCE = `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
const mode = process.env.FAKE_PLAYWRIGHT_MODE;
const args = process.argv.slice(2);
const record = (extra) => fs.appendFileSync(process.env.FAKE_PLAYWRIGHT_LOG, JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, ...extra }) + '\\n');
const get = (url) => new Promise((resolve) => http.get(url, (res) => { let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body })); }).on('error', (e) => resolve({ error: e.message })));
if (mode === 'slow' || mode === 'stubborn') {
  // like Playwright's browser: a child in a process group of its own (POSIX), so only the tree finds it
  const grandchild = spawn(process.execPath, [process.env.FAKE_PLAYWRIGHT_SLEEPER], { stdio: 'ignore', detached: true });
  if (mode === 'stubborn') process.on('SIGTERM', () => {}); // ignores the polite stop: the kill must follow
  record({ grandchild: grandchild.pid });
  setInterval(() => {}, 1000);
} else if (mode === 'no-browser') {
  process.stderr.write("browserType.launch: Executable doesn't exist at /nowhere/chrome-linux64/chrome\\n" + 'Please run the following command to download new browsers:\\n    npx playwright install\\n');
  process.exit(1);
} else if (mode === 'fail') {
  process.stderr.write('Navigating to x\\npage.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/\\n');
  process.exit(1);
} else {
  const url = args[args.length - 2];
  const page = await get(url);
  const script = await get(new URL('assets/index-x.js', url).href);
  const outside = await get(new URL('../secret.txt', url).href);
  record({ page, script, outside });
  if (mode !== 'no-file') fs.copyFileSync(process.env.FAKE_PLAYWRIGHT_PNG, path.resolve(args[args.length - 1]));
}
`;

/** A fake `playwright` command on a PATH folder: a sh script (POSIX) or a .cmd (Windows) that runs FAKE_SOURCE. */
function makeFakePlaywright(world: string): string {
  const bin = path.join(world, 'fake bin ✨');
  fs.mkdirSync(bin, { recursive: true });
  const script = path.join(bin, 'fake-playwright.mjs');
  fs.writeFileSync(script, FAKE_SOURCE);
  // ends by itself after a minute: even a broken helper cannot leave it running for long (the test kills it too)
  fs.writeFileSync(path.join(world, 'sleeper.mjs'), 'setInterval(() => {}, 1000);\nsetTimeout(() => process.exit(0), 60_000);\n');
  // Windows: a batch file's text is read in the OEM code page, so the unicode folder comes from %~dp0 (UTF-16
  // inside cmd.exe), never from the file's bytes
  if (IS_WINDOWS) fs.writeFileSync(path.join(bin, 'playwright.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0fake-playwright.mjs" %*\r\n`);
  else fs.writeFileSync(path.join(bin, 'playwright'), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  return bin;
}

function readLog(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** Polls until `pid` is gone from the OS process table (a zombie counts as gone), at most `ms`. */
async function goneWithin(pid: number, ms = 10_000): Promise<boolean> {
  const until = performance.now() + ms;
  for (;;) {
    if (!processEntry(pid)) return true;
    if (performance.now() > until) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

const tmpLeftovers = (project: string) => fs.readdirSync(path.join(project, 'agents', 'tmp')).filter((f) => f !== 'README.md');

describe('the helper with a fake playwright (every exit code, the exact command line, the time limit)', () => {
  let world: string;
  let bin: string;
  let log: string;
  let project: string;
  const goodPng = pictureWithBlock();
  const pngFile = () => path.join(world, 'good.png');
  const env = (mode: string, extra: NodeJS.ProcessEnv = {}) =>
    withPath([bin, ...PATH_WITHOUT_PLAYWRIGHT], { FAKE_PLAYWRIGHT_MODE: mode, FAKE_PLAYWRIGHT_LOG: log, FAKE_PLAYWRIGHT_PNG: pngFile(), FAKE_PLAYWRIGHT_SLEEPER: path.join(world, 'sleeper.mjs'), ...extra });
  const out = () => path.join(project, 'agents', 'compiles', ID, 'app', 'public', 'og-image.png');

  beforeAll(() => {
    world = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg picture fake ✨ '));
    bin = makeFakePlaywright(world);
    fs.writeFileSync(pngFile(), goodPng);
    fs.writeFileSync(path.join(world, 'blank.png'), encodePng(1200, 630, 3, solid(1200, 630, [255, 255, 255])));
    fs.writeFileSync(path.join(world, 'small.png'), pictureWithBlock(800, 600));
  });
  afterAll(() => removeTreeSync(world));
  beforeEach(() => {
    project = makeProject();
    log = path.join(world, `log-${Math.floor(performance.now() * 1000)}.jsonl`);
  });
  afterEach(() => removeTreeSync(project));

  it('usage errors exit 2 with one JSON line; --help prints the usage', async () => {
    for (const args of [[], ['shoot', ID], ['app', '../../etc'], ['app', ID, '--port', '4173']]) {
      const r = await runHelper(project, args, env('record'));
      expect(r.code, args.join(' ')).toBe(EXIT.usage);
      expect(oneErrorLine(r).hint).toMatch(/usage: node tools\/cmd\/halugraph-picture\.mjs/);
    }
    const help = await runHelper(project, ['--help'], env('record'));
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/app\|icon\|remove/);
  });

  it('no build → exit 4, playwright never runs, nothing written', async () => {
    const r = await runHelper(project, ['app', ID], env('record'));
    expect(r.code).toBe(EXIT.missing);
    expect(oneErrorLine(r).error).toContain(`agents/compiles/build/${ID}/index.html`);
    expect(readLog(log)).toEqual([]);
    expect(fs.existsSync(out())).toBe(false);
    // the icon: no icon.svg
    const icon = await runHelper(project, ['icon', ID], env('record'));
    expect(icon.code).toBe(EXIT.missing);
    expect(oneErrorLine(icon).error).toContain('public/icon.svg');
  });

  it('no playwright on the PATH → exit 3, one JSON line, nothing written, nothing left in agents/tmp', async () => {
    fakeBuild(project);
    const r = await runHelper(project, ['app', ID], withPath(PATH_WITHOUT_PLAYWRIGHT));
    expect(r.code).toBe(EXIT.noPlaywright);
    const e = oneErrorLine(r);
    expect(e.error).toBe('playwright is not on the PATH');
    expect(e.hint).toMatch(/never install/);
    expect(fs.existsSync(out())).toBe(false);
    expect(tmpLeftovers(project)).toEqual([]);
  });

  it('runs exactly `playwright screenshot --viewport-size "1200, 630" --wait-for-timeout 3000 <url> <file>` against its own server on port 0, then moves the picture into public/', async () => {
    fakeBuild(project);
    fs.writeFileSync(path.join(world, 'secret.txt'), 'SECRET');
    const r = await runHelper(project, ['app', ID], env('record'));
    expect(r.code, r.stderr).toBe(0);
    const done = JSON.parse(r.stdout) as { file: string; width: number; height: number; url: string };
    expect(done).toMatchObject({ file: `agents/compiles/${ID}/app/public/og-image.png`, width: 1200, height: 630 });
    const [call] = readLog(log) as Array<{ args: string[]; cwd: string; page: { status: number; type: string; body: string }; script: { type: string }; outside: { status: number } }>;
    const port = Number(new URL(done.url).port);
    expect(port).toBeGreaterThan(0);
    expect(port).not.toBe(4173);
    expect(done.url).toBe(`http://127.0.0.1:${port}/`);
    // the arguments arrive one by one, the viewport with its space intact (the .cmd path on Windows too)
    expect(call.args).toEqual(['screenshot', '--viewport-size', '1200, 630', '--wait-for-timeout', '3000', done.url, 'picture.png']);
    // the picture is written into a private folder under agents/tmp/, never straight into the app
    expect(path.relative(path.join(project, 'agents', 'tmp'), call.cwd)).toMatch(/^halugraph-picture-\d+-[a-z0-9]+$/);
    expect(call.page).toMatchObject({ status: 200, type: 'text/html; charset=utf-8' });
    expect(call.page.body).toContain('<title>fake</title>');
    expect(call.script.type).toBe('text/javascript; charset=utf-8');
    expect(call.outside.status).toBe(404);
    expect(fs.readFileSync(out()).equals(goodPng)).toBe(true);
    expect(tmpLeftovers(project)).toEqual([]);
    // the server is closed: nothing answers on its port any more
    await expect(rawGet(port, '/')).rejects.toThrow(/ECONNREFUSED/);
  });

  describe('icon', () => {
    const pub = (f: string) => path.join(project, 'agents', 'compiles', ID, 'app', 'public', f);
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#123"/><circle cx="5" cy="5" r="3" fill="#f06"/></svg>';
    const run = (mode = 'record') => runHelper(project, ['icon', ID], env(mode, { FAKE_PLAYWRIGHT_PNG: path.join(world, 'sheet.png') }));
    beforeAll(() => fs.writeFileSync(path.join(world, 'sheet.png'), iconSheet((u, v) => (inDisc(u, v, 0.3) ? [255, 0, 102, 255] : [17, 34, 51, 255]))));
    beforeEach(() => fs.writeFileSync(pub('icon.svg'), SVG));

    it('one screenshot of icon.svg on the helper’s own page → the touch icon and the manifest’s icons, listed in the manifest (the rest of it kept)', async () => {
      const other = { src: 'mono.svg', sizes: 'any', purpose: 'monochrome' };
      fs.writeFileSync(pub('manifest.webmanifest'), JSON.stringify({ name: 'Bells ✨', icons: [{ src: './icon.svg', sizes: 'any' }, other], display: 'fullscreen' }));
      const r = await run();
      expect(r.code, r.stderr).toBe(0);
      const calls = readLog(log) as Array<{ args: string[]; page: { status: number; body: string } }>;
      expect(calls).toHaveLength(1);
      expect(calls[0].args.slice(0, 5)).toEqual(['screenshot', '--viewport-size', lib.SIZES.icon.join(', '), '--wait-for-timeout', '300']);
      expect(new URL(calls[0].args[5]).pathname).toBe(lib.ICON_PAGE);
      expect(calls[0].page.body).toContain('<img src="icon.svg"');
      const dir = `agents/compiles/${ID}/app/public`;
      expect(JSON.parse(r.stdout)).toMatchObject({ file: `${dir}/apple-touch-icon.png`, files: ['apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'].map((f) => `${dir}/${f}`), width: 180, height: 180 });
      expect(lib.pngSize(fs.readFileSync(pub('apple-touch-icon.png')))).toEqual({ width: 180, height: 180 });
      const manifest = JSON.parse(fs.readFileSync(pub('manifest.webmanifest'), 'utf8')) as Record<string, unknown>;
      expect(manifest).toEqual({
        name: 'Bells ✨',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          other,
        ],
        display: 'fullscreen',
      });
      expect(tmpLeftovers(project)).toEqual([]);
      // again: the same manifest, byte for byte
      const before = fs.readFileSync(pub('manifest.webmanifest'), 'utf8');
      expect((await run()).code).toBe(0);
      expect(fs.readFileSync(pub('manifest.webmanifest'), 'utf8')).toBe(before);
    });

    it('no manifest (an older app, or not installable on purpose): only the touch icon', async () => {
      const r = await run();
      expect(r.code, r.stderr).toBe(0);
      expect(fs.readdirSync(pub('')).sort()).toEqual(['apple-touch-icon.png', 'icon.svg']);
    });

    it('a manifest that is not JSON → exit 5 before any screenshot; a failed screenshot changes nothing', async () => {
      fs.writeFileSync(pub('manifest.webmanifest'), '{ "name": ');
      const bad = await run();
      expect(bad.code).toBe(EXIT.failed);
      expect(oneErrorLine(bad).error).toMatch(/manifest\.webmanifest is not a JSON object/);
      expect(readLog(log)).toEqual([]);
      fs.writeFileSync(pub('manifest.webmanifest'), '{"name":"x"}');
      expect((await run('fail')).code).toBe(EXIT.failed);
      expect(fs.readdirSync(pub('')).sort()).toEqual(['icon.svg', 'manifest.webmanifest']);
      expect(fs.readFileSync(pub('manifest.webmanifest'), 'utf8')).toBe('{"name":"x"}');
    });
  });

  it.each([
    ['no-browser', EXIT.noPlaywright, /no browser installed: .*npx playwright install|no browser installed/],
    ['fail', EXIT.failed, /the screenshot failed: page\.goto: net::ERR_CONNECTION_REFUSED/],
    ['no-file', EXIT.failed, /wrote no PNG/],
  ])('playwright mode %s → exit %i with one clear line; an existing picture stays as it was', async (mode, code, message) => {
    fakeBuild(project);
    fs.writeFileSync(out(), 'the seeded picture');
    const r = await runHelper(project, ['app', ID], env(mode));
    expect(r.code).toBe(code);
    expect(oneErrorLine(r).error).toMatch(message);
    expect(fs.readFileSync(out(), 'utf8')).toBe('the seeded picture');
    expect(tmpLeftovers(project)).toEqual([]);
  });

  it.each([
    ['blank.png', /blank \(one colour\)/],
    ['small.png', /800 × 600, not 1200 × 630/],
  ])('a picture that is %s → exit 5, never moved into the app', async (file, message) => {
    fakeBuild(project);
    const r = await runHelper(project, ['app', ID], env('record', { FAKE_PLAYWRIGHT_PNG: path.join(world, file) }));
    expect(r.code).toBe(EXIT.failed);
    expect(oneErrorLine(r).error).toMatch(message);
    expect(fs.existsSync(out())).toBe(false);
    expect(tmpLeftovers(project)).toEqual([]);
  });

  it.each(['slow', 'stubborn'])('the time limit: a playwright that never ends (%s) → exit 6 in time, its whole process tree gone (OS process table), the server closed', async (mode) => {
    fakeBuild(project);
    fs.writeFileSync(out(), 'the seeded picture');
    const r = await runHelper(project, ['app', ID, '--timeout', '2'], env(mode), 60_000);
    expect(r.code, r.stderr).toBe(EXIT.timeout);
    expect(oneErrorLine(r).error).toBe('the screenshot took longer than 2 s');
    expect(r.ms).toBeGreaterThanOrEqual(1900);
    expect(r.ms).toBeLessThan(30_000); // the limit plus the kill grace, never the fake's forever
    const [call] = readLog(log) as Array<{ pid: number; grandchild: number; args: string[] }>;
    strays.add(call.pid);
    strays.add(call.grandchild);
    expect(call.pid).toBeGreaterThan(0);
    expect(call.grandchild).toBeGreaterThan(0);
    expect(await goneWithin(call.pid), `fake playwright ${call.pid} still runs`).toBe(true);
    expect(await goneWithin(call.grandchild), `its child ${call.grandchild} still runs`).toBe(true);
    await expect(rawGet(Number(new URL(call.args[5]).port), '/')).rejects.toThrow(/ECONNREFUSED/);
    expect(fs.readFileSync(out(), 'utf8')).toBe('the seeded picture');
    expect(tmpLeftovers(project)).toEqual([]);
  });

  it('remove: deletes og-image.png (only that file), and says so; again → removed: false', async () => {
    fs.writeFileSync(out(), 'x');
    fs.writeFileSync(path.join(path.dirname(out()), 'icon.svg'), '<svg/>');
    const r = await runHelper(project, ['remove', ID], env('record'));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ file: `agents/compiles/${ID}/app/public/og-image.png`, removed: true });
    expect(fs.existsSync(out())).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(out()), 'icon.svg'))).toBe(true);
    expect(JSON.parse((await runHelper(project, ['remove', ID], env('record'))).stdout)).toMatchObject({ removed: false });
  });
});

// ---------------------------------------------------------------------------
// The real thing: a real build, the repo's Playwright and its Chromium
// ---------------------------------------------------------------------------

const BIN = path.join(REPO, 'node_modules', '.bin');
const PLAYWRIGHT_CLI = path.join(REPO, 'node_modules', '@playwright', 'test', 'cli.js');

/** Why the real screenshot cannot run here, or null when it can (Chromium and its headless shell installed). */
function realPlaywrightMissing(): string | null {
  if (!lib.findOnPath('playwright', { env: { PATH: BIN, PATHEXT: process.env.PATHEXT } })) return 'no playwright in node_modules/.bin';
  const r = spawnSync(process.execPath, [PLAYWRIGHT_CLI, 'install', '--dry-run', 'chromium'], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
  const dirs = [...String(r.stdout).matchAll(/Install location:\s*(.+)$/gm)].map((m) => m[1].trim()).filter((d) => !/ffmpeg/i.test(d));
  if (r.status !== 0 || dirs.length === 0) return `playwright install --dry-run chromium failed: ${String(r.stderr || r.stdout).trim().split('\n')[0]}`;
  const missing = dirs.filter((d) => !fs.existsSync(d));
  return missing.length ? `Chromium is not installed (npx playwright install chromium): ${missing.join(', ')}` : null;
}
const MISSING = realPlaywrightMissing();
const real = MISSING ? `(skipped: ${MISSING})` : '';

/** Processes whose command line contains `marker` (POSIX: ps; Windows: Win32_Process). */
function processesWith(marker: string): string[] {
  if (IS_WINDOWS) {
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${marker.replace(/'/g, "''")}') -and $_.ProcessId -ne $PID } | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return r.stdout.split(/\r?\n/).filter(Boolean);
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,stat=,args='], { encoding: 'utf8' });
  return r.stdout.split('\n').filter((l) => l.includes(marker) && !/^\s*\d+\s+Z/.test(l));
}

describe.skipIf(MISSING !== null)(`the real screenshot: the vite-app template built with Vite, photographed with the repo's Playwright ${real}`, () => {
  let project: string;
  let marker: string;
  beforeAll(() => {
    project = makeProject();
    const app = path.join(project, 'agents', 'compiles', ID, 'app');
    removeTreeSync(app);
    copyDir(path.join(PROJECT, 'process', 'templates', 'vite-app'), app);
    const build = spawnSync(process.execPath, [path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', app, '--outDir', `../../build/${ID}`, '--emptyOutDir', '--base', './'], { encoding: 'utf8', timeout: 120_000, windowsHide: true });
    expect(build.stdout + build.stderr).toContain('✓ built in');
    // the browser's profile folder lands in this temp folder: its name finds every process of this run
    marker = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-picture-real-'));
  });
  afterAll(() => {
    removeTreeSync(project);
    removeTreeSync(marker);
  });
  const env = () => withPath([BIN, ...PATH_WITHOUT_PLAYWRIGHT], { TMPDIR: marker, TMP: marker, TEMP: marker });

  it('app: a 1200 × 630 PNG of the running app (styled, not blank), and nothing left running', async () => {
    const r = await runHelper(project, ['app', ID], env());
    expect(r.code, r.stderr).toBe(0);
    const done = JSON.parse(r.stdout) as { file: string; url: string };
    expect(Number(new URL(done.url).port)).toBeGreaterThan(0);
    const png = fs.readFileSync(path.join(project, done.file));
    expect(lib.pngSize(png)).toEqual({ width: 1200, height: 630 });
    const img = lib.decodePng(png)!;
    const colours = new Map<string, number>();
    for (let i = 0; i < img.data.length; i += img.channels) {
      const key = Array.from(img.data.subarray(i, i + 3)).join(',');
      colours.set(key, (colours.get(key) ?? 0) + 1);
    }
    expect(colours.size).toBeGreaterThan(2); // not blank
    // the most common colour is style.css's light background (#f6f7fb): the stylesheet and the module script were
    // served with their MIME types, so the app ran — an unstyled page (or the hlg-seo header alone) is white
    const [top] = [...colours.entries()].sort((a, b) => b[1] - a[1]);
    expect(top[0]).toBe('246,247,251');
    // the button of the reference compile, in the accent colour (#3d5afe)
    expect(colours.get('61,90,254') ?? 0).toBeGreaterThan(500);
    expect(tmpLeftovers(project)).toEqual([]);
    await expect(rawGet(Number(new URL(done.url).port), '/')).rejects.toThrow(/ECONNREFUSED/);
    expect(processesWith(marker)).toEqual([]);
  });

  it('icon: icon.svg as the touch icon and the manifest icons, scaled to fill them', async () => {
    const pub = path.join(project, 'agents', 'compiles', ID, 'app', 'public');
    fs.mkdirSync(pub, { recursive: true });
    fs.writeFileSync(path.join(pub, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#112233"/><circle cx="5" cy="5" r="3" fill="#ff0066"/></svg>');
    const r = await runHelper(project, ['icon', ID], env());
    expect(r.code, r.stderr).toBe(0);
    const img = lib.decodePng(fs.readFileSync(path.join(pub, 'apple-touch-icon.png')))!;
    expect([img.width, img.height]).toEqual([180, 180]);
    const at = (x: number, y: number) => Array.from(img.data.subarray((y * 180 + x) * img.channels, (y * 180 + x) * img.channels + 3));
    expect(at(2, 2)).toEqual([0x11, 0x22, 0x33]);
    expect(at(177, 177)).toEqual([0x11, 0x22, 0x33]);
    expect(at(90, 90)).toEqual([0xff, 0x00, 0x66]);
    // the starter's manifest is there: a real browser's pixels give the four pictures, and the manifest lists them
    for (const [f, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable-512.png', 512]] as const) {
      const png = fs.readFileSync(path.join(pub, f));
      expect(lib.pngSize(png), f).toEqual({ width: size, height: size });
      expect(pixel(png, 2, 2), f).toEqual([0x11, 0x22, 0x33, 255]);
      expect(pixel(png, size / 2, size / 2), f).toEqual([0xff, 0x00, 0x66, 255]);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(pub, 'manifest.webmanifest'), 'utf8')) as { icons: Array<{ src: string }> };
    expect(manifest.icons.map((i) => i.src)).toEqual(['icon-192.png', 'icon-512.png', 'icon-maskable-512.png']);
    expect(processesWith(marker)).toEqual([]);
  });
});
