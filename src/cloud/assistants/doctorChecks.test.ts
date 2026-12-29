/** doctor's checks of the user's own assistants (spec §13.9, §13.19): against a real gateway, and with what stands in front of one. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FileInfo } from '../doctor';
import { recordingRunner } from '../wsd/runner';
import { assistantFindings, type AssistantCheckDeps } from './doctorChecks';
import { ENDED } from './store';
import { startAssistantsKit, type AssistantsKit } from './testAssistants';

// cloud mode is Linux-only (spec §13)
describe.skipIf(process.platform !== 'linux')('doctor: assistants', () => {
  let k: AssistantsKit;
  beforeAll(async () => {
    k = await startAssistantsKit();
  }, 60_000);
  afterAll(() => k?.close());

  const DATA = '/var/lib/halugraph';
  const DIR = `${DATA}/gateway/assistants`;
  const ID = (n: number) => `${String(n).repeat(16)}.json`;
  const folder = (over: Partial<FileInfo> = {}): FileInfo => ({ uid: 990, mode: 0o40700, size: 4096, isFile: false, isDir: true, ...over });
  const file = (size = 900): FileInfo => ({ uid: 990, mode: 0o100600, size, isFile: true });
  const deps = (over: Partial<AssistantCheckDeps> & { files?: Record<string, FileInfo>; hosts?: string } = {}): AssistantCheckDeps => {
    const files: Record<string, FileInfo> = { [DATA]: folder(), ...over.files };
    return {
      fetch,
      fileInfo: async (f) => files[f] ?? null,
      listDir: async (d) => (files[d] ? Object.keys(files).filter((f) => f.startsWith(`${d}/`)).map((f) => f.slice(d.length + 1)) : null),
      runner: recordingRunner(() => ({ code: 0, stdout: over.hosts ?? '203.0.113.7     STREAM halugraph.example\n203.0.113.7     DGRAM\n', stderr: '' })),
      ...over,
    };
  };
  const on = () => ({ ...k.h.gateway.deps.config, dataDir: DATA });
  const off = () => ({ ...on(), assistants: undefined });
  const by = (findings: Awaited<ReturnType<typeof assistantFindings>>['findings'], id: string) => findings.find((f) => f.id === id)!;
  /** The real gateway behind something that changes what comes back, or what goes in. */
  const behind = (change: (url: string, init: RequestInit, real: () => Promise<Response>) => Promise<Response>): Partial<AssistantCheckDeps> => ({
    fetch: ((url: string, init: RequestInit = {}) => change(String(url), init, () => fetch(url, init))) as typeof fetch,
  });

  it('everything as shipped passes, and asks with what an assistant sends', async () => {
    const asked: string[] = [];
    const r = await assistantFindings(deps({ ...behind(async (url, init, real) => (asked.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`), real())), files: { [DIR]: folder(), [`${DIR}/${ID(1)}`]: file(), [`${DIR}/${ID(2)}`]: file(ENDED.length), [`${DIR}/note.txt`]: file() } }), on());
    expect(r.findings.map((f) => [f.id, f.status, f.detail])).toEqual([
      ['assistants-metadata', 'pass', undefined],
      ['assistants-mcp', 'pass', undefined],
      ['assistants-sign-in', 'pass', 'knows claude, chatgpt'],
      ['assistants-network', 'pass', '203.0.113.7'],
      ['assistants-dir', 'pass', '1 connection'],
    ]);
    expect(r.facts).toEqual({ clients: ['claude', 'chatgpt'], extra: 0, connections: 1 });
    expect(asked).toEqual(['GET /.well-known/oauth-protected-resource/_/mcp', 'GET /.well-known/oauth-authorization-server', 'POST /_/mcp', 'POST /_/mcp', 'POST /_/mcp', 'POST /_/oauth/register', 'POST /_/oauth/register', 'POST /_/oauth/token']);
  });

  it('metadata: a redirect, a page, another address, a cached answer and a gateway that has the feature off fail', async () => {
    const wrong: [string, (url: string, real: () => Promise<Response>) => Promise<Response>, RegExp][] = [
      ['redirect', async () => new Response(null, { status: 301, headers: { location: 'https://www.example/' } }), /HTTP 301/],
      ['a page', async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }), /not JSON/],
      ['another address', async (_u, real) => Response.json({ ...(await (await real()).json()), resource: 'https://other.example/_/mcp', issuer: 'https://other.example' }, { headers: { 'cache-control': 'no-store' } }), /"https:\/\/other\.example/],
      ['cached', async (_u, real) => new Response((await real()).body, { headers: { 'cache-control': 'no-store', 'cf-cache-status': 'HIT' } }), /came from a cache/],
      ['off', async () => Response.json({ error: 'not found' }, { status: 404 }), /HTTP 404/],
    ];
    for (const [what, change, says] of wrong) {
      const f = by((await assistantFindings(deps(behind(async (url, init, real) => (init.method === 'POST' ? real() : change(url, real)))), on())).findings, 'assistants-metadata');
      expect([f.status, f.detail], what).toEqual(['fail', expect.stringMatching(says)]);
      expect(f.fix, what).toBeTruthy();
    }
  });

  it('/_/mcp: a challenge in front, a proxy that drops Authorization, one that drops our header and a gateway that takes any origin fail', async () => {
    const strip = (init: RequestInit, name: string) => fetch(`${k.h.url}/_/mcp`, { ...init, headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>).filter(([h]) => h.toLowerCase() !== name)) });
    const wrong: [string, (init: RequestInit, real: () => Promise<Response>) => Promise<Response>, RegExp][] = [
      ['challenge', async () => new Response('Just a moment...', { status: 403, headers: { 'cf-mitigated': 'challenge' } }), /HTTP 403.*challenge/],
      ['Authorization dropped', async (init) => strip(init, 'authorization'), /Authorization does not reach the gateway/],
      ['header dropped', async (_i, real) => new Response(null, { status: (await real()).status, headers: { 'cache-control': 'no-store' } }), /WWW-Authenticate/],
      ['Origin dropped', async (init) => strip(init, 'origin'), /a foreign Origin: HTTP 401, not 403/],
      ['cacheable', async (_i, real) => real().then((r) => new Response(r.body, { status: r.status, headers: { 'www-authenticate': r.headers.get('www-authenticate') ?? '' } })), /not no-store/],
    ];
    for (const [what, change, says] of wrong) {
      const f = by((await assistantFindings(deps(behind(async (_url, init, real) => (init.method === 'POST' ? change(init, real) : real()))), on())).findings, 'assistants-mcp');
      expect([f.status, f.detail], what).toEqual(['fail', expect.stringMatching(says)]);
      expect(f.fix, what).toBeTruthy();
    }
  });

  it('/_/oauth/: a challenge there alone, an answer of something else, a cached one and another row fail', async () => {
    const wrong: [string, (url: string, real: () => Promise<Response>) => Promise<Response>, RegExp][] = [
      ['challenge', async () => new Response('Just a moment...', { status: 403, headers: { 'cf-mitigated': 'challenge' } }), /register: HTTP 403, not 201 \(challenge by Cloudflare\).*token: HTTP 403, not 400/],
      ['the token address only', async (u, real) => (u.endsWith('/token') ? new Response('blocked', { status: 403 }) : real()), /^\/_\/oauth\/token: HTTP 403, not 400$/],
      ['a page', async (_u, real) => new Response('<html>', { status: (await real()).status, headers: { 'cache-control': 'no-store' } }), /not JSON/],
      ['null', async (_u, real) => new Response('null', { status: (await real()).status, headers: { 'cache-control': 'no-store' } }), /not JSON/],
      ['cacheable', async (_u, real) => real().then((r) => new Response(r.body, { status: r.status })), /not no-store/],
      ['another row', async (_u, real) => real().then(async (r) => Response.json({ ...(await r.json()), client_id: 'other' }, { status: r.status, headers: { 'cache-control': 'no-store' } })), /claude is "other"/],
      ['another refusal', async (u, real) => (u.endsWith('/token') ? Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'cache-control': 'no-store' } }) : real()), /"invalid_request", not "invalid_grant"/],
    ];
    for (const [what, change, says] of wrong) {
      const { findings } = await assistantFindings(deps(behind(async (url, _init, real) => (url.includes('/_/oauth/') ? change(url, real) : real()))), on());
      expect(findings.map((f) => f.status), what).toEqual(['pass', 'pass', 'fail', 'pass', 'pass']);
      expect(by(findings, 'assistants-sign-in'), what).toMatchObject({ detail: expect.stringMatching(says), fix: expect.stringContaining('/_/oauth/*') });
    }
  });

  it('a row the running gateway does not have yet is named, with the restart as the fix; asking stores nothing', async () => {
    const more = { clients: ['claude' as const, 'chatgpt' as const, 'perplexity' as const], extra: [{ name: 'Example', redirect: 'https://assistant.example/cb' }] };
    const f = by((await assistantFindings(deps(), { ...on(), assistants: more })).findings, 'assistants-sign-in');
    expect(f).toMatchObject({ status: 'fail', detail: 'the running gateway does not know perplexity, extra-example', fix: expect.stringMatching(/^restart halugraph-gateway/) });
    expect(k.service().store.all()).toEqual([]);
  });

  it('a site that does not answer fails all three, with the reason', async () => {
    const r = await assistantFindings(deps(behind(async () => Promise.reject(new Error('fetch failed')))), on());
    expect(r.findings.slice(0, 3).map((f) => [f.status, f.detail])).toEqual([['fail', 'fetch failed'], ['fail', 'fetch failed'], ['fail', 'fetch failed']]);
  });

  it('only an extra assistant or a local one: asks without an Origin where the table has none', async () => {
    const origins: (string | undefined)[] = [];
    const record = behind(async (u, init, real) => (u.endsWith('/_/mcp') && origins.push((init.headers as Record<string, string>).origin), real()));
    await assistantFindings(deps(record), { ...on(), assistants: { clients: ['local'], extra: [] } });
    await assistantFindings(deps(record), { ...on(), assistants: { clients: [], extra: [{ name: 'Example', redirect: 'https://assistant.example/cb' }] } });
    expect(origins).toEqual([undefined, undefined, 'https://foreign.invalid', 'https://assistant.example', 'https://assistant.example', 'https://foreign.invalid']);
  });

  it('network: no IPv4 address and another port warn', async () => {
    expect(by((await assistantFindings(deps({ hosts: '' }), on())).findings, 'assistants-network')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/no IPv4 address/), fix: expect.any(String) });
    // the kit's own port is a development one: only an https address is held to 443
    expect(by((await assistantFindings(deps(), { ...on(), publicUrl: 'https://halugraph.example:8443' })).findings, 'assistants-network')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/port 8443/) });
  });

  it('network: an address nobody outside can reach warns, also beside a public one', async () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.4', '169.254.1.1', '100.64.0.1']) {
      expect(by((await assistantFindings(deps({ hosts: `${a} STREAM x\n` }), on())).findings, 'assistants-network'), a).toMatchObject({ status: 'warn', detail: expect.stringContaining(`${a} here, which is no public address`), fix: expect.stringContaining('/etc/hosts') });
    }
    expect(by((await assistantFindings(deps({ hosts: '203.0.113.7 STREAM x\n10.0.0.1 STREAM\n' }), on())).findings, 'assistants-network').status).toBe('warn');
    expect(by((await assistantFindings(deps({ hosts: '172.32.0.1 STREAM x\n' }), on())).findings, 'assistants-network').status).toBe('pass');
  });

  it('folder: none yet passes; a link, another owner and open rights fail', async () => {
    expect(by((await assistantFindings(deps(), on())).findings, 'assistants-dir')).toMatchObject({ status: 'pass', detail: 'no connection yet' });
    for (const [info, says] of [
      [folder({ isDir: false, isSymlink: true }), /symbolic link/],
      [folder({ isDir: false, isFile: true }), /not a folder/],
      [folder({ uid: 0 }), /uid 0, data_dir to uid 990/],
      [folder({ mode: 0o40755 }), /mode 0755/],
    ] as const) {
      expect(by((await assistantFindings(deps({ files: { [DIR]: info } }), on())).findings, 'assistants-dir')).toMatchObject({ status: 'fail', detail: expect.stringMatching(says), fix: expect.any(String) });
    }
  });

  it('off: skipped without a request; connections that are still there warn', async () => {
    const quiet = behind(async (u) => Promise.reject(new Error(`asked ${u}`)));
    const r = await assistantFindings(deps({ ...quiet, files: { [DIR]: folder(), [`${DIR}/${ID(2)}`]: file(ENDED.length) } }), off());
    expect(r.facts).toBeUndefined();
    expect(r.findings.map((f) => [f.id, f.status, f.detail])).toEqual(['assistants-metadata', 'assistants-mcp', 'assistants-sign-in', 'assistants-network', 'assistants-dir'].map((id) => [id, 'skip', 'no assistants: in cloud.yaml']));
    const left = await assistantFindings(deps({ ...quiet, files: { [DIR]: folder(), [`${DIR}/${ID(1)}`]: file() } }), off());
    expect(by(left.findings, 'assistants-dir')).toMatchObject({ status: 'warn', detail: expect.stringMatching(/1 connection .*works again/), fix: expect.stringContaining(DIR) });
  });
});
