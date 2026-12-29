/**
 * `halugraph-cloud cdkeys …` (spec §13.3 Sign-up with a CD-Key), run by the operator on the host:
 *
 *   halugraph-cloud cdkeys create --count <1–500> --note <text> --out <file> [--expires YYYY-MM-DD]
 *                                                 a batch of new keys (named after the note: friends-1), written to a new
 *                                                 file that only root can read; the last day is a UTC day, through its end
 *   halugraph-cloud cdkeys list [<batch>] [--json]  the batches with their counts; with a batch, each key's number,
 *                                                 state, login and time; `--json` also the accounts and the room
 *                                                 (what `doctor` and `acl passwd` read, `access.ts` `SignupFacts`)
 *   halugraph-cloud cdkeys revoke <batch> [--key <n>]…  end the batch's unused keys, or the ones named
 *
 * A key is named by its batch and number, `friends-1 #17`. Its characters are written once, to `--out`, and never printed:
 * there is no way to read them again.
 *
 * **create**: as root, `--out` is made (`O_CREAT | O_EXCL | O_NOFOLLOW`, 0600) and its folder synced; then root is dropped for
 * good, and everything else happens as the data folder's owner through the open file: the keys are written and synced, the
 * host-audit record is made, and only then are the hashes stored. When a step fails, the file is emptied and the command
 * says so. A host that dies in between leaves a file with keys that do not work, never working keys without their file.
 *
 * **list** and **revoke** read acl.yaml as root (`list`), drop root, and only then open the accounts file. A file that cannot be
 * used is an error that names it; `list --json` answers with `problem` and empty lists. **revoke** goes on when the audit
 * record cannot be written (closing access is never refused), and says so.
 *
 * Exit codes: 0 ok, 1 failure, 2 usage.
 */
import { constants as FS } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { formatCdKey } from '../../shared/cdKey';
import { isUtcDay } from '../../shared/halugraphAi';
import type { Clock, CloudConfig } from '../contracts';
import { readAccess, type SignupFacts } from './access';
import { readAclFile } from './acl';
import { allocatedBytes, everyProfile, storeBudgetBytes } from './allocation';
import { dropToDataOwner, errCode, ownerOf, processPrivileges, type PrivilegeOps } from './files';
import { beginHostAudit, type HostAuditTicket } from './hostAudit';
import {
  addBatch,
  countKeys,
  emptySignup,
  findKey,
  hashCdKey,
  isNote,
  keyState,
  newCdKey,
  nextBatchId,
  readSignup,
  revokeKeys,
  SIGNUP_BATCH_MAX,
  SIGNUP_NOTE_MAX,
  updateSignup,
  type SignupBatch,
  type SignupStoreOptions,
} from './signupStore';
import { createUserStore } from './users';

const DEFAULT_CONFIG = '/etc/halugraph/cloud.yaml';

const HELP =
  'usage: halugraph-cloud cdkeys create --count <1-500> --note <text> --out <file> [--expires YYYY-MM-DD] [--config <cloud.yaml>]\n' +
  '       halugraph-cloud cdkeys list [<batch>] [--json] [--config <cloud.yaml>]\n' +
  '       halugraph-cloud cdkeys revoke <batch> [--key <n>]... [--config <cloud.yaml>]\n';

export interface CdkeysIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  clock?: Clock;
  loadConfig?: (file: string) => Promise<CloudConfig>;
  /** The process calls of the privilege drop (default: the process's; null: never drop). */
  privileges?: PrivilegeOps | null;
  /** Tests: a failure at a step of the store's write. */
  faults?: SignupStoreOptions['faults'];
}

type Parsed =
  | { cmd: 'help' }
  | { cmd: 'create'; config: string; count: number; note: string; out: string; expires: string | null }
  | { cmd: 'list'; config: string; batch: string | null; json: boolean }
  | { cmd: 'revoke'; config: string; batch: string; keys: number[] | null };

