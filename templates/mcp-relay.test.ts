/**
 * The project's MCP relay `project/tools/cmd/halugraph-mcp.mjs` (spec §6.5 "Transport"), on its own: the
 * pure helpers imported as a library, and the real relay process (spawned the way an agent CLI does,
 * `node tools/cmd/halugraph-mcp.mjs` with a relative path) against `FakeHalugraph`, a stand-in for the
 * server's `GET /mcp` + `Upgrade: halugraph-mcp` endpoint (mcpRelayHarness.ts). The relay with the REAL
 * server is covered by the server's MCP integration tests (src/server/mcp/).
 *
 * Covered: the wire constants equal src/shared/api.ts; byte-exact piping both ways (odd JSON spacing, key
 * order, unicode, CR, 8 MiB lines, 200 calls in parallel); offline start (the relay answers the handshake
 * itself, then replays it with private ids and sends the three list_changed once halugraph appears);
 * reconnect after a crash (in-flight requests fail with -32000 and the spec's message, subscriptions and
 * the log level come back, answers to the replay never reach the client); the trust rules (instance.json of
 * another project, a remote url, a stale pid, a relay outside a project, the working folder is not used;
 * Windows roots ignore letter case); socket / named pipe first, then TCP; refusals, a hung server and a
 * 101 for another protocol; exit on end of stdin, SIGINT, SIGTERM (Windows: Ctrl+C, Ctrl+Break) and a
 * closed stdout, never leaving a connection open; stdout carries nothing but JSON-RPC; and the official
 * MCP client (`@modelcontextprotocol/client`, its zod schemas) accepts the relay's own answers.
 *
 * Platform notes: on Windows the agent socket is a named pipe and signals are console control events
 * (spawnNodeWatched `signals`, signalChild); SIGTERM does not exist there (its test is POSIX-only, Ctrl+Break
 * is the Windows counterpart). The "util/halugraph.sock of this project" fallback is POSIX-only (Windows has
 * no unix socket in util/; the client does not use it either).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { MCP_ENV_HEADER, MCP_PATH, MCP_PROTOCOL_VERSIONS, MCP_RELAY_HEADER, MCP_UPGRADE_PROTOCOL } from '../src/shared/api';
import { cpuMs, makeRng } from '../src/shared/testHelpers';
import { signalChild } from '../src/server/testSpawn';
import { linkDir } from './testPlatform';
import {
  ChildStdioTransport,
  FakeHalugraph,
  IS_WINDOWS,
  RELAY_NODE,
  RELAY_SOURCE,
  cpuSecondsOf,
  makeRelayProject,
  pidAlive,
  processEntry,
  rssBytesOf,
  spawnRelay,
  until,
  type FakeOptions,
  type Msg,
  type RelayProcess,
  type RelayProject,
  type RelaySpawnOptions,
} from './mcpRelayHarness';

// Relay processes, fake servers, reconnect backoffs: real time, real sockets. Generous budgets for a loaded
// machine (Windows: node start ~0.3 s); the tests check behaviour, the CPU budgets below check speed.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

/** What the relay exports when imported as a library (it only runs when started as a program). */
interface RelayLib {
  MCP_PATH: string;
  MCP_UPGRADE_PROTOCOL: string;
  MCP_RELAY_HEADER: string;
  MCP_ENV_HEADER: string;
  MCP_PROTOCOL_VERSIONS: readonly string[];
  RELAY_VERSION: string;
  NOT_RUNNING: string;
  CONNECT_TIMEOUT_MS: number;
  negotiateVersion(requested: unknown): string;
  rootKey(p: string, platform?: NodeJS.Platform): string;
  sameRoot(a: string, b: string, platform?: NodeJS.Platform): boolean;
  isLocalIp(address: string, interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): boolean;
  tcpTarget(
    instance: unknown,
    deps?: { lookup?: (host: string, opts: { all: true }) => Promise<Array<{ address: string; family: number }>>; hostname?: string; interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]> },
  ): Promise<{ host: string; port: number } | { error: string }>;
  isPipePath(p: string): boolean;
  socketCandidates(root: string, instance: unknown, platform?: NodeJS.Platform): string[];
  envHeader(env: Record<string, string | undefined>): string;
  lineSplitter(
    onLine: (line: Buffer) => void,
    opts?: { maxBytes?: number; onOversized?: (info: { ended: boolean; bytes: number; head: Buffer; tail: Buffer }) => void },
  ): ((chunk: Buffer) => void) & { buffered(): number };
  LIMITS: Record<RelayLimit, number>;
  relayLimits(env: Record<string, string | undefined>): Record<RelayLimit, number>;
  parentGone(startPpid: number, deps: { platform: NodeJS.Platform; ppid: number; isDead: (pid: number) => boolean }): boolean;
  peekRequestId(head: Buffer, tail: Buffer): string | number | null;
  isBlank(line: Buffer): boolean;
  responseIds(line: Buffer): unknown[] | null;
  readInstance(root: string): { instance?: Record<string, unknown>; why?: string };
  offlineAnswer(msg: unknown, failure?: { message: string; reason?: string }): Msg | Msg[] | null;
  findProjectRoot(argv1: string | undefined, moduleFile: string, isFile?: (p: string) => boolean): string | null;
}

type RelayLimit = 'watchdogMs' | 'stallMs' | 'maxPendingBytes' | 'maxLineBytes' | 'maxClientLineBytes' | 'maxQueueBytes' | 'maxRssBytes';

let lib: RelayLib;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).__halugraphMcpRelayLibrary = true;
  lib = (await import(pathToFileURL(RELAY_SOURCE).href)) as RelayLib;
});

const NOT_RUNNING = 'halugraph is not running for this project — ask the user to start it';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('wire constants (spec §6.5: the relay cannot import src/shared/api.ts, so it mirrors it)', () => {
  it('equal src/shared/api.ts', () => {
    expect(lib.MCP_PATH).toBe(MCP_PATH);
    expect(lib.MCP_UPGRADE_PROTOCOL).toBe(MCP_UPGRADE_PROTOCOL);
    expect(lib.MCP_RELAY_HEADER).toBe(MCP_RELAY_HEADER);
    expect(lib.MCP_ENV_HEADER).toBe(MCP_ENV_HEADER);
    expect([...lib.MCP_PROTOCOL_VERSIONS]).toEqual([...MCP_PROTOCOL_VERSIONS]);
    expect(lib.RELAY_VERSION).toBe('1');
  });

  it('the in-flight error message is the spec\'s, word for word', () => {
    expect(lib.NOT_RUNNING).toBe(NOT_RUNNING);
    expect(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'spec.md'), 'utf8').replace(/\s+/g, ' ')).toContain(`("${NOT_RUNNING}")`);
  });

  it('the relay is dependency-free: only node: built-ins, no ${…}, a node shebang, LF', () => {
    const src = fs.readFileSync(RELAY_SOURCE, 'utf8');
    expect(src.startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(src).not.toContain('\r');
    const imports = [...src.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) expect(spec, spec).toMatch(/^node:[a-z_/]+$/);
    expect(src).not.toMatch(/\brequire\(|import\(/);
  });

  // The one runaway relay ever seen (99% CPU, 13.8 GB and growing, deaf to end of stdin and SIGTERM) was a
  // readFileSync of a util/instance.json that led to /dev/zero: a whole-file read of something endless blocks
  // the event loop for good, so no watchdog in it can run. Every file read of the relay has a fixed size.
  it('reads files only with a fixed upper bound (no readFileSync / readFile / createReadStream: they read until EOF, which may never come)', () => {
    const src = fs.readFileSync(RELAY_SOURCE, 'utf8');
    expect(src).not.toMatch(/\breadFileSync\b|\breadFile\b|createReadStream|\bfs\.promises\b|'node:fs\/promises'/);
    // the one read there is: an fd opened without blocking, fstat'ed, read into a buffer of the file's size + 1
    expect(src.match(/\bfs\.readSync\(/g)?.length).toBe(1);
  });
});

describe('the relay\'s limits (it runs for hours in every project: nothing may grow without bound)', () => {
  it('defaults: the server\'s 64 MB for unsent output and lines from halugraph, a 2 s watchdog, 1 GiB of memory at most', () => {
    expect(lib.LIMITS).toEqual({
      watchdogMs: 2000,
      stallMs: 120_000,
      maxPendingBytes: 64 * 1024 * 1024,
      maxLineBytes: 64 * 1024 * 1024,
      maxClientLineBytes: 16 * 1024 * 1024,
      maxQueueBytes: 16 * 1024 * 1024,
      maxRssBytes: 1024 * 1024 * 1024,
    });
    expect(lib.relayLimits({})).toEqual(lib.LIMITS);
  });

  it('HALUGRAPH_MCP_TEST_LIMITS (halugraph\'s tests) can only lower them; anything else is ignored', () => {
    const env = (v: unknown) => ({ HALUGRAPH_MCP_TEST_LIMITS: typeof v === 'string' ? v : JSON.stringify(v) });
    expect(lib.relayLimits(env({ stallMs: 1500, watchdogMs: 100, maxPendingBytes: 1024 }))).toEqual({ ...lib.LIMITS, stallMs: 1500, watchdogMs: 100, maxPendingBytes: 1024 });
    for (const bad of [{ stallMs: 10 ** 9 }, { maxRssBytes: -1 }, { maxLineBytes: 0 }, { maxQueueBytes: 'x' }, { watchdogMs: Number.NaN }, { watchdogMs: 1 }, { nope: 5 }, [1], null, 7])
      expect(lib.relayLimits(env(bad)), JSON.stringify(bad)).toEqual(lib.LIMITS);
    for (const junk of ['', '{', 'null', '"x"']) expect(lib.relayLimits(env(junk)), junk).toEqual(lib.LIMITS);
  });
});

describe('tools/doc/halugraph-mcp.md says what the relay does on its own, with its numbers', () => {
  it('the watchdog, the stall time and the size limits, as LIMITS has them', () => {
    const doc = fs.readFileSync(path.join(path.dirname(RELAY_SOURCE), '..', 'doc', 'halugraph-mcp.md'), 'utf8').replace(/\s+/g, ' ');
    const section = doc.slice(doc.indexOf('## How it finds halugraph'), doc.indexOf('## Checking the setup'));
    expect(section).toContain(`checked every ${lib.LIMITS.watchdogMs / 1000} s, when the agent CLI that started it is gone`);
    expect(section).toContain(`takes nothing for ${lib.LIMITS.stallMs / 60_000} minutes, or ${lib.LIMITS.maxPendingBytes / 1024 / 1024} MB of output nobody reads, ends it`);
    expect(section).toContain(`sends a line over ${lib.LIMITS.maxLineBytes / 1024 / 1024} MB, is dropped like a crash`);
    expect(doc).toContain(`passes on at most ${lib.LIMITS.maxClientLineBytes / 1024 / 1024} MB`);
    expect(doc).toContain('HALUGRAPH_MCP_TEST_LIMITS');
  });
});

describe('parentGone (the relay ends when the agent CLI that started it is gone, even if its stdin never ends)', () => {
  const never = () => false;
  it('POSIX: the parent changed (the orphan was taken over by init or a subreaper)', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(lib.parentGone(4242, { platform, ppid: 4242, isDead: never }), platform).toBe(false);
      expect(lib.parentGone(4242, { platform, ppid: 1, isDead: never }), platform).toBe(true);
      expect(lib.parentGone(4242, { platform, ppid: 1756350, isDead: never }), platform).toBe(true); // WSL's /init, a subreaper
      // started by init (a container's entrypoint, or an orphan from the start): nothing to watch
      expect(lib.parentGone(1, { platform, ppid: 1, isDead: () => true }), platform).toBe(false);
      expect(lib.parentGone(0, { platform, ppid: 0, isDead: () => true }), platform).toBe(false);
    }
  });

  it('Windows: the parent pid no longer runs (Windows never re-parents: ppid keeps the dead parent\'s pid)', () => {
    expect(lib.parentGone(4242, { platform: 'win32', ppid: 4242, isDead: never })).toBe(false);
    expect(lib.parentGone(4242, { platform: 'win32', ppid: 4242, isDead: (pid) => pid === 4242 })).toBe(true);
    expect(lib.parentGone(0, { platform: 'win32', ppid: 0, isDead: () => true })).toBe(false);
  });
});

