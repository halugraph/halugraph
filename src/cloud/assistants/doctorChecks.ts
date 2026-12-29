/**
 * *(assistants, spec §13.9, §13.19)* doctor's checks of the user's own assistants, through the public address as an assistant's
 * servers come: they need no session and change nothing. Without `assistants:` in cloud.yaml each is skipped and nothing is asked.
 *
 * * `assistants-metadata` — both metadata pages: 200, JSON, no redirect, not from a cache, exactly our `resource` and `issuer`
 *   (assistants compare them character by character);
 * * `assistants-mcp` — POST `/_/mcp` with an allowed `Origin` and a browser's headers: without a token our 401 and its
 *   `WWW-Authenticate` (nothing in front of the gateway answers for it), with a wrong one `invalid_token` (`Authorization` arrives),
 *   with a foreign `Origin` 403; every answer `no-store`;
 * * `assistants-sign-in` — `/_/oauth/*`, each request as harmless: registering the return address of every row in cloud.yaml gives that
 *   row's id (nothing is stored; a row that is refused means that the running gateway still has another list), and a code that is none
 *   gives `invalid_grant`; each JSON and `no-store`;
 * * `assistants-network` — public IPv4 addresses and port 443, which Claude's servers need; else a warning. A loopback or private address
 *   may also come from this host's own /etc/hosts: then the checks above did not go through the public address;
 * * `assistants-dir` — the connections' folder: the owner of `data_dir`, 0700, no link, and how many there are (by name and size: no
 *   file of it is opened). While the feature is off a connection in it warns: it works again once the feature is back on.
 */
import { BlockList } from 'node:net';
import path from 'node:path';
import type { CloudConfig } from '../contracts';
import type { DoctorDeps, Finding, Status } from '../doctor';
import { BLOCKED_RANGES } from '../wsd/firewall';
import { CLIENT_REDIRECTS, clientTable, extraId } from './clients';
import { REGISTER_PATH, TOKEN_PATH } from './oauth';
import { MCP_PATH, RESOURCE_METADATA_PATH } from './service';
import { CONNECTION_FILE_RE, ENDED } from './store';

export type AssistantCheckDeps = Pick<DoctorDeps, 'fetch' | 'fileInfo' | 'runner'> & Required<Pick<DoctorDeps, 'listDir'>>;

const TITLES = {
  'assistants-metadata': "assistants: the sign-in's metadata",
  'assistants-mcp': 'assistants: /_/mcp',
  'assistants-sign-in': 'assistants: /_/oauth/',
  'assistants-network': 'assistants: IPv4 and port 443',
  'assistants-dir': 'assistants: the connections',
} as const;
type Id = keyof typeof TITLES;

const SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';
const FOREIGN_ORIGIN = 'https://foreign.invalid';
const BROWSER = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const LOCAL_REDIRECT = 'http://127.0.0.1:1/callback';
const FIX_LIST = 'restart halugraph-gateway.service: it reads assistants: in cloud.yaml only at its start';
const FIX_FRONT =
  'no challenge, managed or bot rule, rate limit, Browser Integrity Check or cache for /_/mcp, /_/oauth/* and /.well-known/oauth-* in front of the gateway (deploy/ornio/README.md, "Assistants"); a 404 means that the running gateway has no assistants: restart halugraph-gateway.service';

/** Addresses nobody outside can reach. */
const NOT_PUBLIC = new BlockList();
for (const range of BLOCKED_RANGES) {
  const [net, bits] = range.split('/');
  NOT_PUBLIC.addSubnet(net, Number(bits), 'ipv4');
}

/** " (challenge by Cloudflare)" where Cloudflare answered itself. */
const byCloudflare = (res: Response): string => (res.headers.get('cf-mitigated') ? ` (${res.headers.get('cf-mitigated')} by Cloudflare)` : '');