/** The arguments → the command, or what is wrong with them. */
export function parseCdkeysArgs(argv: readonly string[]): Parsed | string {
  const args = argv[0] === 'cdkeys' ? argv.slice(1) : [...argv];
  const rest: string[] = [];
  const values = new Map<string, string[]>();
  let json = false;
  const takes = ['--config', '--count', '--note', '--out', '--expires', '--key'];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    if (a === '-h' || a === '--help') return { cmd: 'help' };
    if (a === '--json') json = true;
    else if (takes.includes(name)) {
      const v = name === a ? args[++i] : a.slice(eq + 1);
      if (v === undefined) return `${name} needs a value`;
      values.set(name, [...(values.get(name) ?? []), v]);
    } else if (a.startsWith('-')) return `unknown option ${name}`;
    else rest.push(a);
  }
  for (const [name, v] of values) if (v.length > 1 && name !== '--key') return `${name} is given twice`;
  const one = (name: string) => values.get(name)?.[0] ?? null;
  const only = (...allowed: string[]) => [...values.keys()].every((k) => k === '--config' || allowed.includes(k)) && (!json || allowed.includes('--json'));
  const config = one('--config') ?? DEFAULT_CONFIG;
  const [cmd, ...names] = rest;
  if (cmd === 'create') {
    if (names.length > 0 || !only('--count', '--note', '--out', '--expires')) return 'cdkeys create takes --count, --note, --out and --expires';
    const count = one('--count');
    const note = one('--note')?.trim() ?? null;
    const out = one('--out');
    const expires = one('--expires');
    if (count === null || !/^[1-9][0-9]{0,3}$/.test(count) || Number(count) > SIGNUP_BATCH_MAX) return `--count wants a number from 1 to ${SIGNUP_BATCH_MAX}`;
    if (!isNote(note)) return `--note wants a text of 1 to ${SIGNUP_NOTE_MAX} characters on one line (whom the keys are for)`;
    if (out === null || out === '') return '--out wants the file the keys are written to';
    if (expires !== null && !isUtcDay(expires)) return '--expires wants a day, YYYY-MM-DD';
    return { cmd, config, count: Number(count), note, out, expires };
  }
  if (cmd === 'list') {
    if (names.length > 1 || !only('--json')) return 'cdkeys list takes one batch and --json';
    return { cmd, config, batch: names[0] ?? null, json };
  }
  if (cmd === 'revoke') {
    if (names.length !== 1 || !only('--key')) return 'cdkeys revoke takes one batch and --key';
    const keys = values.get('--key') ?? null;
    if (keys?.some((k) => !/^[1-9][0-9]{0,3}$/.test(k))) return '--key wants the number of a key (as cdkeys list <batch> shows it)';
    return { cmd, config, batch: names[0], keys: keys === null ? null : [...new Set(keys.map(Number))] };
  }
  return cmd === undefined ? 'missing cdkeys command' : 'unknown cdkeys command';
}

const pad = (s: string, n: number) => (s.length >= n ? `${s} ` : s + ' '.repeat(n - s.length));
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export async function runCdkeysCli(argv: readonly string[], io: CdkeysIo = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) }): Promise<number> {
  const p = parseCdkeysArgs(argv);
  if (typeof p === 'string') {
    io.stderr(`halugraph-cloud: ${p}\n${HELP}`);
    return 2;
  }
  if (p.cmd === 'help') {
    io.stdout(HELP);
    return 0;
  }
  try {
    const config = await (io.loadConfig ?? (async (f: string) => (await import('../config')).loadCloudConfig(f)))(p.config);
    if (p.cmd === 'create') return await create(io, config, p);
    if (p.cmd === 'list') return await listKeys(io, config, p);
    return await revoke(io, config, p);
  } catch (e) {
    io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
    return 1;
  }
}

const clockOf = (io: CdkeysIo): Clock => io.clock ?? { now: () => Date.now() };

/** Become the data folder's owner for good. → how the accounts file is written from now on. */
async function dropped(io: CdkeysIo, config: CloudConfig): Promise<SignupStoreOptions> {
  await dropToDataOwner(config.dataDir, io.privileges === undefined ? processPrivileges : io.privileges);
  return { dataDir: config.dataDir, owner: await ownerOf(config.dataDir), ...(io.faults ? { faults: io.faults } : {}) };
}

/** The text of the keys' file. */
export function keysFileText(o: { publicUrl: string; batch: string; made: string; expires: string | null; keys: readonly string[] }): string {
  const width = Math.max(3, String(o.keys.length).length);
  return [
    `# ${new URL(o.publicUrl).host}: ${plural(o.keys.length, 'CD-Key')}, batch ${o.batch}, made ${o.made}. Each key makes one account.`,
    `# Sign up at ${o.publicUrl}/_/signup - whoever has a key can use it, so give each person one line.`,
    ...(o.expires === null ? [] : [`# The keys can be used through ${o.expires} (UTC).`]),
    ...o.keys.map((k, i) => `${String(i + 1).padStart(width, '0')}  ${formatCdKey(k)}`),
    '',
  ].join('\n');
}

