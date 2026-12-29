/**
 * Who may sign in, as the host commands see it (spec §13.3 Sign-up with a CD-Key): acl.yaml together with the accounts made with a
 * CD-Key — the same merge as the gateway's (`acl.ts` `withAccounts`), so `users list | retire`, `sites pin`, `cdkeys list` and
 * `doctor` never take a signed-up person for a stranger.
 *
 * * `readAccess(config, aclFile)`: the merged view. acl.yaml is read earlier, as root (`readAclFile`); this function opens
 *   the accounts file and is called **after** the privilege drop (`dropToDataOwner`), never as root.
 * * `signupFacts(configFile)`: for the two commands that stay root (`acl passwd`, `doctor`). It runs this release's own
 *   `halugraph-cloud cdkeys list --json` as a child, which drops root before it opens the file, and checks the shape and
 *   every login of the answer before anyone uses or prints it. The answer holds no key and no hash.
 */
import { spawn } from 'node:child_process';
import { LOGIN_RE } from '../../shared/cloudNames';
import type { AclDecision, AclLoad, CloudConfig, GithubIdentity, SignupView } from '../contracts';
import { cloudCommand, type CloudCommand } from '../entry';
import { decideAcl, parseAcl, withAccounts, type readAclFile } from './acl';
import { cleanText } from './files';
import { isPasswordUserId } from './passwords';
import { isBatchId, isNote, readSignup, viewOf, type SignupData } from './signupStore';

export type AclFileRead = Awaited<ReturnType<typeof readAclFile>>;

export interface Access {
  /** acl.yaml with the accounts merged in; not ok: what is wrong with acl.yaml. */
  load: AclLoad;
  /** The accounts file's data (also without `signup:` in cloud.yaml); null when it cannot be used. */
  data: SignupData | null;
  /** As the store budget counts it (`allocatedBytes`). */
  view: SignupView | null;
  /** Why the accounts file cannot be used (names the file). */
  problem?: string;
  /** The decision; null when it cannot tell: acl.yaml is not valid, or the accounts cannot be read and may be what decides. */
  decide(who: GithubIdentity): AclDecision | null;
}

export async function readAccess(config: CloudConfig, aclFile: AclFileRead): Promise<Access> {
  const load = parseLoad(config, aclFile);
  const read = await readSignup(config.dataDir);
  const data = read.ok ? read.data : null;
  const problem = read.ok ? undefined : read.error;
  const merged = withAccounts(load, config.signup, data ? { revision: data.revision, view: viewOf(data) } : null, problem);
  return {
    load: merged,
    data,
    view: data ? { file: load.ok ? load.acl : null, ...viewOf(data) } : null,
    ...(problem === undefined ? {} : { problem }),
    decide(who) {
      if (!merged.ok) return null;
      const lower = who.login.toLowerCase();
      if (merged.accountsUnknown && isPasswordUserId(who.id) && !merged.acl.users.some((e) => e.login?.toLowerCase() === lower && e.password !== undefined)) return null;
      return decideAcl(merged.acl, who, config);
    },
  };
}

function parseLoad(config: CloudConfig, file: AclFileRead): AclLoad {
  if (!file.ok) return { ok: false, error: file.error, loadedAt: 0 };
  const parsed = parseAcl(new TextDecoder('utf-8').decode(file.bytes), config.limitsMax, config.auth ?? 'github');
  return parsed.ok ? { ok: true, acl: parsed.acl, sha256: '', loadedAt: 0 } : { ok: false, error: parsed.error, loadedAt: 0 };
}

// ------------------------------------------------------------------------------------------------ the child, for root

/** `cdkeys list --json` (spec §13.3): what `doctor` and `acl passwd` know of the accounts file. */
export interface SignupFacts {
  open: boolean;
  /** Why the accounts file cannot be used; the lists are then empty. */
  problem?: string;
  batches: { id: string; note: string; createdAt: string; expiresAt?: string; unused: number; used: number; revoked: number; expired: number }[];
  accounts: { login: string; state: 'active' | 'blocked'; profile: boolean }[];
  deleted: string[];
  capacity: { allocatedBytes: number; budgetBytes: number; unusedKeys: number };
}

export const SIGNUP_FACTS_TIMEOUT_MS = 15_000;
export const SIGNUP_FACTS_MAX_BYTES = 8 * 1024 * 1024;