describe('negotiateVersion (offline initialize)', () => {
  it('echoes every version halugraph negotiates, answers the newest to anything else (never a 2026-era version)', () => {
    for (const v of MCP_PROTOCOL_VERSIONS) expect(lib.negotiateVersion(v)).toBe(v);
    for (const v of ['2026-07-28', '2024-10-07', '', undefined, null, 20251125, { v: 1 }, '2025-11-25 ']) expect(lib.negotiateVersion(v)).toBe('2025-11-25');
  });
});

describe('sameRoot (instance.json trust, like the client and the server)', () => {
  it('POSIX: exact after resolving; letter case matters', () => {
    expect(lib.sameRoot('/home/a/synth', '/home/a/synth/', 'linux')).toBe(true);
    expect(lib.sameRoot('/home/a/synth', '/home/a/./x/../synth', 'linux')).toBe(true);
    expect(lib.sameRoot('/home/a/synth', '/home/a/Synth', 'linux')).toBe(false);
    expect(lib.sameRoot('/home/a/synth', '/home/a/synth2', 'linux')).toBe(false);
  });

  it('Windows: letter case and separators do not matter (C:\\Art\\Synth = c:/art/synth/)', () => {
    expect(lib.sameRoot('C:\\Art\\Synth', 'c:/art/synth/', 'win32')).toBe(true);
    expect(lib.sameRoot('C:\\Users\\Me\\Ünïcode ✨', 'c:\\users\\me\\ünïcode ✨', 'win32')).toBe(true);
    expect(lib.sameRoot('C:\\Art\\Synth', 'C:\\Art\\Synth2', 'win32')).toBe(false);
    expect(lib.sameRoot('C:\\Art\\Synth', 'D:\\Art\\Synth', 'win32')).toBe(false);
    expect(lib.rootKey('C:\\Art\\Synth\\', 'win32')).toBe(lib.rootKey('c:/art/synth', 'win32'));
  });

  it('a link to the project counts as the project (real paths compared)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg same root ✨ '));
    try {
      const real = path.join(base, 'real project');
      fs.mkdirSync(real);
      linkDir(real, path.join(base, 'link'));
      expect(lib.sameRoot(path.join(base, 'link'), real)).toBe(true);
      fs.mkdirSync(path.join(base, 'other'));
      expect(lib.sameRoot(path.join(base, 'other'), real)).toBe(false);
      expect(lib.sameRoot(path.join(base, 'missing'), real)).toBe(false);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('isLocalIp / tcpTarget (the TCP fallback only ever goes to this machine)', () => {
  const ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
    eth0: [
      { address: '192.168.7.20', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null },
      { address: 'fe80::1234:5678', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '00:00:00:00:00:00', internal: false, cidr: null, scopeid: 2 },
    ],
  };

  it('loopback, unspecified, IPv4-mapped and local interface addresses are local; names and other hosts are not', () => {
    for (const ip of ['127.0.0.1', '127.5.6.7', '0.0.0.0', '::1', '[::1]', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '[::ffff:7f00:1]', '192.168.7.20', 'fe80::1234:5678', 'FE80::1234:5678%eth0']) {
      expect(lib.isLocalIp(ip, ifaces), ip).toBe(true);
    }
    for (const ip of ['192.168.7.21', '8.8.8.8', '192.0.2.1', '::ffff:8.8.8.8', '2001:db8::1', 'localhost', 'example.com', '', ' ', '127.0.0.1.example.com']) {
      expect(lib.isLocalIp(ip, ifaces), ip).toBe(false);
    }
  });

  const never = () => Promise.reject(new Error('must not resolve this name'));

  it('accepts the url of a local server (unspecified → loopback), else host + port', async () => {
    expect(await lib.tcpTarget({ url: 'http://127.0.0.1:4747/' }, { lookup: never })).toEqual({ host: '127.0.0.1', port: 4747 });
    expect(await lib.tcpTarget({ url: 'http://0.0.0.0:4748/' }, { lookup: never })).toEqual({ host: '127.0.0.1', port: 4748 });
    expect(await lib.tcpTarget({ url: 'http://[::]:4749/' }, { lookup: never })).toEqual({ host: '::1', port: 4749 });
    expect(await lib.tcpTarget({ url: 'http://[::1]:4750/' }, { lookup: never })).toEqual({ host: '::1', port: 4750 });
    expect(await lib.tcpTarget({ url: 'http://LOCALHOST:4751/' }, { lookup: never })).toEqual({ host: 'localhost', port: 4751 });
    expect(await lib.tcpTarget({ url: 'http://192.168.7.20:4752/' }, { lookup: never, interfaces: ifaces })).toEqual({ host: '192.168.7.20', port: 4752 });
    expect(await lib.tcpTarget({ url: 'nonsense', host: '127.0.0.1', port: 4753 }, { lookup: never })).toEqual({ host: '127.0.0.1', port: 4753 });
  });

  it('refuses remote hosts and never asks DNS about a foreign name', async () => {
    const lookup = vi.fn(never);
    for (const url of ['http://192.0.2.1:4747/', 'http://8.8.8.8:4747/', 'http://example.invalid:4747/', 'http://halugraph.example.com/', 'http://[2001:db8::1]:4747/']) {
      const r = await lib.tcpTarget({ url }, { lookup, interfaces: ifaces, hostname: 'my-box' });
      expect('error' in r && r.error, url).toMatch(/not an address of this machine/);
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  it('this machine\'s own name only when it resolves to local addresses', async () => {
    const lookup = vi.fn(async () => [{ address: '127.0.1.1', family: 4 }]);
    expect(await lib.tcpTarget({ url: 'http://My-Box:4747/' }, { lookup, hostname: 'my-box', interfaces: ifaces })).toEqual({ host: '127.0.1.1', port: 4747 });
    expect(await lib.tcpTarget({ url: 'http://my-box.local:4747/' }, { lookup, hostname: 'my-box', interfaces: ifaces })).toEqual({ host: '127.0.1.1', port: 4747 });
    const remote = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }, { address: '203.0.113.9', family: 4 }]);
    expect(await lib.tcpTarget({ url: 'http://my-box:4747/' }, { lookup: remote, hostname: 'my-box', interfaces: ifaces })).toHaveProperty('error');
    const fails = vi.fn(never);
    expect(await lib.tcpTarget({ url: 'http://my-box:4747/' }, { lookup: fails, hostname: 'my-box', interfaces: ifaces })).toHaveProperty('error');
  });

  it('refuses unusable instance data', async () => {
    for (const inst of [null, undefined, 'x', [], {}, { url: 'https://127.0.0.1:4747/' }, { url: 'http://127.0.0.1:0/' }, { host: '127.0.0.1', port: 70000 }, { host: '127.0.0.1', port: '4747' }, { host: '', port: 4747 }]) {
      expect(await lib.tcpTarget(inst, { lookup: never }), JSON.stringify(inst)).toHaveProperty('error');
    }
  });
});

describe('socketCandidates (the agent socket / named pipe first)', () => {
  it('POSIX: the socket of instance.json (relative to the root), then util/halugraph.sock; never a pipe name', () => {
    const root = '/p/my project';
    const own = '/p/my project/util/halugraph.sock';
    expect(lib.socketCandidates(root, { socket: '/tmp/halugraph-abc.sock' }, 'linux')).toEqual(['/tmp/halugraph-abc.sock', own]);
    expect(lib.socketCandidates(root, { socket: 'util/halugraph.sock' }, 'linux')).toEqual([own]);
    expect(lib.socketCandidates(root, { socket: '\\\\.\\pipe\\halugraph-abc' }, 'darwin')).toEqual([own]);
    expect(lib.socketCandidates(root, { socket: null }, 'linux')).toEqual([own]);
    expect(lib.socketCandidates(root, null, 'linux')).toEqual([own]);
  });

  it('Windows: only the named pipe instance.json names (no unix sockets)', () => {
    expect(lib.socketCandidates('C:\\p', { socket: '\\\\.\\pipe\\halugraph-0123456789ab' }, 'win32')).toEqual(['\\\\.\\pipe\\halugraph-0123456789ab']);
    expect(lib.socketCandidates('C:\\p', { socket: '//./pipe/halugraph-x' }, 'win32')).toEqual(['//./pipe/halugraph-x']);
    expect(lib.socketCandidates('C:\\p', { socket: 'C:\\p\\util\\halugraph.sock' }, 'win32')).toEqual([]);
    expect(lib.socketCandidates('C:\\p', null, 'win32')).toEqual([]);
    expect(lib.isPipePath('\\\\?\\PIPE\\x')).toBe(true);
    expect(lib.isPipePath('\\\\.\\pipe\\')).toBe(false);
    expect(lib.isPipePath('C:\\pipe\\x')).toBe(false);
  });
});

describe('envHeader (x-halugraph-mcp-env)', () => {
  it('reports exactly the two variables that are set, as strings', () => {
    expect(JSON.parse(lib.envHeader({}))).toEqual({});
    expect(JSON.parse(lib.envHeader({ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0', HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '600', OTHER: 'x' }))).toEqual({ autoBackgroundMs: '0', toolTimeoutSec: '600' });
    expect(JSON.parse(lib.envHeader({ HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '' }))).toEqual({ toolTimeoutSec: '' });
  });

  it('is always a valid header value: odd characters escaped (still the same JSON), long values cut', () => {
    const odd = 'ü✨𝄞"\\\r\n\u0000\u007f x';
    const header = lib.envHeader({ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: odd, HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '9'.repeat(5000) });
    expect(() => http.validateHeaderValue(MCP_ENV_HEADER, header)).not.toThrow();
    expect(header).toMatch(/^[\x20-\x7e]+$/);
    const parsed = JSON.parse(header) as Record<string, string>;
    expect(parsed.autoBackgroundMs).toBe(odd);
    expect(parsed.toolTimeoutSec.length).toBeLessThanOrEqual(64);
  });
});

describe('lineSplitter / isBlank / responseIds (the only parsing the relay does)', () => {
  it('splits any chunking of a byte stream into exactly the original lines (seeded, unicode cut mid-character)', () => {
    for (const seed of [1, 2, 3, 42, 4242, 99991]) {
      const rng = makeRng(seed);
      const words = ['{"a":1}', 'ü✨𝄞', '\u2028', 'x'.repeat(1 + rng.int(70_000)), '"\\n"', '\r', ' '];
      const lines: Buffer[] = [];
      for (let i = 0; i < 40; i++) lines.push(Buffer.from(Array.from({ length: rng.int(6) }, () => rng.pick(words)).join(''), 'utf8'));
      const stream = Buffer.concat(lines.flatMap((l) => [l, Buffer.from('\n')]));
      const got: Buffer[] = [];
      const split = lib.lineSplitter((l) => got.push(Buffer.from(l)));
      for (let at = 0; at < stream.length; ) {
        const n = rng.chance(0.2) ? 1 : 1 + rng.int(9000);
        split(stream.subarray(at, at + n));
        at += n;
      }
      expect(got.length, `seed ${seed}`).toBe(lines.length);
      got.forEach((l, i) => expect(l.equals(lines[i]), `seed ${seed} line ${i}`).toBe(true));
    }
  });

  it('keeps an unfinished line until its newline arrives', () => {
    const got: string[] = [];
    const split = lib.lineSplitter((l) => got.push(l.toString('utf8')));
    split(Buffer.from('{"a":'));
    split(Buffer.from('1}'));
    expect(got).toEqual([]);
    split(Buffer.from('\n{"b":2}\n{"c"'));
    expect(got).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('a line over maxBytes is never held: dropped up to its newline, reported once when it goes over and once when it ends (seeded)', () => {
    for (const seed of [5, 17, 2026, 31337]) {
      const rng = makeRng(seed);
      const max = 1000 + rng.int(3000);
      const lines: Buffer[] = [];
      for (let i = 0; i < 60; i++) {
        const len = rng.pick([0, 1, rng.int(max), max, max + 1, max + 1 + rng.int(4 * max), 20 * max]);
        lines.push(Buffer.from(Array.from({ length: len }, (_, k) => String.fromCharCode(97 + ((k * 7 + i) % 26))).join('')));
      }
      const stream = Buffer.concat(lines.flatMap((l) => [l, Buffer.from('\n')]));
      const got: Buffer[] = [];
      const reports: Array<{ ended: boolean; bytes: number; head: string; tail: string }> = [];
      let maxHeld = 0;
      const split = lib.lineSplitter((l) => got.push(Buffer.from(l)), {
        maxBytes: max,
        onOversized: (info) => reports.push({ ended: info.ended, bytes: info.bytes, head: info.head.toString(), tail: info.tail.toString() }),
      });
      for (let at = 0; at < stream.length; ) {
        const n = rng.chance(0.1) ? 1 : 1 + rng.int(2 * max);
        split(stream.subarray(at, at + n));
        maxHeld = Math.max(maxHeld, split.buffered());
        at += n;
      }
      const short = lines.filter((l) => l.length <= max);
      const long = lines.filter((l) => l.length > max);
      expect(got.map(String), `seed ${seed}`).toEqual(short.map(String));
      expect(maxHeld, `seed ${seed}: bytes held at most`).toBeLessThanOrEqual(max);
      expect(reports.filter((r) => !r.ended).length, `seed ${seed}: one report when a line goes over`).toBe(long.length);
      const ends = reports.filter((r) => r.ended);
      expect(ends.map((r) => r.bytes), `seed ${seed}`).toEqual(long.map((l) => l.length));
      ends.forEach((r, i) => {
        expect(r.head, `seed ${seed} line ${i} head`).toBe(long[i].subarray(0, 256).toString());
        expect(r.tail, `seed ${seed} line ${i} tail`).toBe(long[i].subarray(long[i].length - 256).toString());
      });
      expect(split.buffered()).toBe(0);
    }
  });

  it('peekRequestId: the id of an oversized request, from its first bytes or its last (the TypeScript SDK writes it last)', () => {
    const peek = (raw: string) => lib.peekRequestId(Buffer.from(raw.slice(0, 256)), Buffer.from(raw.slice(-256)));
    const pad = 'x'.repeat(5000);
    expect(peek(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"a":"${pad}"}}`)).toBe(7);
    expect(peek(`{"id":"r-ü","jsonrpc":"2.0","method":"tools/call","params":{"a":"${pad}"}}`)).toBe('r-ü');
    expect(peek(`{"method":"tools/call","params":{"a":"${pad}"},"jsonrpc":"2.0","id":12}`)).toBe(12);
    expect(peek(`{ "method" : "tools/call", "params" : { "a" : "${pad}" }, "jsonrpc" : "2.0", "id" : "q\\"x" }\r`)).toBe('q"x');
    // no id where a request keeps it: nested ids and ids inside strings do not count
    expect(peek(`{"method":"tools/call","params":{"a":"${pad}","b":{"id":5}}}`)).toBeNull();
    expect(peek(`{"method":"notifications/x","params":{"a":"${pad}\\"id\\":5}"}}`)).toBeNull();
    expect(peek(`{"method":"x","params":{"a":"${pad}"}}`)).toBeNull();
    expect(peek(pad)).toBeNull();
    expect(peek(`{"jsonrpc":"2.0","id":{"x":1},"method":"x","params":"${pad}"}`)).toBeNull();
  });

  it('blank = only spaces, tabs and CR', () => {
    for (const s of ['', ' ', '\r', ' \t\r ']) expect(lib.isBlank(Buffer.from(s)), JSON.stringify(s)).toBe(true);
    for (const s of ['{}', ' {}', '\r{', 'x']) expect(lib.isBlank(Buffer.from(s)), JSON.stringify(s)).toBe(false);
  });

  /** The reference: what a full JSON parse says (responses = result / error and no method); null = not JSON. */
  const reference = (raw: string): unknown[] | null => {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      return null;
    }
    return (Array.isArray(v) ? v : [v]).filter((m): m is Msg => typeof m === 'object' && m !== null && !('method' in m) && 'id' in m && ('result' in m || 'error' in m)).map((m) => m.id);
  };

  it('finds the ids of responses (fast path and full parse agree with a JSON parse — seeded)', () => {
    const fixed = [
      '{"jsonrpc":"2.0","id":7,"result":{}}',
      '{"jsonrpc":"2.0","id":-3,"error":{"code":-1,"message":"x"}}',
      '{"jsonrpc":"2.0","id":"abc","result":{"x":"\\"id\\":9"}}',
      '{"jsonrpc":"2.0","id":"ä✨","result":{}}',
      '{"jsonrpc":"2.0","id":"a\\"b","result":{}}',
      '{"jsonrpc":"2.0","id":0,"result":null}',
      '{"id":5,"jsonrpc":"2.0","result":{}}',
      '{ "jsonrpc" : "2.0" , "id" : 6 , "result" : {} }',
      '{"jsonrpc":"2.0","id":1.5,"result":{}}',
      '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}',
      '{"jsonrpc":"2.0","id":3,"method":"roots/list"}',
      '{"jsonrpc":"2.0","method":"roots/list","id":4}',
      '{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":1,"progress":1}}',
      '[{"jsonrpc":"2.0","id":1,"result":{}},{"jsonrpc":"2.0","id":"two","error":{"code":1,"message":"m"}},{"jsonrpc":"2.0","method":"x"}]',
      'not json',
      '',
      // not JSON although the front looks right: cut off, or something glued to it (dropped, never on stdout)
      '{"jsonrpc":"2.0","id":8,"result":{"cut',
      '{"jsonrpc":"2.0","id":8,"result":{}}junk',
      '{"jsonrpc":"2.0","method":"notifications/message","params":{"le',
      '{"jsonrpc":"2.0","method":"notifications/message","params":{}} x',
      'x{"jsonrpc":"2.0","id":8,"result":{}}',
      '{"jsonrpc":"2.0","id":9,"result":{}} \r', // spaces and a CR after the end: still JSON
    ];
    for (const raw of fixed) expect(lib.responseIds(Buffer.from(raw)), raw).toEqual(reference(raw));
    const rng = makeRng(20261001);
    const ids = () => rng.pick<unknown>([rng.int(1e6), -rng.int(99), `s${rng.int(1e4)}`, 'ü', 'q"q', '\\', null, 0]);
    for (let i = 0; i < 2000; i++) {
      const id = ids();
      const shape = rng.int(5);
      const msg =
        shape === 0
          ? { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: '"id":1,"result"' }] } }
          : shape === 1
            ? { jsonrpc: '2.0', id, error: { code: -32000, message: 'm' } }
            : shape === 2
              ? { jsonrpc: '2.0', method: 'notifications/message', params: { data: '"id":2' } }
              : shape === 3
                ? { jsonrpc: '2.0', id, method: 'ping' }
                : { result: {}, id, jsonrpc: '2.0' };
      const raw = rng.chance(0.3) ? JSON.stringify(msg, null, rng.int(3)).replace(/\n/g, ' ') : JSON.stringify(msg);
      expect(lib.responseIds(Buffer.from(raw)), `case ${i}: ${raw}`).toEqual(reference(raw));
    }
  });

  it('CPU budget: a 4 MiB answer costs nothing to classify (the id is read from the front), and splitting it is fast', () => {
    const big = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 12, result: { content: [{ type: 'image', data: 'A'.repeat(4 * 1024 * 1024), mimeType: 'image/png' }] } }));
    expect(lib.responseIds(big)).toEqual([12]);
    const classify = cpuMs(() => lib.responseIds(big), { runs: 5 });
    expect(classify.ms, `${classify.ms} ms (${classify.clock})`).toBeLessThan(0.5);
    const chunks: Buffer[] = [];
    for (let at = 0; at < big.length; at += 65536) chunks.push(big.subarray(at, at + 65536));
    chunks.push(Buffer.from('\n'));
    const split = cpuMs(() => {
      let n = 0;
      const s = lib.lineSplitter(() => n++);
      for (const c of chunks) s(c);
      return n;
    });
    expect(split.result).toBe(1);
    expect(split.ms, `${split.ms} ms (${split.clock})`).toBeLessThan(15);
  });
});

describe('offlineAnswer (halugraph not running: the relay answers the handshake itself)', () => {
  const req = (method: string, params?: Record<string, unknown>, id: unknown = 1) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

  it('initialize: the client\'s version when halugraph negotiates it, every list_changed capability, instructions that say why', () => {
    const r = lib.offlineAnswer(req('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0' } }), { message: NOT_RUNNING, reason: 'util/instance.json is missing' }) as Msg;
    expect(r.id).toBe(1);
    const result = r.result as { protocolVersion: string; capabilities: Record<string, unknown>; serverInfo: { name: string; version: string }; instructions: string };
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.capabilities).toEqual({ tools: { listChanged: true }, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true }, logging: {} });
    expect(result.serverInfo.name).toBe('halugraph');
    expect(result.instructions).toMatch(/not running/);
    expect(result.instructions).toMatch(/appear/);
    expect(result.instructions).toContain('util/instance.json is missing');
    expect(((lib.offlineAnswer(req('initialize', { protocolVersion: '2026-07-28' })) as Msg).result as { protocolVersion: string }).protocolVersion).toBe('2025-11-25');
  });

  it('empty lists, {} for ping / setLevel / (un)subscribe; ids kept as sent (numbers, strings, 0)', () => {
    const cases: Array<[string, unknown]> = [
      ['ping', {}],
      ['logging/setLevel', {}],
      ['resources/subscribe', {}],
      ['resources/unsubscribe', {}],
      ['tools/list', { tools: [] }],
      ['prompts/list', { prompts: [] }],
      ['resources/list', { resources: [] }],
      ['resources/templates/list', { resourceTemplates: [] }],
    ];
    for (const [method, result] of cases) {
      for (const id of [0, 17, 'a-ü']) expect(lib.offlineAnswer(req(method, {}, id)), `${method} ${String(id)}`).toEqual({ jsonrpc: '2.0', id, result });
    }
  });

  it('halugraph\'s own requests → -32000 with the spec\'s message; unknown methods (server/discover too) → -32601', () => {
    for (const method of ['tools/call', 'resources/read', 'prompts/get', 'completion/complete']) {
      const r = lib.offlineAnswer(req(method, { name: 'hello' }, 'x'), { message: NOT_RUNNING, reason: 'why' }) as Msg;
      expect(r.error, method).toEqual({ code: -32000, message: NOT_RUNNING, data: { reason: 'why' } });
      expect(r.id).toBe('x');
    }
    for (const method of ['server/discover', 'sampling/createMessage', 'foo', 'tasks/list']) expect((lib.offlineAnswer(req(method)) as Msg).error?.code, method).toBe(-32601);
  });

  it('notifications, responses and junk get no answer; a batch gets a batch', () => {
    for (const m of [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 3, result: {} }, { jsonrpc: '2.0', id: 3, error: { code: 1, message: 'x' } }, null, 7, 'x', {}])
      expect(lib.offlineAnswer(m), JSON.stringify(m)).toBeNull();
    expect(lib.offlineAnswer([req('ping', {}, 1), { jsonrpc: '2.0', method: 'notifications/initialized' }, req('tools/list', {}, 2)])).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: { tools: [] } },
    ]);
    expect(lib.offlineAnswer([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).toBeNull();
  });
});