async function create(io: CdkeysIo, config: CloudConfig, p: Parsed & { cmd: 'create' }): Promise<number> {
  const now = clockOf(io).now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (!config.signup) throw new Error(`${p.config} has no signup: block (or auth is not password), so nobody could use a CD-Key; add it and restart the gateway first`);
  if (p.expires !== null && p.expires < today) throw new Error(`--expires ${p.expires} is in the past`);
  // 1. as root: the file, new, and its name on disk
  const file = path.resolve(p.out);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  } catch (e) {
    const code = errCode(e);
    throw new Error(code === 'EEXIST' || code === 'ELOOP' ? `${file} exists already; nothing was changed (name a new file)` : `${file} cannot be made (${code ?? (e as Error).message})`);
  }
  let ticket: HostAuditTicket | null = null;
  try {
    await fh.chmod(0o600);
    const dir = await fsp.open(path.dirname(file), FS.O_RDONLY);
    await dir.sync().finally(() => dir.close());
    // 2. root is gone; the keys go through the open file
    const store = await dropped(io, config);
    const cur = await readSignup(config.dataDir);
    if (!cur.ok) throw new Error(cur.error);
    const batch = nextBatchId(cur.data, p.note);
    const keys = new Set<string>();
    while (keys.size < p.count) {
      const key = newCdKey();
      if (!findKey(cur.data, hashCdKey(key))) keys.add(key);
    }
    const hashes = [...keys].map(hashCdKey);
    await fh.writeFile(keysFileText({ publicUrl: config.publicUrl, batch, made: today, expires: p.expires, keys: [...keys] }));
    await fh.sync();
    // 3. the record, then the hashes: from here on the keys work
    ticket = await beginHostAudit(config.dataDir, { event: 'cdkeys-created', target: `batch ${batch}` }, clockOf(io), store.owner);
    try {
      await updateSignup(store, (draft) => {
        if (nextBatchId(draft, p.note) !== batch) throw new Error(`another batch ${batch} was made at the same moment; run the command again`);
        addBatch(draft, { id: batch, note: p.note, createdAt: new Date(now).toISOString(), ...(p.expires === null ? {} : { expiresAt: `${p.expires}T23:59:59.999Z` }), hashes });
      });
    } catch (e) {
      // a failure after the rename changed nothing: the keys are stored, so their file must stay
      const after = await readSignup(config.dataDir);
      if (!after.ok || !findKey(after.data, hashes[0])) throw e;
    }
    await ticket.finish({ result: 'ok', reason: plural(p.count, 'key') }).catch((e: Error) => io.stderr(`halugraph-cloud: the audit record ${ticket!.file} could not be completed (${e.message}); the gateway audits it as "outcome unknown"\n`));
    io.stdout(`${plural(p.count, 'CD-Key')} (batch ${batch}) written to ${file}. They are not shown again.\n`);
    if (!config.signup.open) io.stdout('note: sign-up is closed (signup.open: false): the keys can be used once it is open.\n');
    return 0;
  } catch (e) {
    const emptied = await fh
      .truncate(0)
      .then(() => fh.sync())
      .then(
        () => true,
        () => false,
      );
    await ticket?.finish({ result: 'failed', reason: (e as Error).message }).catch(() => undefined);
    io.stderr(`halugraph-cloud: ${(e as Error).message}\nhalugraph-cloud: no keys were made; delete ${file}${emptied ? '' : ' (it could not be emptied, but its keys do not work)'}\n`);
    return 1;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function listKeys(io: CdkeysIo, config: CloudConfig, p: Parsed & { cmd: 'list' }): Promise<number> {
  const now = clockOf(io).now();
  const aclFile = await readAclFile(config.aclPath, config.insecureDev, config.auth ?? 'github');
  const store = await dropped(io, config);
  const access = await readAccess(config, aclFile);
  if (access.problem !== undefined && !p.json) {
    io.stderr(`halugraph-cloud: ${access.problem}\n`);
    return 1;
  }
  const data = access.data ?? emptySignup();
  const batches = p.batch === null ? data.batches : data.batches.filter((b) => b.id === p.batch);
  if (p.batch !== null && batches.length === 0 && access.problem === undefined) {
    io.stderr(`halugraph-cloud: there is no batch ${p.batch} (see halugraph-cloud cdkeys list)\n`);
    return 1;
  }
  if (p.json) {
    const profiles = await everyProfile(createUserStore({ dataDir: config.dataDir, clock: clockOf(io), owner: store.owner, log: () => undefined }));
    const have = new Set(profiles.map((x) => x.login.toLowerCase()));
    const facts: SignupFacts & { batches: (SignupFacts['batches'][number] & { keys: unknown[] })[] } = {
      open: config.signup?.open ?? false,
      ...(access.problem === undefined ? {} : { problem: access.problem }),
      batches: batches.map((b) => ({ ...batchFacts(b, now), keys: b.keys.map((k) => ({ n: k.n, state: keyState(b, k, now), ...(k.used ? { login: k.used.login, usedAt: k.used.at } : {}) })) })),
      accounts: data.accounts.map((a) => ({ login: a.login, state: a.blockedAt === undefined ? 'active' : 'blocked', profile: have.has(a.login) })),
      deleted: data.deleted.map((d) => d.login),
      capacity: {
        allocatedBytes: allocatedBytes(config, access.load.ok ? access.load.acl : null, profiles, access.view),
        budgetBytes: storeBudgetBytes(config),
        unusedKeys: countKeys(data, now).unused,
      },
    };
    io.stdout(`${JSON.stringify(facts, null, 2)}\n`);
    return 0;
  }
  if (p.batch !== null) {
    const b = batches[0];
    io.stdout(`${summary(b, now)}\n${pad('#', 6)}${pad('state', 10)}${pad('login', 32)}when\n`);
    for (const k of b.keys) {
      const state = keyState(b, k, now);
      const when = state === 'used' ? k.used!.at : state === 'revoked' ? k.revokedAt! : state === 'expired' ? b.expiresAt! : '';
      io.stdout(`${`${pad(String(k.n), 6)}${pad(state, 10)}${pad(k.used?.login ?? '', 32)}${when}`.trimEnd()}\n`);
    }
    return 0;
  }
  if (batches.length === 0) io.stdout('no CD-Keys yet (halugraph-cloud cdkeys create makes some)\n');
  for (const b of batches) io.stdout(`${summary(b, now)}\n`);
  return 0;
}

function batchFacts(b: SignupBatch, now: number): SignupFacts['batches'][number] {
  return { id: b.id, note: b.note, createdAt: b.createdAt, ...(b.expiresAt === undefined ? {} : { expiresAt: b.expiresAt }), ...countKeys({ ...emptySignup(), batches: [b] }, now) };
}

function summary(b: SignupBatch, now: number): string {
  const n = countKeys({ ...emptySignup(), batches: [b] }, now);
  const last = b.expiresAt === undefined ? '' : `, usable through ${b.expiresAt.slice(0, 10)} (UTC)`;
  return `${b.id} (${b.note}): ${plural(b.keys.length, 'key')}, made ${b.createdAt.slice(0, 10)}${last}: ${n.unused} unused, ${n.used} used, ${n.revoked} revoked, ${n.expired} expired`;
}

async function revoke(io: CdkeysIo, config: CloudConfig, p: Parsed & { cmd: 'revoke' }): Promise<number> {
  const clock = clockOf(io);
  const store = await dropped(io, config);
  const cur = await readSignup(config.dataDir);
  if (!cur.ok) throw new Error(cur.error);
  const batch = cur.data.batches.find((b) => b.id === p.batch);
  if (!batch) throw new Error(`there is no batch ${p.batch} (see halugraph-cloud cdkeys list)`);
  const unknown = (p.keys ?? []).filter((n) => !batch.keys.some((k) => k.n === n));
  if (unknown.length > 0) throw new Error(`${batch.id} has no key ${unknown.map((n) => `#${n}`).join(', ')}; nothing was revoked`);
  const target = `batch ${batch.id}${p.keys === null ? '' : ` ${p.keys.map((n) => `#${n}`).join(' ')}`}`;
  const ticket = await beginHostAudit(config.dataDir, { event: 'cdkeys-revoked', target }, clock, store.owner).catch((e: Error) => {
    io.stderr(`halugraph-cloud: warning: not recorded in the audit log: cdkeys-revoked ${target} (${e.message}); the keys are revoked all the same\n`);
    return null;
  });
  let done: { revoked: number; used: number[] };
  try {
    done = await updateSignup(store, (draft) => revokeKeys(draft, batch, p.keys, new Date(clock.now()).toISOString()));
  } catch (e) {
    await ticket?.finish({ result: 'failed', reason: (e as Error).message }).catch(() => undefined);
    throw e;
  }
  await ticket?.finish({ result: 'ok', reason: plural(done.revoked, 'key') }).catch(() => undefined);
  io.stdout(`revoked ${plural(done.revoked, 'unused key')} of ${batch.id}: nobody can sign up with ${done.revoked === 1 ? 'it' : 'them'} from now on.\n`);
  if (done.used.length > 0)
    io.stdout(`${plural(done.used.length, 'key')} had been used: ${done.used.length === 1 ? 'that account is' : 'those accounts are'} not touched (halugraph-cloud cdkeys list ${batch.id} names them; halugraph-cloud users revoke <login> blocks one).\n`);
  return 0;
}