export async function assistantFindings(deps: AssistantCheckDeps, config: Pick<CloudConfig, 'assistants' | 'publicUrl' | 'dataDir'>): Promise<{ findings: Finding[]; facts?: Record<string, unknown> }> {
  const findings: Finding[] = [];
  const add = (id: Id, status: Status, detail?: string, fix?: string) => findings.push({ id, status, title: TITLES[id], ...(detail === undefined ? {} : { detail }), ...(fix === undefined ? {} : { fix }) });
  const dir = path.join(config.dataDir, 'gateway', 'assistants');

  let connections = 0;
  const folder = await deps.fileInfo(dir);
  if (folder?.isDir === true && folder.isSymlink !== true) {
    for (const name of (await deps.listDir(dir)) ?? []) {
      if (!CONNECTION_FILE_RE.test(name)) continue;
      const info = await deps.fileInfo(path.join(dir, name));
      // an ended one whose file could not be removed holds only this line
      if (info?.isFile && info.size > ENDED.length) connections++;
    }
  }
  const count = `${connections} connection${connections === 1 ? '' : 's'}`;

  if (!config.assistants) {
    const why = 'no assistants: in cloud.yaml';
    for (const id of ['assistants-metadata', 'assistants-mcp', 'assistants-sign-in', 'assistants-network'] as const) add(id, 'skip', why);
    if (connections === 0) add('assistants-dir', 'skip', why);
    else add('assistants-dir', 'warn', `${why}, but ${count} in ${dir}: each works again once assistants: is back`, `to end them for good, and always before an older release: stop halugraph-gateway.service, delete ${dir}, start it again`);
    return { findings };
  }

  const base = config.publicUrl.replace(/\/+$/, '');
  const address = `${base}${MCP_PATH}`;
  const ask = (url: string, init: RequestInit = {}) => deps.fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000), ...init });
  /** What is wrong with every answer of these addresses that may be kept. */
  const kept = (res: Response): string | null =>
    /HIT/i.test(res.headers.get('cf-cache-status') ?? '') ? 'came from a cache' : /\bno-store\b/i.test(res.headers.get('cache-control') ?? '') ? null : `cache-control: ${res.headers.get('cache-control') ?? 'missing'}, not no-store`;
  const check = async (id: Id, fn: () => Promise<string[]>, ok?: string, fix = () => FIX_FRONT) => {
    let problems: string[];
    try {
      problems = await fn();
    } catch (e) {
      problems = [(e as Error).message];
    }
    if (problems.length > 0) add(id, 'fail', problems.join('; '), fix());
    else add(id, 'pass', ok);
  };

  await check('assistants-metadata', async () => {
    const problems: string[] = [];
    for (const [page, key, want] of [
      [RESOURCE_METADATA_PATH, 'resource', address],
      [SERVER_METADATA_PATH, 'issuer', base],
    ]) {
      const res = await ask(`${base}${page}`);
      const text = await res.text();
      if (res.status !== 200) {
        problems.push(`${page}: HTTP ${res.status}`);
        continue;
      }
      let got: unknown;
      try {
        got = (JSON.parse(text) as Record<string, unknown> | null)?.[key];
      } catch {
        problems.push(`${page}: not JSON`);
        continue;
      }
      if (got !== want) problems.push(`${page}: ${key} is ${String(JSON.stringify(got)).slice(0, 200)}, not "${want}"`);
      const why = kept(res);
      if (why) problems.push(`${page}: ${why}`);
    }
    return problems;
  });

  const rows = clientTable(config.assistants).rows;
  await check(
    'assistants-mcp',
    async () => {
      const problems = new Set<string>();
      const origin = rows.find((r) => r.origin !== null)?.origin;
      const post = async (what: string, status: number, headers: Record<string, string>): Promise<Response | null> => {
        const res = await ask(address, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': BROWSER, ...(origin ? { origin } : {}), ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.status !== status) {
          problems.add(`${what}: HTTP ${res.status}, not ${status}${byCloudflare(res)}`);
          return null;
        }
        const why = kept(res);
        if (why) problems.add(`${what}: ${why}`);
        return res;
      };
      const authenticate = (res: Response) => res.headers.get('www-authenticate') ?? '';
      const bare = await post('without a token', 401, {});
      if (bare && !authenticate(bare).includes(`resource_metadata="${base}${RESOURCE_METADATA_PATH}"`)) problems.add("without a token: the answer has not the gateway's WWW-Authenticate");
      const wrong = await post('with a wrong token', 401, { authorization: 'Bearer hga_doctor' });
      if (wrong && bare && authenticate(bare) !== '' && !authenticate(wrong).includes('error="invalid_token"')) problems.add('with a wrong token: Authorization does not reach the gateway');
      await post('with a foreign Origin', 403, { origin: FOREIGN_ORIGIN });
      return [...problems];
    },
  );

  const redirects = [
    ...config.assistants.clients.map((id) => ({ id: id as string, redirect: id === 'local' ? LOCAL_REDIRECT : CLIENT_REDIRECTS[id].redirect })),
    ...config.assistants.extra.map((e) => ({ id: extraId(e.name), redirect: e.redirect })),
  ];
  const unknown: string[] = [];
  let inFront = false;
  await check(
    'assistants-sign-in',
    async () => {
      const problems = new Set<string>();
      /** The JSON of an answer with `status`; `other` may explain another one. */
      const post = async (what: string, page: string, type: string, body: string, status: number, other?: (res: Response, json: Record<string, unknown> | null) => boolean): Promise<Record<string, unknown> | null> => {
        const res = await ask(`${base}${page}`, { method: 'POST', headers: { 'content-type': type, accept: 'application/json', 'user-agent': BROWSER }, body });
        const text = await res.text();
        let json: Record<string, unknown> | null = null;
        try {
          json = JSON.parse(text) as Record<string, unknown> | null;
        } catch {
          // said below
        }
        if (other?.(res, json)) return null;
        const why = res.status !== status ? `HTTP ${res.status}, not ${status}${byCloudflare(res)}` : json === null || typeof json !== 'object' ? 'not JSON' : kept(res);
        if (why === null) return json;
        inFront = true;
        problems.add(`${what}: ${why}`);
        return null;
      };
      for (const { id, redirect } of redirects) {
        const got = await post(REGISTER_PATH, REGISTER_PATH, 'application/json', JSON.stringify({ client_name: 'halugraph doctor', redirect_uris: [redirect] }), 201, (res, json) => res.status === 400 && json?.error === 'invalid_redirect_uri' && unknown.push(id) > 0);
        if (got && got.client_id !== id) problems.add(`${REGISTER_PATH}: ${id} is ${String(JSON.stringify(got.client_id)).slice(0, 100)}`);
      }
      if (unknown.length > 0) problems.add(`the running gateway does not know ${unknown.join(', ')}`);
      const got = await post(TOKEN_PATH, TOKEN_PATH, 'application/x-www-form-urlencoded', new URLSearchParams({ grant_type: 'authorization_code', code: 'doctor' }).toString(), 400);
      if (got && got.error !== 'invalid_grant') problems.add(`${TOKEN_PATH}: ${String(JSON.stringify(got.error)).slice(0, 100)}, not "invalid_grant"`);
      return [...problems];
    },
    `knows ${redirects.map((r) => r.id).join(', ')}`,
    () => (unknown.length > 0 && !inFront ? FIX_LIST : FIX_FRONT),
  );

  const url = new URL(base);
  const lookup = await deps.runner.run('getent', ['ahostsv4', url.hostname]);
  const addresses = [...new Set(lookup.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((a) => /^\d+(\.\d+){3}$/.test(a)))];
  const inside = addresses.filter((a) => NOT_PUBLIC.check(a, 'ipv4'));
  const missing = [...(addresses.length === 0 ? [`no IPv4 address for ${url.hostname}`] : []), ...(url.protocol === 'https:' && url.port !== '' ? [`port ${url.port}, not 443`] : []), ...(inside.length === 0 ? [] : [`${url.hostname} is ${inside.join(', ')} here, which is no public address`])];
  if (missing.length > 0)
    add(
      'assistants-network',
      'warn',
      `${missing.join('; ')}: assistants' servers cannot reach it`,
      `a public A record for ${url.hostname} (proxied is fine), and public_url without a port${inside.length > 0 ? `; if only this host resolves the name so (/etc/hosts), the checks above did not go through the public address: remove that entry and run doctor again` : ''}`,
    );
  else add('assistants-network', 'pass', addresses.join(', '));

  if (!folder) add('assistants-dir', 'pass', 'no connection yet');
  else {
    const owner = await deps.fileInfo(config.dataDir);
    const mode = (folder.mode & 0o777).toString(8).padStart(4, '0');
    const bad = folder.isSymlink ? `${dir} is a symbolic link` : folder.isDir !== true ? `${dir} is not a folder` : owner && owner.uid !== folder.uid ? `${dir} belongs to uid ${folder.uid}, data_dir to uid ${owner.uid}` : (folder.mode & 0o077) !== 0 ? `${dir}: mode ${mode}, others can read it` : null;
    if (bad) add('assistants-dir', 'fail', bad, `${dir} must be a folder of data_dir's owner: chown and chmod 0700; the gateway makes it when it is missing`);
    else add('assistants-dir', 'pass', connections === 0 ? 'no connection yet' : count);
  }
  return { findings, facts: { clients: [...config.assistants.clients], extra: config.assistants.extra.length, connections } };
}