describe('findProjectRoot (from the relay\'s own location, never the working folder)', () => {
  it('tools/cmd/../.. with a .hlg: the path the CLI started first, then the resolved module path', () => {
    const at = (...p: string[]) => path.resolve(path.sep, ...p); // absolute on this OS (Windows: with the drive)
    const has = (roots: string[]) => (p: string) => roots.some((r) => p === path.join(r, '.hlg'));
    const started = at('link', 'proj', 'tools', 'cmd', 'halugraph-mcp.mjs');
    const real = at('real', 'proj', 'tools', 'cmd', 'halugraph-mcp.mjs');
    expect(lib.findProjectRoot(started, real, has([at('link', 'proj'), at('real', 'proj')]))).toBe(at('link', 'proj'));
    expect(lib.findProjectRoot(started, real, has([at('real', 'proj')]))).toBe(at('real', 'proj'));
    expect(lib.findProjectRoot(undefined, real, has([at('real', 'proj')]))).toBe(at('real', 'proj'));
    // argv[1] of another script (a test preload, `node -e`): ignored
    expect(lib.findProjectRoot(at('elsewhere', 'proj', 'tools', 'cmd', 'other.mjs'), real, has([at('elsewhere', 'proj')]))).toBeNull();
    expect(lib.findProjectRoot(started, real, () => false)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The relay process against a fake halugraph
// ---------------------------------------------------------------------------

const cleanups: Array<() => Promise<void> | void> = [];
const relays: RelayProcess[] = [];

afterEach(async () => {
  // stdout is pure JSON-RPC in every scenario: each line one JSON-RPC 2.0 message (or a batch of them)
  for (const r of relays.splice(0)) {
    await r.dispose();
    for (const line of r.lines) {
      const text = line.toString('utf8');
      let msg: unknown;
      expect(() => (msg = JSON.parse(text)), `stdout line is not JSON: ${text.slice(0, 200)}`).not.toThrow();
      for (const m of Array.isArray(msg) ? msg : [msg]) expect((m as Msg).jsonrpc, text.slice(0, 200)).toBe('2.0');
    }
    if (r.stdoutBytes.length) expect(r.stdoutBytes[r.stdoutBytes.length - 1], 'stdout ends with a newline').toBe(10);
  }
  for (const c of cleanups.splice(0).reverse()) await c();
});

function project(opts: { name?: string; marker?: boolean } = {}): RelayProject {
  const p = makeRelayProject(opts);
  cleanups.push(() => p.dispose());
  return p;
}

async function fake(root: string, opts: FakeOptions = {}): Promise<FakeHalugraph> {
  const f = new FakeHalugraph(root, opts);
  cleanups.push(() => f.stop());
  return f.start();
}

function relay(p: RelayProject, opts: RelaySpawnOptions = {}): RelayProcess {
  const r = spawnRelay(p, opts);
  relays.push(r);
  return r;
}

const INIT_PARAMS = { protocolVersion: '2025-11-25', capabilities: { roots: { listChanged: true }, elicitation: {} }, clientInfo: { name: 'claude-code', version: '2.1.286' } };

/** initialize + notifications/initialized, like Claude Code (with `f`: until the server has both). */
async function handshake(r: RelayProcess, f?: FakeHalugraph, params: Record<string, unknown> = INIT_PARAMS): Promise<Msg> {
  const res = await r.request('initialize', params);
  r.notify('notifications/initialized');
  if (f) await f.waitFor(() => f.received().some((x) => x.msg.method === 'notifications/initialized'), 10_000, 'initialized at the server');
  return res;
}

const listChangedOf = (msgs: Msg[]) => msgs.filter((m) => typeof m.method === 'string' && m.method.endsWith('/list_changed')).map((m) => m.method);
const LIST_CHANGED = ['notifications/tools/list_changed', 'notifications/prompts/list_changed', 'notifications/resources/list_changed'];

describe('the relay process: online (spec §6.5 "Transport")', () => {
  it('upgrades GET /mcp on the agent socket with the documented headers, then pipes the session', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { env: { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0', HALUGRAPH_MCP_TOOL_TIMEOUT_SEC: '600' } });
    const init = await handshake(r);
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('fake-halugraph');
    expect(f.upgrades).toHaveLength(1);
    const up = f.upgrades[0];
    expect(up.via).toBe('socket');
    expect(up.method).toBe('GET');
    expect(up.url).toBe(MCP_PATH);
    expect(String(up.headers.connection).toLowerCase()).toBe('upgrade');
    expect(up.headers.upgrade).toBe(MCP_UPGRADE_PROTOCOL);
    expect(up.headers[MCP_RELAY_HEADER]).toBe('1');
    expect(up.headers['x-halugraph-client']).toBe('agent');
    expect(JSON.parse(String(up.headers[MCP_ENV_HEADER]))).toEqual({ autoBackgroundMs: '0', toolTimeoutSec: '600' });
    const tools = await r.request('tools/list', {});
    expect(((tools.result as { tools: unknown[] }).tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['echo', 'hold', 'big']);
    // the server got the client's own messages (ids and all), nothing else
    expect(f.received().map((x) => x.msg.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    expect(f.received()[0].msg.id).toBe(1);
  });

  it(`runs on the Node it is started with${RELAY_NODE ? ` (HALUGRAPH_TEST_RELAY_NODE: ${RELAY_NODE})` : ' (set HALUGRAPH_TEST_RELAY_NODE=<node 18> to run this whole file on the oldest Node the relay supports)'}`, async () => {
    const p = project();
    await fake(p.root);
    const r = relay(p);
    await handshake(r);
    const version = RELAY_NODE ? spawnSync(RELAY_NODE, ['--version'], { encoding: 'utf8' }).stdout.trim() : process.version;
    expect(r.stderr).toContain(`node ${version},`);
    expect(Number(/^v(\d+)/.exec(version)![1])).toBeGreaterThanOrEqual(18);
  });

  it('sends {} as the env header when the agent CLI set neither variable', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r);
    expect(JSON.parse(String(f.upgrades[0].headers[MCP_ENV_HEADER]))).toEqual({});
  });

  it('is byte-exact both ways: odd spacing and key order, unicode, escapes, CR, ids of every kind', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r, f);
    const from = f.latest()!.lines.length;
    const clientLines = [
      '{"method":"tools/call","jsonrpc":"2.0","params":{"name":"echo","arguments":{"s":"ü ✨ 𝄞 \u2028 \\"q\\" \\u00e9"}},"id":"ä-1"}',
      '  { "jsonrpc" : "2.0" , "id" : 22 , "method" : "tools/call" , "params" : { "name" : "echo" , "arguments" : { } } }  ',
      '{"jsonrpc":"2.0","id":23,"method":"ping"}\r',
      '{"jsonrpc":"2.0","method":"notifications/roots/list_changed"}',
    ];
    for (const l of clientLines) r.writeLine(l);
    await f.waitFor(() => f.latest()!.lines.length >= from + clientLines.length, 10_000, 'the four lines at the server');
    expect(f.latest()!.lines.slice(from).map((b) => b.toString('utf8'))).toEqual(clientLines);
    await r.waitFor(() => r.messages().filter((m) => m.id === 'ä-1' || m.id === 22 || m.id === 23).length === 3, 10_000, 'three answers');
    // the server's lines arrive unchanged, in order (also lines the relay has no business parsing)
    const conn = f.latest()!;
    const serverLines = [
      '{ "jsonrpc":"2.0", "method":"notifications/message", "params":{"level":"info","data":"Ünïcödé ✨ \\u2603 \u2028"} }',
      '{"params":{"progressToken":"t","progress":1},"method":"notifications/progress","jsonrpc":"2.0"}',
      '{"jsonrpc":"2.0","id":"srv-1","method":"roots/list"}',
      '{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"halugraph://graph/ü"}}\r',
    ];
    const before = r.lines.length;
    for (const l of serverLines) f.send(conn, l);
    await r.waitFor(() => r.lines.length >= before + serverLines.length, 10_000, 'the server lines on stdout');
    expect(r.lines.slice(before).map((b) => b.toString('utf8'))).toEqual(serverLines);
    // and each answer line on stdout is exactly what the server wrote
    const sent = new Set(conn.sent.map((b) => b.toString('base64')));
    for (const line of r.lines) expect(sent.has(line.toString('base64')) || /"id":1,/.test(line.toString()), line.toString().slice(0, 120)).toBe(true);
  });

  it('pipes 8 MiB lines both ways unchanged', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r);
    const text = 'ü✨'.repeat(2 * 1024 * 1024); // 8 MiB of UTF-8
    const line = JSON.stringify({ jsonrpc: '2.0', id: 'big-in', method: 'tools/call', params: { name: 'echo', arguments: { text } } });
    expect(Buffer.byteLength(line)).toBeGreaterThan(8 * 1024 * 1024);
    r.writeLine(line);
    const answer = await r.waitFor(() => r.lines.find((l) => l.subarray(0, 40).includes('"big-in"')), 30_000, 'the echo of 8 MiB');
    const conn = f.latest()!;
    expect(conn.lines[conn.lines.length - 1].equals(Buffer.from(line))).toBe(true);
    expect(answer.equals(conn.sent[conn.sent.length - 1])).toBe(true);
    const big = await r.request('tools/call', { name: 'big', arguments: { size: 9 * 1024 * 1024 } }, { timeoutMs: 30_000 });
    expect((big.result as { structuredContent: { size: number } }).structuredContent.size).toBe(9 * 1024 * 1024);
  });

  it('keeps 200 parallel calls apart (answers in any order, every id once)', async () => {
    const p = project();
    const rng = makeRng(77);
    const f = await fake(p.root, {
      answer: (msg, conn) => {
        if (msg.method !== 'tools/call') return undefined;
        setTimeout(() => f.send(conn, { jsonrpc: '2.0', id: msg.id, result: { content: [], structuredContent: { id: msg.id } } }), rng.int(30));
        return null;
      },
    });
    const r = relay(p);
    await handshake(r);
    const ids = Array.from({ length: 200 }, (_, i) => (i % 2 ? i : `s-${i}`));
    for (const id of ids) r.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo', arguments: {} } });
    await r.waitFor(() => r.messages().filter((m) => m.result && (m.result as { structuredContent?: unknown }).structuredContent).length === 200, 20_000, '200 answers');
    const got = r.messages().filter((m) => (m.result as { structuredContent?: { id: unknown } })?.structuredContent);
    expect(got.map((m) => JSON.stringify(m.id)).sort()).toEqual(ids.map((id) => JSON.stringify(id)).sort());
    for (const m of got) expect((m.result as { structuredContent: { id: unknown } }).structuredContent.id).toEqual(m.id);
  });

  it('drops blank lines both ways; passes a line that is not JSON to the server unchanged', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r, f);
    const conn = f.latest()!;
    const from = conn.lines.length;
    r.writeLine('');
    r.writeLine(' \t\r');
    r.writeLine('this is not json');
    await f.waitFor(() => conn.lines.length > from, 10_000, 'the junk line');
    const parseError = await r.waitFor(() => r.messages().find((m) => m.error?.code === -32700), 10_000, 'the server\'s parse error');
    expect(parseError.id).toBeNull();
    expect(conn.lines.slice(from).map(String)).toEqual(['this is not json']);
    const before = r.lines.length;
    f.send(conn, '');
    f.send(conn, '   ');
    f.send(conn, '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}');
    await r.waitFor(() => r.lines.length > before, 10_000, 'the notification');
    expect(r.lines.slice(before).map(String)).toEqual(['{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}']);
  });

  it('a line from halugraph that is not JSON never reaches stdout (a stray byte would corrupt the client\'s framing)', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r, f);
    const conn = f.latest()!;
    const good = '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}';
    const junk = [
      'JUNK-LINE',
      'HTTP/1.1 400 Bad Request\r',
      `half${good}`, // a stray prefix glued to a real message
      '{"jsonrpc":"2.0","id":1,"result":{"cut', // a fast-path head with no end
      '{"jsonrpc":"2.0","method":"notifications/message","params":{"lev', // the same for a notification
      'ÿþ binary \u0000',
    ];
    // both with no request in flight and with one (the relay parses lines only to find answers)
    for (const inFlight of [false, true]) {
      if (inFlight) {
        r.send({ jsonrpc: '2.0', id: `held-${inFlight}`, method: 'tools/call', params: { name: 'hold', arguments: {} } });
        await f.waitFor(() => conn.held.size === 1, 10_000, 'the held call');
      }
      const before = r.lines.length;
      for (const l of junk) f.send(conn, l);
      f.send(conn, good);
      await r.waitFor(() => r.lines.length > before, 10_000, 'the notification');
      await new Promise((res) => setTimeout(res, 200));
      expect(r.lines.slice(before).map(String), `in flight: ${inFlight}`).toEqual([good]);
    }
    expect(r.stderr).toMatch(/not JSON/);
    expect(r.stderr.match(/not JSON/g)!.length).toBeLessThanOrEqual(2); // logged once per connection, not per line
  });

  it('finds its project from its own location: started from another project\'s folder, it still talks to its own', async () => {
    const mine = project({ name: 'mine' });
    const other = project({ name: 'other' });
    const fMine = await fake(mine.root);
    const fOther = await fake(other.root);
    const r = relay(mine, { cwd: other.root });
    await handshake(r);
    expect(fMine.upgrades).toHaveLength(1);
    expect(fOther.upgrades).toHaveLength(0);
  });

  it('a link to the project folder: the relay started through it trusts the instance.json of the real folder', async () => {
    const real = project({ name: 'real' });
    const link = path.join(real.base, 'link to project ✨');
    linkDir(real.root, link);
    const f = await fake(real.root, { instance: { root: fs.realpathSync.native(real.root) } });
    const r = spawnRelay({ ...real, root: link, relay: path.join(link, 'tools', 'cmd', 'halugraph-mcp.mjs') });
    relays.push(r);
    await handshake(r);
    expect(f.upgrades).toHaveLength(1);
  });
});