export type SignupFactsResult = { ok: true; facts: SignupFacts } | { ok: false; error: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isLogin = (v: unknown): v is string => typeof v === 'string' && LOGIN_RE.test(v);
const isTime = (v: unknown): v is string => typeof v === 'string' && /^[0-9T:.Z-]{10,30}$/.test(v);

/** The child's answer as `SignupFacts`, or null when any part of it is not what it must be. */
export function parseSignupFacts(text: string): SignupFacts | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(raw) || typeof raw.open !== 'boolean' || !Array.isArray(raw.batches) || !Array.isArray(raw.accounts) || !Array.isArray(raw.deleted) || !isObj(raw.capacity)) return null;
  if (raw.problem !== undefined && typeof raw.problem !== 'string') return null;
  const { allocatedBytes, budgetBytes, unusedKeys } = raw.capacity;
  if (!isCount(allocatedBytes) || !isCount(budgetBytes) || !isCount(unusedKeys)) return null;
  const batches: SignupFacts['batches'] = [];
  for (const b of raw.batches) {
    if (!isObj(b) || !isBatchId(b.id) || !isNote(b.note) || !isTime(b.createdAt) || (b.expiresAt !== undefined && !isTime(b.expiresAt))) return null;
    if (!isCount(b.unused) || !isCount(b.used) || !isCount(b.revoked) || !isCount(b.expired)) return null;
    batches.push({ id: b.id, note: b.note, createdAt: b.createdAt, ...(b.expiresAt === undefined ? {} : { expiresAt: b.expiresAt }), unused: b.unused, used: b.used, revoked: b.revoked, expired: b.expired });
  }
  const accounts: SignupFacts['accounts'] = [];
  for (const a of raw.accounts) {
    if (!isObj(a) || !isLogin(a.login) || (a.state !== 'active' && a.state !== 'blocked') || typeof a.profile !== 'boolean') return null;
    accounts.push({ login: a.login, state: a.state, profile: a.profile });
  }
  if (!raw.deleted.every(isLogin)) return null;
  return {
    open: raw.open,
    ...(raw.problem === undefined ? {} : { problem: cleanText(raw.problem, 500) ?? 'unknown problem' }),
    batches,
    accounts,
    deleted: raw.deleted,
    capacity: { allocatedBytes, budgetBytes, unusedKeys },
  };
}

export interface SignupFactsOptions {
  /** Tests: the command to run (default: this release's `cdkeys list --json --config <file>`). */
  command?: (args: string[]) => CloudCommand;
  timeoutMs?: number;
}

/**
 * Ask a child for the accounts' facts (see the module header): `process.execPath`, no shell, no stdin, 15 s, at most 8 MiB.
 * Never throws; a child that fails, takes too long or answers something else is `ok: false` with the reason.
 */
export function signupFacts(configFile: string, o: SignupFactsOptions = {}): Promise<SignupFactsResult> {
  const c = (o.command ?? cloudCommand)(['cdkeys', 'list', '--json', '--config', configFile]);
  const what = 'halugraph-cloud cdkeys list';
  return new Promise((resolve) => {
    let done = false;
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    const finish = (r: SignupFactsResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(c.command, c.args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, env: { ...process.env, ...c.env } });
    const kill = (error: string) => {
      child.kill('SIGKILL');
      finish({ ok: false, error });
    };
    const timer = setTimeout(() => kill(`${what} did not answer in time`), o.timeoutMs ?? SIGNUP_FACTS_TIMEOUT_MS);
    child.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size > SIGNUP_FACTS_MAX_BYTES) kill(`${what} answered more than 8 MiB`);
      else chunks.push(b);
    });
    child.stderr.on('data', (b: Buffer) => {
      if (stderr.length < 4096) stderr += b.toString('utf8');
    });
    child.on('error', (e) => finish({ ok: false, error: `${what} could not be started (${e.message})` }));
    child.on('close', (code, signal) => {
      if (code !== 0) return finish({ ok: false, error: `${what} failed (${signal ?? `exit ${code}`})${stderr.trim() === '' ? '' : `: ${cleanText(stderr.trim().replace(/\s+/g, ' '), 300)}`}` });
      const facts = parseSignupFacts(Buffer.concat(chunks).toString('utf8'));
      finish(facts ? { ok: true, facts } : { ok: false, error: `${what} gave an answer that is not what it should be` });
    });
  });
}
