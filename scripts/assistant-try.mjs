#!/usr/bin/env node
/**
 * npm run assistant:try -- <site> [--login bob] [--password <password>] [--read-only] [--search <text>] [--keep] [--browser]
 *
 * *(assistants, spec §13.19)* A small assistant for the development site (`npm run dev:cloud`): it registers, signs in, connects to
 * `/_/mcp` in both generations of the protocol, asks for the projects, refreshes and disconnects, and prints what it got. For
 * development only: it talks to nothing but a site on this machine, over plain http.
 *
 * It also plays the user's browser, as `--login` (default bob): the fake GitHub signs anybody in, a password site needs `--password` (the
 * banner of dev:cloud names it). With `--browser` it prints the link instead and waits until you have agreed in a real browser; that
 * needs the consent page. `--keep` leaves the assistant connected.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: npm run assistant:try -- http://hlg.localhost:<port> [--login bob] [--password <password>] [--read-only] [--search <text>] [--keep] [--browser]';

/** The site's origin; anything but plain http on this machine is refused. */
export function localSite(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(USAGE);
  }
  if (u.protocol !== 'http:' || !(u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname.endsWith('.localhost'))) throw new Error('only a site on this machine: http://….localhost:<port> or http://127.0.0.1:<port>');
  return u.origin;
}

/** One request to this machine (`*.localhost` is not in every resolver, so the address is fixed and the Host header says the name). */
function send(url, { method = 'GET', headers = {}, body } = {}) {
  const u = new URL(url);
  localSite(u.href);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: u.port || 80, method, path: u.pathname + u.search, headers: { host: u.host, ...headers, ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) }, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const expectStatus = (r, status, what) => {
  if (r.status !== status) throw new Error(`${what}: the site answered ${r.status} ${r.headers.location ?? r.text.slice(0, 300)}`);
  return r;
};