describe('the relay process: which server it trusts (like the client, spec §6.1)', () => {
  async function offlineInit(r: RelayProcess): Promise<{ instructions: string; ms: number }> {
    const t0 = performance.now();
    const res = await r.request('initialize', INIT_PARAMS);
    return { instructions: (res.result as { instructions: string }).instructions, ms: performance.now() - t0 };
  }

  it('instance.json of another project (a copied folder): neither its socket nor its url is used', async () => {
    const p = project();
    const elsewhere = project({ name: 'the original' });
    const f = await fake(elsewhere.root, { socketPath: IS_WINDOWS ? undefined : path.join(elsewhere.root, 'util', 'halugraph.sock') });
    fs.copyFileSync(path.join(elsewhere.root, 'util', 'instance.json'), path.join(p.root, 'util', 'instance.json'));
    const r = relay(p);
    const { instructions } = await offlineInit(r);
    expect(instructions).toMatch(/not running/);
    expect(instructions).toContain('belongs to another project');
    const call = await r.request('tools/call', { name: 'echo', arguments: {} });
    expect(call.error).toMatchObject({ code: -32000, message: NOT_RUNNING });
    expect(f.upgrades).toHaveLength(0);
    expect(f.sockets.size).toBe(0);
    expect(r.stderr).toContain('belongs to another project');
  });

  it.skipIf(IS_WINDOWS)('…but this project\'s own util/halugraph.sock is still tried (POSIX only: Windows has no unix socket in util/)', async () => {
    const p = project();
    const f = await fake(p.root, { tcp: false, instance: { root: '/some/other/project' } });
    expect(f.socketPath).toBe(path.join(p.root, 'util', 'halugraph.sock'));
    const r = relay(p);
    await handshake(r);
    expect(f.upgrades.map((u) => u.via)).toEqual(['socket']);
  });

  it('instance.json without a root is not halugraph\'s: not trusted', async () => {
    const p = project();
    const f = await fake(p.root, { socket: false, instance: { root: undefined } });
    const r = relay(p);
    const { instructions } = await offlineInit(r);
    expect(instructions).toContain('has no "root"');
    expect(f.sockets.size).toBe(0);
  });

  it('a url that is not this machine is never contacted (refused at once, no connect timeout)', async () => {
    for (const url of ['http://192.0.2.1:9/', 'http://example.invalid:4747/']) {
      const p = project();
      fs.writeFileSync(path.join(p.root, 'util', 'instance.json'), JSON.stringify({ pid: process.pid, root: p.root, url, host: '', port: 0, socket: null }));
      const r = relay(p);
      const { instructions, ms } = await offlineInit(r);
      expect(instructions, url).toMatch(/not an address of this machine/);
      expect(ms, url).toBeLessThan(3000);
    }
  });

  it('a stale instance.json (its halugraph process is gone) is not followed to a port someone else now uses', async () => {
    const p = project();
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    const f = await fake(p.root, { socket: false, instance: { pid: dead } });
    const r = relay(p);
    const { instructions } = await offlineInit(r);
    expect(instructions).toMatch(/stale|is gone/);
    expect(f.sockets.size).toBe(0);
  });

  it('a relay that is not inside a halugraph project (no .hlg two folders up) never connects', async () => {
    const p = project({ marker: false });
    const f = await fake(p.root);
    const r = relay(p);
    const { instructions } = await offlineInit(r);
    expect(instructions).toMatch(/not inside a halugraph project/);
    await new Promise((res) => setTimeout(res, 600));
    expect(f.sockets.size).toBe(0);
  });

  // A broken or hostile util/instance.json must never stall the relay: a FIFO blocks a plain read forever and a
  // link to /dev/zero never ends (GBs of memory in seconds) — both with the event loop blocked, so the relay
  // would neither answer the handshake nor exit on end of stdin, SIGINT or SIGTERM: a zombie per agent session.
  it.skipIf(IS_WINDOWS)('an instance.json that is a FIFO or a link to an endless device is never read: answered at once, exits on end of stdin (POSIX only: Windows has neither; counterpart: the folder / oversized test below)', async () => {
    for (const kind of ['fifo', 'endless device'] as const) {
      const p = project();
      const file = path.join(p.root, 'util', 'instance.json');
      if (kind === 'fifo') expect(spawnSync('mkfifo', [file]).status).toBe(0);
      else fs.symlinkSync('/dev/zero', file);
      const r = relay(p, { watched: false });
      const t0 = performance.now();
      const res = await r.request('initialize', INIT_PARAMS, { timeoutMs: 3000 });
      expect(performance.now() - t0, kind).toBeLessThan(3000);
      expect((res.result as { instructions: string }).instructions, kind).toContain('util/instance.json is not a file');
      r.endStdin();
      expect(await r.exitWithin(5000), kind).toEqual({ code: 0, signal: null });
    }
  });

  it('an instance.json that is a folder, or far larger than halugraph ever writes, is not read either', async () => {
    for (const kind of ['folder', 'oversized'] as const) {
      const p = project();
      const file = path.join(p.root, 'util', 'instance.json');
      if (kind === 'folder') fs.mkdirSync(file);
      else fs.writeFileSync(file, `{"root": ${JSON.stringify(p.root)}, "pad": "${'x'.repeat(2 * 1024 * 1024)}"}`);
      const r = relay(p, { watched: false });
      const res = await r.request('initialize', INIT_PARAMS, { timeoutMs: 5000 });
      expect((res.result as { instructions: string }).instructions, kind).toContain(kind === 'folder' ? 'util/instance.json is not a file' : 'util/instance.json is too large');
      r.endStdin();
      expect(await r.exitWithin(5000), kind).toEqual({ code: 0, signal: null });
    }
  });

  it(`root spelled in another letter case: ${IS_WINDOWS ? 'the same folder on Windows → trusted' : 'another folder on POSIX → not trusted'}`, async () => {
    const p = project({ name: 'Case Project' });
    const f = await fake(p.root, { socket: IS_WINDOWS, instance: { root: p.root.toUpperCase() } });
    const r = relay(p);
    const res = await r.request('initialize', INIT_PARAMS);
    if (IS_WINDOWS) {
      expect((res.result as { serverInfo: { name: string } }).serverInfo.name).toBe('fake-halugraph');
      expect(f.upgrades).toHaveLength(1);
    } else {
      expect((res.result as { instructions: string }).instructions).toContain('belongs to another project');
      expect(f.sockets.size).toBe(0);
    }
  });
});

