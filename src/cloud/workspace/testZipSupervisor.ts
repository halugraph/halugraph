/**
 * *(M7, zip)* Test-only: a supervisor in a temp home with the **real** codec (`src/cloud/zip/`), driven through its
 * client as the gateway drives it — `zip` (the download stream), `saveUpload` and `createFromZip` — for the round trip
 * (`zipRoundTrip.test.ts`) and the fixture catalogue (`zipFixtures.test.ts`). Never imported by product code.
 *
 * `startZipWorld(extra)` makes the temp folder (`fs.mkdtemp(os.tmpdir())`), a home with `~/projects` and a
 * `.gitconfig`, the fake project server, and the supervisor on an ephemeral port; `close()` stops it and removes the
 * folder. Linux only, like all of `src/cloud`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { removeTree } from '../../server/testSpawn';
import type { SupervisorClient } from '../contracts';
import { createSupervisorClient } from './client';
import { WORKSPACE_KEY_HEADER } from './protocol';
import { BUNDLE_TMP_DIR, startSupervisor, type RunningSupervisor, type SupervisorOptions } from './supervisor';
import { writeFakeProjectServer } from './testFakes';

export const ZIP_WORLD_KEY = 'w'.repeat(43);

export interface ZipAnswer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface ZipWorld {
  dir: string;
  home: string;
  projects: string;
  /** `~/.halugraph-tmp` (uploads, scratch folders). */
  tmp: string;
  sup: RunningSupervisor;
  client: SupervisorClient;
  logs: string[];
  /** The workspace's environment (HOME = the temp home, its `.gitconfig` only). */
  env(): NodeJS.ProcessEnv;
  git(cwd: string, ...args: string[]): string;
  call(method: string, urlPath: string, o?: { json?: unknown; body?: Buffer | string; headers?: Record<string, string> }): Promise<ZipAnswer>;
  /** The whole `.zip` of `slug` through the client (rejects when the stream fails). */
  download(slug: string, o: { history: boolean; folder: string }): Promise<Buffer>;
  /** Upload `bytes` and make `slug` from them through the client. */
  create(bytes: Buffer, r: { slug: string; file: string; name?: string; description?: string }): ReturnType<NonNullable<SupervisorClient['createFromZip']>>;
  /** Sorted names in `~/projects` and `~/.halugraph-tmp` (what an import may leave behind). */
  leftovers(): Promise<{ projects: string[]; tmp: string[] }>;
  close(): Promise<void>;
}

export async function startZipWorld(extra: Partial<SupervisorOptions> = {}): Promise<ZipWorld> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip world-')));
  const home = path.join(dir, 'home');
  const projects = path.join(home, 'projects');
  await fsp.mkdir(projects, { recursive: true });
  await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n');
  const env = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, HOME: home, HALUGRAPH_HOME: path.join(dir, 'hlg-home'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir };
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[k];
    return e;
  };
  const logs: string[] = [];
  const sup = await startSupervisor({
    home,
    host: '127.0.0.1',
    port: 0,
    key: ZIP_WORLD_KEY,
    log: (l) => logs.push(l),
    identity: { id: 42, login: 'artist', name: 'An Artist' },
    env: env(),
    command: await writeFakeProjectServer(dir),
    stopGraceMs: 1500,
    ...extra,
  });
  const client = createSupervisorClient({ host: '127.0.0.1', port: sup.port, key: ZIP_WORLD_KEY });
  const tmp = path.join(home, BUNDLE_TMP_DIR);
  const call: ZipWorld['call'] = (method, urlPath, o = {}) =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = { [WORKSPACE_KEY_HEADER]: ZIP_WORLD_KEY, ...(o.headers ?? {}) };
      let payload: Buffer | undefined;
      if (o.json !== undefined) {
        payload = Buffer.from(JSON.stringify(o.json));
        headers['content-type'] = 'application/json';
      } else if (o.body !== undefined) payload = Buffer.from(o.body);
      if (payload) headers['content-length'] = String(payload.length);
      const req = http.request({ host: '127.0.0.1', port: sup.port, method, path: urlPath, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          let json: unknown = null;
          try {
            json = JSON.parse(body.toString('utf8'));
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(payload);
    });
  const world: ZipWorld = {
    dir,
    home,
    projects,
    tmp,
    sup,
    client,
    logs,
    env,
    git: (cwd, ...args) => execFileSync('git', args, { cwd, env: env(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, ''),
    call,
    async download(slug, o) {
      const chunks: Buffer[] = [];
      for await (const c of await client.zip!(slug, o, new AbortController().signal)) chunks.push(c as Buffer);
      return Buffer.concat(chunks);
    },
    async create(bytes, r) {
      const up = await client.saveUpload!(Readable.from([bytes]), bytes.length, new AbortController().signal);
      return client.createFromZip!({ ...r, upload: up.upload });
    },
    async leftovers() {
      const list = async (d: string): Promise<string[]> => (await fsp.readdir(d).catch(() => [] as string[])).sort();
      return { projects: await list(projects), tmp: await list(tmp) };
    },
    async close() {
      await sup.close();
      await removeTree(dir);
    },
  };
  return world;
}