/** The user's browser: its cookies for the site, a sign-in, the consent. */
function browser(site) {
  const jar = new Map();
  const keep = (r) => {
    for (const c of r.headers['set-cookie'] ?? []) {
      const [name, ...value] = c.split(';')[0].split('=');
      jar.set(name, value.join('='));
    }
    return r;
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const open = async (url) => keep(await send(new URL(url, site).href, { headers: { cookie: cookie() } }));
  const post = async (path, body) => keep(await send(site + path, { method: 'POST', headers: { cookie: cookie(), origin: site, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return {
    open,
    post,
    async signIn(login, password, back) {
      const start = expectStatus(await open(`/_/auth/login?return=${encodeURIComponent(back)}`), 302, 'sign-in');
      const to = new URL(start.headers.location, site);
      if (to.origin === site) {
        if (password === undefined) throw new Error('this site signs in with passwords: give --password (npm run dev:cloud prints it)');
        return expectStatus(await post('/_/auth/password', { login, password }), 200, 'sign-in');
      }
      to.searchParams.set('login', login);
      const github = expectStatus(await send(to.href), 302, 'the fake GitHub');
      return expectStatus(await open(github.headers.location), 302, 'sign-in');
    },
  };
}

/** Wait on this machine for the assistant's return address to be opened. */
async function callbackServer() {
  let arrived;
  const back = new Promise((r) => (arrived = r));
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(u.pathname === '/callback' ? 200 : 404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('You can close this window.\n');
    if (u.pathname === '/callback') arrived(u);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { redirect: `http://127.0.0.1:${server.address().port}/callback`, back, close: () => (server.closeAllConnections(), server.close()) };
}

/** The whole walk. `o.out` gets each line. → what the site answered. */
export async function tryAssistant(o) {
  const site = localSite(o.site);
  const out = o.out ?? console.log;
  const form = (path, fields) => send(site + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const json = (path, body, headers = {}) => send(site + path, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });

  const unauthorized = expectStatus(await json('/_/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }), 401, 'without a token (assistants: is off here?)');
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(unauthorized.headers['www-authenticate'] ?? '')?.[1];
  const resource = expectStatus(await send(metadataUrl), 200, 'metadata').json();
  const server = expectStatus(await send(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`), 200, 'metadata').json();
  out(`address      ${resource.resource}`);

  const waiting = o.browser ? await callbackServer() : null;
  try {
    const redirect = waiting?.redirect ?? 'http://127.0.0.1:1/callback';
    const client = expectStatus(await json('/_/oauth/register', { client_name: 'assistant:try', redirect_uris: [redirect] }), 201, 'register').json();
    out(`client id    ${client.client_id} (${client.client_name})`);
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    const query = new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: resource.resource, scope: resource.scopes_supported.join(' '), state });
    const authorize = `${server.authorization_endpoint}?${query}`;
    let back;
    if (waiting) {
      out(`open this    ${authorize}`);
      back = await waiting.back;
    } else {
      const b = browser(site);
      const connect = expectStatus(await b.open(authorize), 302, 'authorize').headers.location;
      await b.signIn(o.login ?? 'bob', o.password, connect);
      const request = `/_/api/assistants/requests/${new URL(connect, site).searchParams.get('request')}`;
      const asked = expectStatus(await b.open(request), 200, 'the request').json();
      out(`asks         ${asked.name}, for ${asked.login}: ${asked.scopes.join(', ')}`);
      const scopes = o.readOnly ? ['projects:read'] : asked.scopes;
      back = new URL(expectStatus(await b.post(`${request}/approve`, { scopes }), 200, 'approve').json().redirect);
    }
    if (back.searchParams.get('state') !== state || back.searchParams.get('iss') !== server.issuer) throw new Error('state or iss is wrong');
    if (back.searchParams.has('error')) throw new Error(`refused: ${back.searchParams.get('error')}`);
    const first = expectStatus(await form('/_/oauth/token', { grant_type: 'authorization_code', code: back.searchParams.get('code'), code_verifier: verifier, client_id: client.client_id, redirect_uri: redirect, resource: resource.resource }), 200, 'token').json();
    out(`granted      ${first.scope}`);
    const tokens = expectStatus(await form('/_/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: client.client_id }), 200, 'refresh').json();
    out('refresh      ok');

    const auth = { authorization: `Bearer ${tokens.access_token}` };
    const result = (r, what) => {
      const { result: value, error } = expectStatus(r, 200, what).json();
      if (error) throw new Error(`${what}: ${error.message}`);
      return value;
    };
    const VERSION = '2026-07-28';
    const _meta = { 'io.modelcontextprotocol/protocolVersion': VERSION, 'io.modelcontextprotocol/clientCapabilities': {} };
    const discover = result(await json('/_/mcp', { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta } }, { ...auth, 'mcp-protocol-version': VERSION, 'mcp-method': 'server/discover' }), 'server/discover');
    out(`versions     ${discover.supportedVersions.join(', ')}`);
    const init = result(await json('/_/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'assistant:try', version: '1' } } }, auth), 'initialize');
    const legacy = { ...auth, 'mcp-protocol-version': init.protocolVersion };
    const { tools } = result(await json('/_/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, legacy), 'tools/list');
    out(`tools        ${tools.map((t) => t.name).join(', ')}`);
    const call = result(await json('/_/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ws_projects', arguments: o.search === undefined ? {} : { search: o.search } } }, legacy), 'ws_projects');
    for (const [i, block] of call.content.entries()) out(`${i === 0 ? 'says        ' : 'data        '} ${block.text}`);
    if (o.keep) out(`token        ${tokens.access_token} (still connected)`);
    else {
      expectStatus(await form('/_/oauth/revoke', { token: tokens.refresh_token, client_id: client.client_id }), 200, 'revoke');
      expectStatus(await json('/_/mcp', { jsonrpc: '2.0', id: 4, method: 'ping' }, legacy), 401, 'after disconnecting');
      out('disconnected');
    }
    return { scope: first.scope, tools: tools.map((t) => t.name), content: call.content.map((c) => c.text), token: tokens.access_token };
  } finally {
    waiting?.close();
  }
}

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (argv[i + 1] === undefined) throw new Error(`${a} needs a value\n${USAGE}`);
      return argv[++i];
    };
    if (a === '--login') o.login = value();
    else if (a === '--password') o.password = value();
    else if (a === '--search') o.search = value();
    else if (a === '--read-only') o.readOnly = true;
    else if (a === '--keep') o.keep = true;
    else if (a === '--browser') o.browser = true;
    else if (!a.startsWith('-') && o.site === undefined) o.site = a;
    else throw new Error(USAGE);
  }
  if (o.site === undefined) throw new Error(USAGE);
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await tryAssistant(parseArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(`assistant:try: ${e.message}`);
    process.exitCode = 1;
  }
}