describe('the relay process: socket / named pipe first, then TCP', () => {
  it('prefers the agent socket when both answer', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r);
    expect(f.upgrades.map((u) => u.via)).toEqual(['socket']);
  });

  it('falls back to TCP when the socket / pipe does not answer', async () => {
    const p = project();
    const stale = IS_WINDOWS ? '\\\\.\\pipe\\hlg-relay-test-nobody-listens' : path.join(p.root, 'util', 'stale.sock');
    if (!IS_WINDOWS) fs.writeFileSync(stale, ''); // a file where the socket was: connect fails
    const f = await fake(p.root, { socket: false, instance: { socket: stale } });
    const r = relay(p);
    await handshake(r);
    expect(f.upgrades.map((u) => u.via)).toEqual(['tcp']);
    expect(String(f.upgrades[0].headers.host)).toMatch(/^127\.0\.0\.1:\d+$/);
  });

  it('TCP only (socket: null) works too', async () => {
    const p = project();
    const f = await fake(p.root, { socket: false });
    const r = relay(p);
    await handshake(r);
    expect(f.upgrades.map((u) => u.via)).toEqual(['tcp']);
  });
});

describe('the relay process: refusals and a hung server', () => {
  it('an HTTP answer instead of 101 (an older halugraph): handshake answered by the relay, calls say why', async () => {
    const p = project();
    const f = await fake(p.root, { mode: { status: 404, body: '{"error":"Not found"}' } });
    const r = relay(p);
    const res = await r.request('initialize', INIT_PARAMS);
    const instructions = (res.result as { instructions: string }).instructions;
    expect(instructions).toContain('HTTP 404');
    const call = await r.request('tools/call', { name: 'hello', arguments: {} });
    expect(call.error?.code).toBe(-32000);
    expect(call.error?.message).toMatch(/refused the MCP connection \(HTTP 404\)/);
    expect(call.error?.message).toContain('tools/cmd/halugraph-client');
    await f.waitFor(() => f.openSockets === 0, 5000, 'no connection left open');
  });

  it('a 101 for another protocol is a refusal too', async () => {
    const p = project();
    const f = await fake(p.root, { mode: { upgradeTo: 'websocket' } });
    const r = relay(p);
    const res = await r.request('initialize', INIT_PARAMS);
    expect((res.result as { instructions: string }).instructions).toMatch(/websocket/);
    await f.waitFor(() => f.openSockets === 0, 5000, 'no connection left open');
  });

  it('a server that accepts and never answers: the handshake is answered by the relay after the connect timeout, the connection closed', async () => {
    const p = project();
    const f = await fake(p.root, { mode: 'hang' });
    const r = relay(p);
    const t0 = performance.now();
    const res = await r.request('initialize', INIT_PARAMS, { timeoutMs: 20_000 });
    const ms = performance.now() - t0;
    expect((res.result as { instructions: string }).instructions).toMatch(/not running|did not answer/);
    expect(ms).toBeGreaterThan(lib.CONNECT_TIMEOUT_MS - 500);
    expect(ms).toBeLessThan(lib.CONNECT_TIMEOUT_MS + 3000); // one timeout: a server that hangs on its socket is not tried again over TCP
    // every attempt (also the background retries) is closed: at most the one in progress is open
    await new Promise((res2) => setTimeout(res2, 1500));
    expect(f.openSockets).toBeLessThanOrEqual(1);
  });
});

describe('the relay process: offline start and reconnect (spec §6.5)', () => {
  it('offline start: answers the handshake and lists itself, then replays it to halugraph with private ids and sends the three list_changed', async () => {
    const p = project();
    const r = relay(p);
    const init = await r.request('initialize', { ...INIT_PARAMS, protocolVersion: '2025-06-18' });
    const result = init.result as { protocolVersion: string; instructions: string; capabilities: Record<string, unknown> };
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.instructions).toMatch(/not running/);
    r.notify('notifications/initialized');
    expect((await r.request('tools/list', {})).result).toEqual({ tools: [] });
    expect((await r.request('prompts/list', {})).result).toEqual({ prompts: [] });
    expect((await r.request('resources/list', {})).result).toEqual({ resources: [] });
    expect((await r.request('resources/templates/list', {})).result).toEqual({ resourceTemplates: [] });
    expect((await r.request('ping')).result).toEqual({});
    expect((await r.request('server/discover', {})).error?.code).toBe(-32601);
    expect((await r.request('tools/call', { name: 'wait_for_event', arguments: {} })).error).toMatchObject({ code: -32000, message: NOT_RUNNING });
    expect((await r.request('logging/setLevel', { level: 'debug' })).result).toEqual({});
    expect((await r.request('resources/subscribe', { uri: 'halugraph://project' })).result).toEqual({});
    expect((await r.request('resources/subscribe', { uri: 'halugraph://graph/ü' })).result).toEqual({});
    expect((await r.request('resources/subscribe', { uri: 'halugraph://graph/gone' })).result).toEqual({});
    expect((await r.request('resources/unsubscribe', { uri: 'halugraph://graph/gone' })).result).toEqual({});
    expect(listChangedOf(r.messages())).toEqual([]);
    const clientIds = new Set(r.messages().map((m) => JSON.stringify(m.id)));

    // halugraph appears: the relay finds it by itself (nobody calls anything)
    const f = await fake(p.root);
    await r.waitFor(() => listChangedOf(r.messages()).length === 3, 15_000, 'the three list_changed');
    expect(listChangedOf(r.messages()).sort()).toEqual([...LIST_CHANGED].sort());
    const got = f.received().map((x) => x.msg);
    expect(got.map((m) => m.method)).toEqual(['initialize', 'notifications/initialized', 'logging/setLevel', 'resources/subscribe', 'resources/subscribe']);
    expect(got[0].params).toEqual({ ...INIT_PARAMS, protocolVersion: '2025-06-18' });
    expect(got[2].params).toEqual({ level: 'debug' });
    expect(got.slice(3).map((m) => (m.params as { uri: string }).uri).sort()).toEqual(['halugraph://graph/ü', 'halugraph://project']);
    for (const m of got.filter((x) => 'id' in x)) {
      expect(typeof m.id, JSON.stringify(m)).toBe('string');
      expect(clientIds.has(JSON.stringify(m.id)), `private id ${JSON.stringify(m.id)}`).toBe(false);
    }
    // the answers to the replay never reach the client
    for (const m of r.messages()) if (!('method' in m)) expect(clientIds.has(JSON.stringify(m.id)), JSON.stringify(m)).toBe(true);
    // and from now on the session is halugraph's
    const tools = await r.request('tools/list', {});
    expect((tools.result as { tools: unknown[] }).tools).toHaveLength(3);
    expect(f.upgrades).toHaveLength(1);
  });

  it('a crash: requests in flight fail with -32000 and the spec\'s message (answered ones do not), then the session comes back by itself', async () => {
    const p = project();
    const f1 = await fake(p.root, { serialize: (m) => JSON.stringify(m, null, 1).replace(/\n/g, '') });
    const r = relay(p);
    await handshake(r);
    await r.request('resources/subscribe', { uri: 'halugraph://project' });
    r.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'hold', arguments: {} } });
    r.send({ jsonrpc: '2.0', id: 's-8', method: 'tools/call', params: { name: 'hold', arguments: {} } });
    r.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'hold', arguments: {} } });
    await r.request('tools/call', { name: 'echo', arguments: { a: 1 } }, { id: 10 });
    await f1.waitFor(() => f1.latest()!.held.size === 3, 10_000, 'three held calls');
    // 9 is answered, 7 is cancelled by the client: neither may fail later
    f1.release(f1.latest()!, 9);
    r.notify('notifications/cancelled', { requestId: 7, reason: 'AbortError: user-cancel' });
    await r.waitFor(() => r.messages().some((m) => m.id === 9), 10_000, 'the answer to 9');
    await f1.waitFor(() => f1.received().some((x) => x.msg.method === 'notifications/cancelled'), 10_000, 'the cancel at the server');
    const before = r.lines.length;
    await f1.stop();
    const failed = await r.waitFor(() => r.messagesFrom(before).find((m) => m.id === 's-8'), 10_000, 'the in-flight error');
    expect(failed.error).toEqual({ code: -32000, message: NOT_RUNNING, data: expect.anything() });
    await new Promise((res) => setTimeout(res, 300));
    expect(r.messagesFrom(before).filter((m) => !('method' in m)).map((m) => m.id)).toEqual(['s-8']);

    // while it is down: halugraph's requests fail at once, the handshake-level ones are answered
    const t0 = performance.now();
    expect((await r.request('tools/call', { name: 'echo', arguments: {} })).error).toMatchObject({ code: -32000, message: NOT_RUNNING });
    expect(performance.now() - t0).toBeLessThan(3000);
    expect((await r.request('tools/list', {})).result).toEqual({ tools: [] });

    // halugraph is back (another port, another socket): replayed, list_changed, working
    const f2 = await fake(p.root);
    await r.waitFor(() => listChangedOf(r.messagesFrom(before)).length === 3, 15_000, 'list_changed after the restart');
    expect(f2.received().map((x) => x.msg.method)).toEqual(['initialize', 'notifications/initialized', 'resources/subscribe']);
    expect(f2.received()[0].msg.params).toEqual(INIT_PARAMS);
    expect((await r.request('tools/call', { name: 'echo', arguments: { b: 2 } })).result).toMatchObject({ structuredContent: { b: 2 } });
  });

  it('a drop during initialize: the relay answers the handshake itself (no failed server), and replays it later', async () => {
    const p = project();
    let first = true;
    const f1 = await fake(p.root, {
      answer: (msg, conn) => {
        if (msg.method === 'initialize' && first) {
          first = false;
          setTimeout(() => conn.socket.destroy(), 50);
          return null;
        }
        return undefined;
      },
    });
    const r = relay(p);
    const init = await r.request('initialize', INIT_PARAMS);
    expect(init.error).toBeUndefined();
    expect((init.result as { instructions: string }).instructions).toMatch(/not running/);
    r.notify('notifications/initialized');
    await r.waitFor(() => listChangedOf(r.messages()).length === 3, 15_000, 'reconnect + list_changed');
    expect(f1.upgrades.length).toBeGreaterThanOrEqual(2);
    expect((await r.request('tools/list', {})).result).toMatchObject({ tools: expect.any(Array) });
  });

  it('halugraph dies in the middle of a line: the half line never reaches stdout, and the next connection starts clean', async () => {
    const p = project();
    const f1 = await fake(p.root);
    const r = relay(p);
    await handshake(r, f1);
    r.send({ jsonrpc: '2.0', id: 'mid', method: 'tools/call', params: { name: 'hold', arguments: {} } });
    await f1.waitFor(() => f1.latest()?.held.size === 1, 10_000, 'the held call');
    const before = r.lines.length;
    const conn = f1.latest()!;
    conn.socket.write('{"jsonrpc":"2.0","id":"mid","result":{"content":[],"structuredContent":{"half'); // no newline
    await new Promise((res) => setTimeout(res, 100));
    await f1.stop();
    const failed = await r.waitFor(() => r.messagesFrom(before).find((m) => m.id === 'mid'), 10_000, 'the in-flight error');
    expect(failed.error).toMatchObject({ code: -32000, message: NOT_RUNNING });
    // halugraph is back: the replay's first answer is not glued to the old half line (it would never be recognised)
    const f2 = await fake(p.root);
    await r.waitFor(() => listChangedOf(r.messagesFrom(before)).length === 3, 15_000, 'the replay + list_changed');
    expect((await r.request('tools/call', { name: 'echo', arguments: { ok: 1 } })).result).toMatchObject({ structuredContent: { ok: 1 } });
    expect(f2.upgrades).toHaveLength(1);
    expect(r.stderr).not.toMatch(/not JSON/);
  });

  it('a client that calls before initialize: offline it is told halugraph is not running; nothing is replayed for it later', async () => {
    const p = project();
    const r = relay(p);
    await r.started();
    expect((await r.request('tools/call', { name: 'hello', arguments: {} })).error).toMatchObject({ code: -32000, message: NOT_RUNNING });
    expect((await r.request('tools/list', {})).result).toEqual({ tools: [] });
    const f = await fake(p.root);
    await new Promise((res) => setTimeout(res, 1200)); // no handshake yet: nothing to look for halugraph for
    expect(f.upgrades).toHaveLength(0);
    // the client's own initialize then goes to halugraph directly (no replay, no list_changed)
    const init = await handshake(r, f);
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('fake-halugraph');
    expect(f.received().map((x) => x.msg.method)).toEqual(['initialize', 'notifications/initialized']);
    expect(f.received()[0].msg.id).toBe(init.id);
    expect(listChangedOf(r.messages())).toEqual([]);
  });

  it('a halugraph that drops every connection right after the handshake gets no reconnect storm: the backoff grows, also when the client re-lists on every list_changed', async () => {
    const p = project();
    const f = await fake(p.root, {
      answer: (msg, conn) => {
        if (msg.method === 'initialize') setTimeout(() => conn.socket.destroy(), 20); // answered, then dropped
        return undefined;
      },
    });
    const r = relay(p);
    // like Claude Code: every tools/list_changed makes the client list the tools again
    r.on('line', (line: Buffer) => {
      if (line.includes('"notifications/tools/list_changed"')) r.send({ jsonrpc: '2.0', id: r.id(), method: 'tools/list' });
    });
    await handshake(r);
    await new Promise((res) => setTimeout(res, 6000));
    // backoff 250 ms → 500 → 1 s → 2 s → 4 s: about 5 connections in 6 s (without it: one every 250 ms, ~25)
    expect(f.upgrades.length).toBeGreaterThanOrEqual(2); // it does keep trying
    expect(f.upgrades.length).toBeLessThanOrEqual(7);
    expect(listChangedOf(r.messages()).length).toBeLessThanOrEqual(3 * 7);
  });

  it('after a session that lasted, a drop is looked into at once again (the backoff of earlier drops starts over)', async () => {
    const p = project();
    let drops = 3;
    const f1 = await fake(p.root, {
      answer: (msg, conn) => {
        if (msg.method === 'initialize' && drops > 0) {
          drops -= 1;
          setTimeout(() => conn.socket.destroy(), 20);
        }
        return undefined;
      },
    });
    const r = relay(p);
    await handshake(r);
    // three quick drops grow the backoff to 2 s; the fourth connection stays — long enough to count as a session
    await f1.waitFor(() => f1.upgrades.length === 4 && f1.open === 1, 20_000, 'the fourth connection');
    await new Promise((res) => setTimeout(res, 5500));
    await f1.stop();
    const t0 = performance.now();
    const f2 = await fake(p.root);
    await f2.waitFor(() => f2.upgrades.length === 1, 10_000, 'the reconnect');
    expect(performance.now() - t0).toBeLessThan(1500); // 250 ms again, not the 2 s of the drops before
  });

  it('a call while halugraph is restarting connects at once instead of waiting for the next retry', async () => {
    const p = project();
    const f1 = await fake(p.root);
    const r = relay(p);
    await handshake(r);
    await f1.stop();
    // let the background retries back off past a second, then bring halugraph back and call at once
    await new Promise((res) => setTimeout(res, 2500));
    const f2 = await fake(p.root);
    const t0 = performance.now();
    const res = await r.request('tools/call', { name: 'echo', arguments: { c: 3 } });
    expect(res.result).toMatchObject({ structuredContent: { c: 3 } });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(f2.received().map((x) => x.msg.method).slice(0, 2)).toEqual(['initialize', 'notifications/initialized']);
  });
});

describe('the relay process: lifetime (exit on end of stdin, SIGINT, SIGTERM; nothing left open)', () => {
  it('ends with its stdin (the agent CLI closed it): exit 0, the connection to halugraph closed, nothing more on stdout', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { watched: false });
    await handshake(r);
    r.send({ jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'hold', arguments: {} } });
    await f.waitFor(() => f.latest()?.held.size === 1, 10_000, 'the held call');
    const before = r.lines.length;
    r.endStdin();
    expect(await r.exitWithin(5000)).toEqual({ code: 0, signal: null });
    await f.waitFor(() => f.open === 0, 5000, 'the server side closed');
    expect(r.lines.length).toBe(before);
  });

  it('ends with its stdin while halugraph is not running (offline, retrying in the background)', async () => {
    const p = project();
    const r = relay(p, { watched: false });
    await handshake(r);
    r.endStdin();
    expect(await r.exitWithin(5000)).toEqual({ code: 0, signal: null });
  });

  it('a health check (claude mcp list): initialize, tools/list, SIGINT ~250 ms later → gone, connection closed', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { signals: true });
    await handshake(r);
    await r.request('tools/list', {});
    await new Promise((res) => setTimeout(res, 250));
    signalChild(r.child, 'SIGINT');
    expect(await r.exitWithin(5000)).not.toBeNull();
    await f.waitFor(() => f.open === 0, 5000, 'the server side closed');
  });

  it(IS_WINDOWS ? 'Ctrl+Break (Windows has no SIGTERM; its POSIX counterpart is the SIGTERM test)' : 'SIGTERM (what Codex sends; Windows counterpart: Ctrl+Break)', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { signals: true });
    await handshake(r);
    signalChild(r.child, IS_WINDOWS ? 'SIGBREAK' : 'SIGTERM');
    expect(await r.exitWithin(5000)).not.toBeNull();
    await f.waitFor(() => f.open === 0, 5000, 'the server side closed');
  });

  it('stops when nobody reads its stdout any more', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p);
    await handshake(r);
    r.child.stdout!.destroy();
    for (let i = 0; i < 5 && !r.exitInfo; i++) {
      r.send({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: 'big', arguments: { size: 1 << 20 } } });
      await r.exitWithin(500);
    }
    expect(await r.exitWithin(5000)).not.toBeNull();
    await f.waitFor(() => f.open === 0, 5000, 'the server side closed');
  });
});

describe('the relay process: it defends itself (watchdog, bounded buffers — it is frozen into every project)', () => {
  /** Poll until `pid` is gone (kill 0), then confirm it with the OS process table (ps / Win32_Process). */
  async function goneWithin(pid: number, ms: number): Promise<number> {
    const t0 = performance.now();
    await until(() => !pidAlive(pid), ms, `relay pid ${pid} to exit`);
    expect(processEntry(pid), `relay pid ${pid} in the process table`).toBeNull();
    return performance.now() - t0;
  }

  it('the agent CLI is killed hard and its pipes stay open (another process holds them): the relay notices within seconds, closes its connection and is gone', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { viaCli: true });
    await handshake(r, f);
    const pid = await r.relayPid();
    expect(processEntry(pid)?.commandLine).toMatch(/halugraph-mcp\.mjs/);
    // its stdin stays open (this test holds the pipe and never closes it): only the watchdog can tell
    expect(r.stdinOpen()).toBe(true);
    r.child.kill('SIGKILL'); // the CLI only (Windows: TerminateProcess) — never the tree
    await r.exitWithin(5000);
    const ms = await goneWithin(pid, 10_000);
    expect(ms, 'the watchdog looks every 2 s').toBeLessThan(8000);
    await f.waitFor(() => f.open === 0, 5000, 'the connection to halugraph closed');
    // The watchdog stopped it, not the end of its stdin: the relay logs the first reason only. (Not the test's
    // end of the connection: a busy runner may see the CLI's exit after the relay is gone, which closes it.)
    expect(r.stderr).toMatch(/agent CLI .*is gone/);
    expect(r.stderr).toMatch(/stopping \(the agent CLI is gone\)/);
    expect(r.stderr).not.toMatch(/stopping \((end of stdin|stdin closed|stdin error)\)/);
  });

  it(
    IS_WINDOWS
      ? 'a client that stops reading stdout while halugraph floods it: the relay stops reading from halugraph (Windows writes pipes synchronously: it waits in the write, nothing piles up) and ends when the client\'s end closes'
      : 'a client that stops reading stdout while halugraph floods it: the relay stops reading from halugraph (nothing piles up) and exits once stdout has taken nothing for the stall time',
    async () => {
      const p = project();
      const f = await fake(p.root);
      const r = relay(p, { readStdout: false, limits: { stallMs: 1500, watchdogMs: 100 } });
      r.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS });
      r.notify('notifications/initialized');
      await f.waitFor(() => f.received().some((x) => x.msg.method === 'notifications/initialized'), 10_000, 'the handshake at the server');
      const pid = await r.relayPid();
      const flood = await f.flood(f.latest()!, { idleMs: 1000, maxBytes: 512 * 1024 * 1024 });
      // without back-pressure the relay would take everything (up to the 64 MB cap, then exit for that reason)
      expect(flood.accepted, `bytes the relay took: ${flood.accepted}`).toBeLessThan(16 * 1024 * 1024);
      if (IS_WINDOWS) {
        expect(flood.stalled).toBe(true);
        expect(rssBytesOf(pid)).toBeLessThan(200 * 1024 * 1024);
        r.child.stdout!.destroy(); // the client goes away: the write the relay waits in fails
        expect(await r.exitWithin(10_000)).not.toBeNull();
      } else {
        expect(await r.exitWithin(10_000)).toEqual({ code: 1, signal: null });
        expect(r.stderr).toMatch(/took nothing on stdout for 1\.5 s/);
      }
      await goneWithin(pid, 5000);
      await f.waitFor(() => f.open === 0, 5000, 'the connection to halugraph closed');
    },
  );

  // Windows counterpart: the test above — Node writes pipes synchronously there, so unsent output never piles up
  // in the relay (it waits in the write instead).
  it.skipIf(IS_WINDOWS)('POSIX: unsent output to the client over the cap (one huge line nobody reads) → it exits at once, saying why', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { readStdout: false, limits: { maxPendingBytes: 1024 * 1024 } });
    r.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS });
    r.notify('notifications/initialized');
    await f.waitFor(() => f.received().some((x) => x.msg.method === 'notifications/initialized'), 10_000, 'the handshake at the server');
    f.send(f.latest()!, { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'y'.repeat(4 * 1024 * 1024) } });
    expect(await r.exitWithin(10_000)).toEqual({ code: 1, signal: null });
    expect(r.stderr).toMatch(/unsent output .*over the limit/);
    await f.waitFor(() => f.open === 0, 5000, 'the connection to halugraph closed');
  });

  it(
    IS_WINDOWS
      ? 'offline, a client that sends but never reads: the relay stops reading stdin (its answers are not taken; Windows waits in the write) and ends when the client\'s end closes'
      : 'offline, a client that sends but never reads: the relay stops reading stdin (its answers are not taken) and exits once stdout has taken nothing for the stall time',
    async () => {
      const p = project(); // no halugraph: every request is answered by the relay itself
      const r = relay(p, { readStdout: false, limits: { stallMs: 3000, watchdogMs: 100 } });
      const pid = await r.relayPid();
      const ping = (i: number) => `${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' })}\n`;
      // without the hold it would take all 16 MB (and pile up as many answers) before the stall rule ends it
      const flood = await r.floodStdin(ping, { maxBytes: 16 * 1024 * 1024, idleMs: 1000 });
      expect(flood.stalled).toBe(true);
      expect(flood.accepted, `bytes the relay took: ${flood.accepted}`).toBeLessThan(4 * 1024 * 1024);
      if (IS_WINDOWS) {
        r.child.stdout!.destroy();
        expect(await r.exitWithin(10_000)).not.toBeNull();
      } else {
        expect(await r.exitWithin(10_000)).toEqual({ code: 1, signal: null });
        expect(r.stderr).toMatch(/took nothing on stdout/);
      }
      await goneWithin(pid, 5000);
    },
  );

  it('a halugraph that stops reading: the relay stops reading stdin (nothing piles up), drops the connection after the stall time (calls in flight fail, saying why) and reconnects', async () => {
    const p = project();
    let stalled = true;
    const f = await fake(p.root, {
      answer: (msg, conn) => {
        if (msg.method !== 'tools/call' || !stalled || conn.n > 1) return undefined;
        (conn.socket as net.Socket).pause(); // from the first call on, this halugraph reads nothing more
        return null;
      },
    });
    const r = relay(p, { limits: { stallMs: 1500, watchdogMs: 100 } });
    await handshake(r, f);
    r.send({ jsonrpc: '2.0', id: 'first', method: 'tools/call', params: { name: 'echo', arguments: {} } });
    await f.waitFor(() => f.received().some((x) => x.msg.id === 'first'), 10_000, 'the first call at halugraph');
    const line = () => `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { pad: 'w'.repeat(8 * 1024) } })}\n`;
    // without the hold it would take all 24 MB into its buffer for halugraph
    const flood = await r.floodStdin(line, { maxBytes: 24 * 1024 * 1024, idleMs: 500 });
    expect(flood.stalled).toBe(true);
    expect(flood.accepted, `bytes the relay took: ${flood.accepted}`).toBeLessThan(6 * 1024 * 1024);
    // the stall: dropped like a crash, the call in flight fails with the reason
    const failed = await r.waitFor(() => r.messages().find((m) => m.id === 'first'), 10_000, 'the in-flight error');
    expect(failed.error).toMatchObject({ code: -32000, message: NOT_RUNNING, data: { reason: expect.stringMatching(/halugraph took nothing for 1\.5 s/) } });
    stalled = false;
    // (the paused first connection never notices the close on its side: it reads nothing)
    await f.waitFor(() => f.conns.length >= 2 && !f.conns[f.conns.length - 1].closed, 15_000, 'the reconnect');
    expect((await r.request('tools/call', { name: 'echo', arguments: { back: 1 } }, { timeoutMs: 20_000 })).result).toMatchObject({ structuredContent: { back: 1 } });
    expect(r.child.stdin!.writableLength, 'stdin read again').toBe(0);
  });

  it('unsent output to halugraph over the cap (one huge line it does not read): the connection is dropped at once, the call fails saying why', async () => {
    const p = project();
    const f = await fake(p.root, {
      answer: (msg, conn) => {
        if (msg.method !== 'tools/call' || conn.n > 1) return undefined;
        (conn.socket as net.Socket).pause();
        return null;
      },
    });
    const r = relay(p, { limits: { maxPendingBytes: 1024 * 1024 } });
    await handshake(r, f);
    r.send({ jsonrpc: '2.0', id: 'stuck', method: 'tools/call', params: { name: 'echo', arguments: {} } });
    await f.waitFor(() => f.received().some((x) => x.msg.id === 'stuck'), 10_000, 'the call at halugraph');
    r.send({ jsonrpc: '2.0', id: 'huge', method: 'tools/call', params: { name: 'echo', arguments: { big: 'h'.repeat(4 * 1024 * 1024) } } });
    const failed = await r.waitFor(() => r.messages().find((m) => m.id === 'huge'), 10_000, 'the error for the huge call');
    expect(failed.error).toMatchObject({ code: -32000, data: { reason: expect.stringMatching(/does not take what the relay sends/) } });
    expect(r.stderr).toMatch(/does not take what the relay sends \(\d+ MB unsent\); dropping the connection/);
  });

  // Windows counterpart: there a write to a pipe nobody reads waits (Node writes stdio pipes synchronously), so
  // nothing piles up in the relay — like stdout in the tests above.
  it.skipIf(IS_WINDOWS)('POSIX: log lines nobody reads (stderr is a pipe too) are dropped instead of piling up', async () => {
    const p = project();
    await fake(p.root);
    const r = relay(p);
    await handshake(r);
    r.child.stderr!.pause(); // HALUGRAPH_MCP_DEBUG is on: one log line per message from now on
    const before = r.stderr.length;
    for (let i = 0; i < 60_000; i++) r.notify('notifications/roots/list_changed'); // ~3 MB of log lines
    await r.request('ping', undefined, { timeoutMs: 30_000 });
    r.child.stderr!.resume();
    await new Promise((res) => setTimeout(res, 500));
    expect(r.stderr.length - before, 'log bytes that reached stderr').toBeLessThan(2 * 1024 * 1024);
  });

  it('a line from halugraph that never ends: the relay holds at most the line limit, drops the connection (calls in flight fail), then reconnects', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { limits: { maxLineBytes: 1024 * 1024 } });
    await handshake(r, f);
    const pid = await r.relayPid();
    r.send({ jsonrpc: '2.0', id: 'endless', method: 'tools/call', params: { name: 'hold', arguments: {} } });
    await f.waitFor(() => f.latest()?.held.size === 1, 10_000, 'the held call');
    const conn = f.latest()!;
    const flood = await f.flood(conn, { newlines: false, maxBytes: 64 * 1024 * 1024, idleMs: 3000 });
    expect(flood.closed, 'the relay dropped the connection').toBe(true);
    expect(flood.accepted).toBeLessThan(16 * 1024 * 1024);
    const failed = await r.waitFor(() => r.messages().find((m) => m.id === 'endless'), 10_000, 'the in-flight error');
    expect(failed.error).toMatchObject({ code: -32000, message: NOT_RUNNING });
    expect(r.stderr).toMatch(/line longer than 1 MB/);
    expect(rssBytesOf(pid)).toBeLessThan(200 * 1024 * 1024);
    // it is not given up on: the next connection is a normal session
    await f.waitFor(() => f.conns.length >= 2 && f.open === 1, 15_000, 'the reconnect');
    expect((await r.request('tools/call', { name: 'echo', arguments: { after: 1 } })).result).toMatchObject({ structuredContent: { after: 1 } });
  });

  it('a client line over the limit is never held or forwarded: -32600 for its id (also when the id comes last), and the session goes on', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { limits: { maxClientLineBytes: 1024 * 1024 } });
    await handshake(r, f);
    const conn = f.latest()!;
    const from = conn.lines.length;
    const big = 'z'.repeat(2 * 1024 * 1024);
    r.writeLine(`{"method":"tools/call","params":{"name":"echo","arguments":{"big":"${big}"}},"jsonrpc":"2.0","id":41}`); // the TypeScript SDK's order
    r.writeLine(JSON.stringify({ jsonrpc: '2.0', id: 'b-42', method: 'tools/call', params: { name: 'echo', arguments: { big } } }));
    const errors = await r.waitFor(() => {
      const e = r.messages().filter((m) => m.id === 41 || m.id === 'b-42');
      return e.length === 2 && e;
    }, 10_000, 'two refusals');
    for (const e of errors) expect(e.error, JSON.stringify(e.id)).toMatchObject({ code: -32600, message: expect.stringMatching(/too large/) });
    expect((await r.request('tools/call', { name: 'echo', arguments: { small: 1 } })).result).toMatchObject({ structuredContent: { small: 1 } });
    expect(conn.lines.slice(from).every((l) => l.length < 1024 * 1024), 'nothing over the limit reached halugraph').toBe(true);
    expect(conn.lines.slice(from)).toHaveLength(1);
  });

  it('client lines waiting for a connection are bounded: while halugraph hangs, the relay stops reading stdin instead of queueing it all', async () => {
    const p = project();
    await fake(p.root, { mode: 'hang' });
    const r = relay(p, { limits: { maxQueueBytes: 1024 * 1024 } });
    r.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS }); // starts the attempt (5 s connect timeout)
    await r.started();
    await new Promise((res) => setTimeout(res, 300));
    const line = () => `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { pad: 'q'.repeat(8 * 1024) } })}\n`;
    // while the attempt hangs: without the hold it would queue all 16 MB
    const flood = await r.floodStdin(line, { maxBytes: 16 * 1024 * 1024, idleMs: 1000 });
    expect(flood.stalled).toBe(true);
    expect(flood.accepted, `bytes the relay took: ${flood.accepted}`).toBeLessThan(4 * 1024 * 1024);
    // after the connect timeout it answers offline and takes the rest: the hold is released
    const init = await r.waitFor(() => r.messages().find((m) => m.id === 1), 15_000, 'the offline initialize');
    expect((init.result as { instructions: string }).instructions).toMatch(/did not answer|not running/);
    const rest = await r.floodStdin(line, { maxBytes: 16 * 1024 * 1024 - flood.accepted, idleMs: 12_000, from: flood.next });
    expect(rest.stalled, 'the rest taken').toBe(false);
  });

  it('a burst of calls while halugraph is not running costs a few connection attempts, not one per call', async () => {
    const p = project();
    const f = await fake(p.root, { mode: { status: 503, body: '{"error":"too many sessions"}' } }); // answers at once: "not running"
    const r = relay(p);
    await handshake(r);
    const before = f.upgrades.length;
    const from = r.lines.length;
    const burst = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ jsonrpc: '2.0', id: `b${i}`, method: 'tools/call', params: { name: 'echo', arguments: {} } })).join('\n');
    r.writeLine(burst);
    await r.waitFor(() => r.messagesFrom(from).filter((m) => String(m.id).startsWith('b')).length === 2000, 20_000, '2000 offline answers');
    for (const m of r.messagesFrom(from).filter((x) => String(x.id).startsWith('b'))) expect(m.error?.code).toBe(-32000);
    expect(f.upgrades.length - before, 'connection attempts for 2000 calls').toBeLessThan(50);
  });

  it('nothing more from a connection the relay dropped: a line that follows the oversized one in the same chunk never reaches stdout', async () => {
    const p = project();
    const f = await fake(p.root);
    const r = relay(p, { limits: { maxLineBytes: 1024 * 1024 } });
    await handshake(r, f);
    const from = r.lines.length;
    const after = '{"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"after the long line"}}';
    // one write: most of it fits, the end of the long line and the next line arrive together
    f.latest()!.socket.write(`{"jsonrpc":"2.0","method":"notifications/message","params":{"data":"${'L'.repeat(1024 * 1024 + 100)}"}}\n${after}\n`);
    await r.waitFor(() => listChangedOf(r.messagesFrom(from)).length === 3, 15_000, 'the reconnect (list_changed)');
    expect(r.stderr).toMatch(/line longer than 1 MB; dropping the connection/);
    expect(r.lines.slice(from).map(String)).not.toContain(after);
  });

  it('memory over the ceiling (a bug that piles up anyway): the watchdog ends the relay, saying why', async () => {
    const p = project();
    const r = relay(p, { limits: { maxRssBytes: 1024 * 1024, watchdogMs: 100 } });
    await r.started();
    expect(await r.exitWithin(10_000)).toEqual({ code: 1, signal: null });
    expect(r.stderr).toMatch(/uses \d+ MB of memory, over the limit of 1 MB/);
  });

  it('never spins: offline retrying, and against a halugraph that drops every connection, it uses little CPU', async () => {
    for (const kind of ['offline', 'dropping'] as const) {
      const p = project();
      if (kind === 'dropping') {
        await fake(p.root, {
          answer: (msg, conn) => {
            if (msg.method === 'initialize') setTimeout(() => conn.socket.destroy(), 20);
            return undefined;
          },
        });
      }
      const r = relay(p, { limits: { watchdogMs: 100 } });
      await handshake(r);
      const pid = await r.relayPid();
      const before = cpuSecondsOf(pid);
      await new Promise((res) => setTimeout(res, 5000));
      const used = cpuSecondsOf(pid) - before;
      expect(used, `${kind}: ${used.toFixed(2)} s of CPU in 5 s`).toBeLessThan(1);
    }
  });

  it.skipIf(IS_WINDOWS)('POSIX: a read error on stdin (its socket reset) ends the relay cleanly: exit 0, connection closed, nothing on stdout (Windows: no socket stdio; its counterpart is the end-of-stdin test)', async () => {
    const p = project();
    const f = await fake(p.root);
    const server = net.createServer();
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    cleanups.push(() => new Promise<void>((res) => server.close(() => res())));
    const accepted = new Promise<net.Socket>((res) => server.once('connection', res));
    const client = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    await new Promise<void>((res) => client.once('connect', () => res()));
    const peer = await accepted;
    const child = spawn(process.execPath, [path.relative(p.root, p.relay)], { cwd: p.root, stdio: [client, 'pipe', 'pipe'], env: { ...process.env, HALUGRAPH_MCP_DEBUG: '1' } });
    client.destroy(); // the relay holds its own copy
    let out = Buffer.alloc(0);
    let err = '';
    child.stdout!.on('data', (c: Buffer) => (out = Buffer.concat([out, c])));
    child.stderr!.on('data', (c: Buffer) => (err += c));
    const exited = new Promise<number | null>((res) => child.on('exit', (code) => res(code)));
    cleanups.push(() => void child.kill('SIGKILL'));
    await until(() => err.includes('started for'), 20_000, 'the relay to start');
    peer.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS })}\n`);
    await f.waitFor(() => f.received().some((x) => x.msg.method === 'initialize'), 10_000, 'initialize at the server');
    await until(() => out.length > 0, 10_000, 'the answer');
    const answered = out.length;
    peer.resetAndDestroy(); // RST: the relay's read of stdin fails (ECONNRESET), it does not just end
    expect(await Promise.race([exited, new Promise((res) => setTimeout(() => res('still running'), 5000))])).toBe(0);
    await f.waitFor(() => f.open === 0, 5000, 'the connection to halugraph closed');
    expect(out.length).toBe(answered);
    expect(out[out.length - 1]).toBe(10);
  });
});

describe('the official MCP client (@modelcontextprotocol/client, its schemas) through the relay', () => {
  it('connects offline, lists nothing, gets -32000 for a tool; once halugraph is up it is told to re-list and sees the tools', async () => {
    const p = project();
    const r = relay(p);
    const client = new Client({ name: 'conformance', version: '0' }, { capabilities: {} });
    cleanups.push(() => client.close());
    const changed: string[] = [];
    client.setNotificationHandler('notifications/tools/list_changed', () => void changed.push('tools'));
    await client.connect(new ChildStdioTransport(r));
    expect(client.getServerCapabilities()).toMatchObject({ tools: { listChanged: true }, resources: { subscribe: true, listChanged: true }, prompts: { listChanged: true } });
    expect(client.getInstructions()).toMatch(/not running/);
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
    await client.ping();
    await expect(client.callTool({ name: 'hello', arguments: {} })).rejects.toMatchObject({ code: -32000, message: expect.stringContaining(NOT_RUNNING) });
    await fake(p.root);
    await until(() => changed.length > 0, 15_000, 'tools/list_changed');
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['echo', 'hold', 'big']);
    expect((await client.callTool({ name: 'echo', arguments: { z: 1 } })).structuredContent).toEqual({ z: 1 });
  });

  it('a client that probes the 2026 era first (versionNegotiation auto) falls back to initialize through the offline relay', async () => {
    const p = project();
    const r = relay(p);
    const client = new Client({ name: 'auto', version: '0' }, { capabilities: {}, versionNegotiation: { mode: 'auto' } });
    cleanups.push(() => client.close());
    await client.connect(new ChildStdioTransport(r));
    expect(MCP_PROTOCOL_VERSIONS as readonly string[]).toContain(client.getNegotiatedProtocolVersion());
    expect((await client.listTools()).tools).toEqual([]);
  });
});
