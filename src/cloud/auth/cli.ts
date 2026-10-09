/**
 * Host commands of the identity area (spec §13.1, §13.3, §13.10), run by the operator on the host:
 *
 *   halugraph-cloud acl check [file] [--json]    the kind (auth: github | password), the parsed list (never a hash),
 *                                                 or the error with line:column (exit 1)
 *   halugraph-cloud acl passwd <login> [--role admin|user] [--file <acl.yaml>]
 *                                                 auth: password: add the user or set the password (asked twice
 *                                                 without echo on a terminal, else one line of stdin, said on
 *                                                 stderr; ≥ 8 characters); keeps the file's comments, owner and
 *                                                 mode (never wider than 0640: said when tightened); atomic
 *   halugraph-cloud acl hash                     print a hash of a password read the same way (no cloud.yaml needed)
 *   halugraph-cloud users list [--json]          profiles: id, login, number, ACL standing
 *   halugraph-cloud users revoke <login>         end sessions + stop the workspace within 15 s; logins stay refused
 *                                                 until their own ACL entry changes — never by an edit of another
 *                                                 entry (works while the ACL is invalid)
 *   halugraph-cloud users revoke --id <n>        the same by GitHub id (a profile that cannot be read)
 *   halugraph-cloud users rebind <login> [--yes] release a login bound to another GitHub id (cloud-login-rebound);
 *                                                 *(spec §13.13)* the host <login>.<publish_domain> goes with the
 *                                                 login: it prints the old holder's published sites and refuses
 *                                                 without --yes when there are any (or when it cannot tell)
 *   halugraph-cloud users retire <login>         wsd's `retire`: stop the workspace, move the image to retired/
 *                                                 (docker backend only; refused while the user may still sign in);
 *                                                 *(spec §13.13)* then unpublishes every site of the user (reason
 *                                                 retired, a `site-unpublished` host-audit record each; a failed
 *                                                 record or a damaged site store is a warning: their sites are
 *                                                 not served anyway, the ACL denies them)
 *   halugraph-cloud audit verify [--key-file f]  check the audit chain
 *
 * Every command takes `--config <cloud.yaml>` (default /etc/halugraph/cloud.yaml). `acl check <file>` checks a draft
 * (the schema only; owner and mode are checked for the installed file). The ACL's kind follows `auth:` of cloud.yaml
 * (spec §13.3). `acl passwd` never edits an ACL that is invalid now (or of the other kind), never the installed ACL
 * of `auth: github` (`--file` edits a draft), and asks for the password only once the edit is known to work; a file
 * changed meanwhile is not overwritten. A missing file is created 0640 with cloud.yaml's owner. The password and its
 * hash are never printed by `passwd` (only `acl hash` prints the hash). The CLI never touches sessions or the audit
 * log: it leaves markers that the running gateway applies (`revoke.ts`) and audit records it writes into the log
 * (`hostAudit.ts`). `users retire` writes its record before it asks wsd (no record → no retire) and the outcome
 * after; it talks to wsd's host-only socket `admin.sock` next to `docker.wsd_socket` (spec §13.1), never the
 * gateway's `wsd.sock`. Exit codes: 0 ok, 1 failure, 2 usage.
 *
 * **Privileges (D6).** Run as root, `users` and `audit` first read what needs root — the ACL, the session key, a
 * connection to wsd's root-only admin socket — then drop to the data folder's owner for good (`dropToDataOwner`:
 * setgroups, setgid, setuid) before they touch data_dir, so a link the gateway user planted there is followed only
 * with the gateway user's rights. Files it writes are then the owner's.
 */
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { normalizeLogin } from '../../shared/cloudNames';
import { FEATURED_WRITE_WARNING } from '../../shared/featured';
import type { CloudRole } from '../../shared/cloudApi';
import type { AclEntry, Clock, CloudConfig, FeaturedOut, GatewaySecrets, UserProfile, WsdApi } from '../contracts';
import { readLine } from '../job/protocol';
import { adminSocketPath, isWsdErrorCode, MAX_RESPONSE_LINE_BYTES, WsdError } from '../wsd/protocol';
import { aclEntryFingerprint, decideAcl, entryLogin, parseAcl, readAclFile, revocationStands, type AclParse } from './acl';
import { aclFileKey, setAclPassword, writeAclKeeping } from './aclPasswd';
import { createAuditLog } from './audit';
import { dropToDataOwner, errCode, ownerOf, processPrivileges, type Owner, type PrivilegeOps } from './files';
import { processSecretInput, readNewPassword, type SecretInput } from './passwordInput';
import { formatPasswordHash, hashPassword } from './passwords';
import { beginHostAudit, type HostAuditEvent, type HostAuditTicket } from './hostAudit';
import { requestRevocation, readRevocation, standingOf } from './revoke';
import { createUserStore, ProfileError } from './users';

export const DEFAULT_CONFIG = '/etc/halugraph/cloud.yaml';

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env?: Record<string, string | undefined>;
  clock?: Clock;
  loadConfig?: (file: string) => Promise<CloudConfig>;
  loadSecrets?: (config: CloudConfig, env: Record<string, string | undefined>) => Promise<GatewaySecrets>;
  /** wsd for `users retire`, opened before the privilege drop (default: a connection to `wsdAdminSocket(config)`). */
  wsd?: (config: CloudConfig) => Promise<WsdApi>;
  /** The process calls of the privilege drop (default: the process's; null: never drop). */
  privileges?: PrivilegeOps | null;
  /** Where `acl passwd` / `acl hash` read the password (default: the process's stdin, prompts on stderr). */
  secrets?: SecretInput;
}

const systemClock: Clock = { now: () => Date.now() };

function defaultIo(): CliIo {
  return { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s), env: process.env };
}

interface Parsed {
  positional: string[];
  config: string;
  json: boolean;
  help: boolean;
  keyFile?: string;
  id?: string;
  /** acl passwd */
  role?: string;
  file?: string;
  /** users rebind: go on although the login's host has published sites (spec §13.13) */
  yes?: boolean;
  bad?: string;
}

function parseArgs(argv: readonly string[], command: string): Parsed {
  const args = argv[0] === command ? argv.slice(1) : [...argv];
  const p: Parsed = { positional: [], config: DEFAULT_CONFIG, json: false, help: false };
  const takes = (a: string) => a === '--config' || a === '--key-file' || (a === '--id' && command === 'users') || ((a === '--role' || a === '--file') && command === 'acl');
  const set = (a: string, v: string) => {
    if (a === '--config') p.config = v;
    else if (a === '--id') p.id = v;
    else if (a === '--role') p.role = v;
    else if (a === '--file') p.file = v;
    else p.keyFile = v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    if (a === '--json') p.json = true;
    else if (a === '--yes' && command === 'users') p.yes = true;
    else if (a === '-h' || a === '--help') p.help = true;
    else if (takes(a)) {
      const v = args[++i];
      if (v === undefined) p.bad = `${a} needs a value`;
      else set(a, v);
    } else if (a.startsWith('--') && eq > 0 && takes(a.slice(0, eq))) set(a.slice(0, eq), a.slice(eq + 1));
    else if (a.startsWith('-')) p.bad = `unknown option ${a}`;
    else p.positional.push(a);
  }
  return p;
}

async function loadConfig(io: CliIo, file: string): Promise<CloudConfig> {
  if (io.loadConfig) return io.loadConfig(file);
  const { loadCloudConfig } = await import('../config');
  return loadCloudConfig(file);
}

async function withConfig(io: CliIo, p: Parsed, fn: (config: CloudConfig) => Promise<number>): Promise<number> {
  let config: CloudConfig;
  try {
    config = await loadConfig(io, p.config);
  } catch (e) {
    io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
    return 1;
  }
  return fn(config);
}

const pad = (s: string, n: number) => (s.length >= n ? s + ' ' : s + ' '.repeat(n - s.length));

/** An entry as `acl check` shows it: a password entry says whether it has a hash — never the hash. */
function shownEntry(u: AclEntry): Record<string, unknown> {
  if (u.github !== undefined) return { ...u };
  const { password, ...rest } = u;
  return { login: rest.login, password: password !== undefined, role: rest.role, overrides: rest.overrides };
}

function printAcl(io: CliIo, where: string, auth: CloudConfig['auth'], parsed: AclParse & { ok: true }, sha256: string | undefined, json: boolean, note?: string): void {
  if (json) {
    io.stdout(JSON.stringify({ ok: true, path: where, auth, sha256, users: parsed.acl.users.map(shownEntry) }, null, 2) + '\n');
    return;
  }
  io.stdout(`${where}: valid (auth: ${auth}, ${parsed.acl.users.length} users${sha256 ? `, sha256 ${sha256}` : ''})\n`);
  if (note) io.stdout(`  (${note})\n`);
  const width = Math.max(8, ...parsed.acl.users.map((u) => entryLogin(u).length + 2));
  for (const u of parsed.acl.users) {
    const limits = Object.entries(u.overrides)
      .map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}=${v}`)
      .join(' ');
    const second = u.github !== undefined ? (u.id !== undefined ? `id ${u.id}` : 'no id') : u.password !== undefined ? 'password set' : 'no password';
    io.stdout(`  ${pad(entryLogin(u), width)}${pad(second, 13)}${pad(u.role, 7)}${limits}`.trimEnd() + '\n');
  }
}

const ACL_HELP =
  'usage: halugraph-cloud acl check [file] [--json] [--config <cloud.yaml>]\n' +
  '       halugraph-cloud acl passwd <login> [--role admin|user] [--file <acl.yaml>] [--config <cloud.yaml>]\n' +
  '       halugraph-cloud acl hash\n';
const USERS_HELP = 'usage: halugraph-cloud users {list [--json] | revoke <login> | revoke --id <github id> | rebind <login> [--yes] | retire <login>} [--config <cloud.yaml>]\n';
const AUDIT_HELP = 'usage: halugraph-cloud audit verify [--key-file <file>] [--config <cloud.yaml>]\n';

export async function runAclCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const p = parseArgs(argv, 'acl');
  if (p.help) {
    io.stdout(ACL_HELP);
    return 0;
  }
  const sub = p.positional[0];
  const usage = (why: string) => {
    io.stderr(`halugraph-cloud: ${why}\n${ACL_HELP}`);
    return 2;
  };
  if (p.bad) return usage(p.bad);
  if (sub === 'hash') {
    if (p.positional.length !== 1 || p.role !== undefined || p.file !== undefined) return usage('acl hash takes no arguments');
    return aclHash(io);
  }
  if (sub === 'passwd') {
    if (p.positional.length !== 2) return usage('acl passwd needs one login');
    if (p.role !== undefined && p.role !== 'admin' && p.role !== 'user') return usage('--role is admin or user');
    return withConfig(io, p, (config) => aclPasswd(io, p, config, p.positional[1], p.role as CloudRole | undefined));
  }
  if (sub !== 'check' || p.positional.length > 2 || p.role !== undefined || p.file !== undefined) return usage('unknown acl command');
  return withConfig(io, p, async (config) => {
    const draft = p.positional[1];
    let text: string;
    let sha256: string | undefined;
    const where = draft ?? config.aclPath;
    if (draft !== undefined) {
      try {
        text = await fsp.readFile(draft, 'utf8');
      } catch (e) {
        io.stderr(`${draft}: cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})\n`);
        return 1;
      }
    } else {
      const file = await readAclFile(config.aclPath, config.insecureDev, config.auth ?? 'github');
      if (!file.ok) {
        io.stderr(`${file.error}\n`);
        return 1;
      }
      text = new TextDecoder('utf-8').decode(file.bytes);
      sha256 = createHash('sha256').update(file.bytes).digest('hex');
    }
    const auth = config.auth ?? 'github';
    const parsed = parseAcl(text, config.limitsMax, auth);
    if (!parsed.ok) {
      if (p.json) io.stdout(JSON.stringify({ ok: false, path: where, auth, error: parsed.error, line: parsed.line, column: parsed.column }, null, 2) + '\n');
      io.stderr(parsed.line === undefined ? `${where}: ${parsed.error}\n` : `${where}:${parsed.error}\n`);
      return 1;
    }
    printAcl(io, where, auth, parsed, sha256, p.json, draft !== undefined ? 'a draft: its owner and mode are not checked; run "acl check" without a file for the installed ACL' : undefined);
    return 0;
  });
}

/** The one line `acl passwd` / `acl hash` print on stderr before they read a password from a pipe. */
const stdinNotice = (io: CliIo) => (line: string) => io.stderr(`halugraph-cloud: ${line}\n`);

/** `acl hash`: a hash of a password read from stdin (twice without echo on a terminal). */
async function aclHash(io: CliIo): Promise<number> {
  try {
    const password = await readNewPassword(io.secrets ?? processSecretInput(), null, stdinNotice(io));
    io.stdout(`${await hashPassword(password)}\n`);
    return 0;
  } catch (e) {
    io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
    return 1;
  }
}

/** A hash that parses (for trying the edit before the password is asked). */
const PROBE_HASH = formatPasswordHash({ n: 32768, r: 8, p: 1, salt: Buffer.alloc(16), hash: Buffer.alloc(32) });

/** `acl passwd <login>`: add the user or set the password (see the module header). */
async function aclPasswd(io: CliIo, p: Parsed, config: CloudConfig, rawLogin: string, role: CloudRole | undefined): Promise<number> {
  const fail = (msg: string) => {
    io.stderr(`halugraph-cloud: ${msg}\n`);
    return 1;
  };
  const file = p.file ?? config.aclPath;
  if ((config.auth ?? 'github') !== 'password' && p.file === undefined)
    return fail(`${config.aclPath} is the ACL of auth: github (cloud.yaml); acl passwd edits a password file — set auth: password first, or edit a draft with --file <acl.yaml>`);
  const login = normalizeLogin(rawLogin);
  if (login === null) return fail(`${JSON.stringify(rawLogin)} is not a valid login (lower-case letters, digits and hyphens, at most 39; it becomes a URL)`);
  try {
    const key = await aclFileKey(file);
    let text = '';
    if (key !== 'missing') {
      const st = await fsp.lstat(file);
      if (st.isSymbolicLink()) return fail(`${file}: is a symbolic link; the ACL must be a regular file`);
      if (!st.isFile()) return fail(`${file}: not a regular file`);
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await fsp.readFile(file));
      } catch (e) {
        return fail(errCode(e) ? `${file}: cannot be read (${errCode(e)})` : `${file}: is not UTF-8 text`);
      }
    }
    // the edit must work before anyone types a password
    const probe = setAclPassword(text, { login, hash: PROBE_HASH, role, limitsMax: config.limitsMax });
    if (!probe.ok) return fail(/^\d+:\d+: /.test(probe.error) ? `${file}:${probe.error}` : `${file}: ${probe.error}`);
    const password = await readNewPassword(io.secrets ?? processSecretInput(), login, stdinNotice(io));
    const hash = await hashPassword(password);
    const edit = setAclPassword(text, { login, hash, role, limitsMax: config.limitsMax });
    if (!edit.ok) return fail(`${file}: ${edit.error}`);
    const { created, modeFixed } = await writeAclKeeping(file, edit.text, { expectKey: key, createOwner: await ownerOf(p.config).catch(() => null) });
    const roleNote = role !== undefined ? ` (role ${role})` : '';
    io.stdout(edit.added ? `added ${login} to ${file}${roleNote}.\n` : `set the password of ${login} in ${file}${roleNote}.\n`);
    if (created) io.stdout(`created ${file} (0640, the owner of ${p.config} when it exists): the gateway reads it through its group (root:halugraph).\n`);
    if (modeFixed) {
      const octal = (m: number) => `0${m.toString(8).padStart(3, '0')}`;
      io.stdout(`mode ${octal(modeFixed.from)} → ${octal(modeFixed.to)}: a password file must not be readable by others (the gateway refuses it); the owner is unchanged.\n`);
    }
    if (p.file === undefined) io.stdout('The gateway reads the file at the next sign-in; nothing needs a restart.\n');
    else if ((config.auth ?? 'github') !== 'password') io.stdout(`note: ${p.config} has auth: github; this file is for auth: password.\n`);
    return 0;
  } catch (e) {
    return fail((e as Error).message);
  }
}

export async function runUsersCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const p = parseArgs(argv, 'users');
  if (p.help) {
    io.stdout(USERS_HELP);
    return 0;
  }
  const [cmd, login, ...extra] = p.positional;
  if (p.bad || cmd === undefined || extra.length > 0) {
    io.stderr(`halugraph-cloud: ${p.bad ?? 'missing users command'}\n${USERS_HELP}`);
    return 2;
  }
  if (p.yes && cmd !== 'rebind') {
    io.stderr(`halugraph-cloud: only users rebind takes --yes\n${USERS_HELP}`);
    return 2;
  }
  let byId: number | null = null;
  if (p.id !== undefined) {
    if (cmd !== 'revoke' || login !== undefined || !/^[1-9][0-9]{0,15}$/.test(p.id) || !Number.isSafeInteger(Number(p.id))) {
      io.stderr(`halugraph-cloud: ${cmd !== 'revoke' || login !== undefined ? 'only users revoke takes --id, instead of a login' : `${p.id} is not a GitHub id`}\n${USERS_HELP}`);
      return 2;
    }
    byId = Number(p.id);
  } else if (!['list', 'revoke', 'rebind', 'retire'].includes(cmd) || (cmd !== 'list' && login === undefined) || (cmd === 'list' && login !== undefined)) {
    io.stderr(`halugraph-cloud: ${cmd === 'list' ? 'users list takes no login' : `users ${cmd} needs a login`}\n${USERS_HELP}`);
    return 2;
  }
  return withConfig(io, p, async (config) => {
    const clock = io.clock ?? systemClock;
    let wsd: WsdApi | null = null;
    try {
      // what needs root: the ACL (root-owned) and wsd's admin socket (root:root 0600) …
      const aclFile = cmd === 'list' || cmd === 'retire' ? await readAclFile(config.aclPath, config.insecureDev, config.auth ?? 'github') : null;
      if (cmd === 'retire' && config.backend === 'docker') wsd = await (io.wsd ?? defaultWsd)(config);
      // … then the data folder's owner, for good, before anything in data_dir is touched
      await dropToDataOwner(config.dataDir, io.privileges === undefined ? processPrivileges : io.privileges);
      const owner = await ownerOf(config.dataDir);
      const users = createUserStore({ dataDir: config.dataDir, clock, owner, log: () => undefined });
      if (cmd === 'list') {
        const parsed = aclFile?.ok ? parseAcl(new TextDecoder('utf-8').decode(aclFile.bytes), config.limitsMax, config.auth ?? 'github') : null;
        const { profiles, problems } = await users.scan();
        const rows = [];
        for (const u of profiles) {
          const d = parsed?.ok ? decideAcl(parsed.acl, { id: u.id, login: u.login }, config) : null;
          const marker = await standingMarker(config, u, parsed);
          rows.push({
            id: u.id,
            login: u.login,
            seq: u.seq,
            acl: d === null ? 'unknown' : d.allowed ? d.role : 'denied',
            revoked: marker !== null,
            projects: Object.keys(u.projects).length,
            createdAt: u.createdAt,
            lastLoginAt: u.lastLoginAt,
          });
        }
        if (p.json) {
          io.stdout(JSON.stringify({ users: rows, problems, acl: parsed?.ok ? 'valid' : 'invalid' }, null, 2) + '\n');
          return 0;
        }
        if (!parsed?.ok) io.stdout(`(the ACL ${config.aclPath} is invalid: ${aclFile?.ok ? (parsed as { error: string }).error : aclFile?.error})\n`);
        io.stdout(`${pad('id', 12)}${pad('login', 28)}${pad('n', 6)}${pad('acl', 16)}${pad('projects', 10)}last login\n`);
        for (const r of rows) {
          const standing = r.revoked ? 'revoked' : r.acl === 'denied' ? 'not in the ACL' : r.acl;
          io.stdout(`${pad(String(r.id), 12)}${pad(r.login, 28)}${pad(String(r.seq), 6)}${pad(standing, 16)}${pad(String(r.projects), 10)}${r.lastLoginAt}\n`);
        }
        for (const pr of problems) io.stdout(`${pad(String(pr.id), 12)}(the profile cannot be used: ${pr.kind}: ${pr.message})\n`);
        return 0;
      }
      if (byId !== null) {
        const known = await users.get(byId).catch(() => null);
        const who = known?.login ?? 'unknown';
        await requestRevocation(config.dataDir, { id: byId, login: who, kind: 'revoke' }, clock, owner);
        io.stdout(
          `revoked the GitHub id ${byId}${known ? ` (${known.login})` : ''}: the gateway ends its sessions and stops its workspace within 15 s.\n` +
            `New logins of that id stay refused until ${config.aclPath} changes. Its data stays.\n`,
        );
        return 0;
      }
      let profile: UserProfile | null;
      try {
        profile = await users.byLogin(login!);
      } catch (e) {
        if (e instanceof ProfileError && e.id !== undefined)
          throw new Error(`${e.message}\n  (to act on that user anyway: halugraph-cloud users revoke --id ${e.id})`);
        throw e;
      }
      if (!profile) {
        // a profile whose login cannot be read may be this user's: name it, with the way to act on it anyway
        const want = login!.toLowerCase();
        const unseen = (await users.scan()).problems.filter((pr) => pr.login === undefined || pr.login === want);
        io.stderr(
          `halugraph-cloud: no user ${login} (see halugraph-cloud users list)\n` +
            unseen.map((pr) => `  ${pr.file} cannot be read (${pr.kind}) and may be ${login}'s: halugraph-cloud users revoke --id ${pr.id}\n`).join(''),
        );
        return 1;
      }
      if (cmd === 'retire') return await retire(io, config, profile, clock, owner, aclFile, wsd);
      if (cmd === 'revoke') {
        await requestRevocation(config.dataDir, { id: profile.id, login: profile.login, kind: 'revoke' }, clock, owner);
        io.stdout(
          `revoked ${profile.login} (GitHub id ${profile.id}): the gateway ends their sessions and stops their workspace within 15 s.\n` +
            `New logins stay refused until ${config.aclPath} changes — remove ${profile.login} from it. Their data stays.\n`,
        );
        return 0;
      }
      // the host <login>.<publish_domain> goes with the login (spec §13.13): the old holder's sites are never served
      // under a parked login, and the next holder gets that origin's visitor storage
      const sites = await countSites(config, profile.id, clock, owner);
      const where = config.publish ? ` at https://${profile.login}.${config.publish.domain}/` : '';
      if (sites === null || sites > 0) {
        const what = sites === null ? `the published sites of ${profile.login} cannot be counted (the site storage is damaged), so halugraph cannot tell whether the host goes to someone else` : `${profile.login} has ${sites} published site(s)${where}`;
        if (!p.yes) {
          io.stderr(
            `halugraph-cloud: ${what}. Rebinding gives the login, and with it its web address on the publish domain, to whoever signs in as ${profile.login} next; they get what visitors' browsers keep for that address. Run again with --yes to go on.\n`,
          );
          return 1;
        }
        io.stdout(`${what}: they are kept, and not served while the login is parked; they are served again once their owner signs in under a new login.\n`);
      }
      const released = await users.releaseLogin(profile.login);
      if (!released) {
        io.stderr(`halugraph-cloud: no user ${login}\n`);
        return 1;
      }
      await requestRevocation(config.dataDir, { id: profile.id, login: profile.login, kind: 'rebind' }, clock, owner);
      io.stdout(
        `released the login ${profile.login} from the GitHub id ${profile.id}: whoever owns ${profile.login} on GitHub now can sign in.\n` +
          `The old account keeps its data and number and gets its own login back at its next sign-in; its sessions end within 15 s.\n`,
      );
      return 0;
    } catch (e) {
      io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
      return 1;
    } finally {
      wsd?.close();
    }
  });
}

/** wsd's host-only socket (spec §13.1): `admin.sock` next to `docker.wsd_socket` — never the gateway's socket. */
export function wsdAdminSocket(config: CloudConfig): string {
  return adminSocketPath(config.docker.wsdSocket);
}

/**
 * A connection to wsd's admin socket, opened now — as root, before the privilege drop — for one request later (wsd
 * answers one request per connection; it waits 10 s for the request line).
 */
export async function connectWsdAdmin(socketPath: string, timeoutMs = 10 * 60_000): Promise<WsdApi> {
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection({ path: socketPath, allowHalfOpen: true });
    s.once('connect', () => resolve(s));
    s.once('error', (e) => reject(new WsdError('failed', `wsd is not reachable on ${socketPath}: ${e.message}`)));
  });
  let failure: Error | null = null;
  sock.on('error', (e) => (failure = e));
  let used = false;
  const api = {
    async retire(user: number): Promise<string> {
      if (used) throw new WsdError('failed', 'one request per connection');
      used = true;
      if (failure) throw new WsdError('failed', `wsd closed the connection: ${(failure as Error).message}`);
      sock.end(JSON.stringify({ verb: 'retire', user }) + '\n');
      let timer: NodeJS.Timeout | undefined;
      const text = await Promise.race([
        readLine(sock, MAX_RESPONSE_LINE_BYTES),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WsdError('failed', 'wsd did not answer retire in time')), timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (text === null) throw new WsdError('failed', 'wsd closed the connection without an answer to retire');
      let line: Record<string, unknown>;
      try {
        line = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new WsdError('failed', 'wsd sent an answer that is not JSON');
      }
      if (!line || typeof line !== 'object' || line.ok !== true)
        throw new WsdError(isWsdErrorCode(line?.code) ? line.code : 'failed', typeof line?.error === 'string' ? line.error : 'wsd refused the request');
      return String(line.retiredAs ?? '');
    },
    close() {
      sock.destroy();
    },
  };
  return api as unknown as WsdApi;
}

function defaultWsd(config: CloudConfig): Promise<WsdApi> {
  return connectWsdAdmin(wsdAdminSocket(config));
}

type AclFileRead = Awaited<ReturnType<typeof readAclFile>>;

/**
 * The user's `users revoke` marker while it stands against the installed ACL (`parsed`; one that is not valid cannot
 * tell, so a marker stands), else null — one whose user's entry changed since is lifted (the gateway removes it).
 */
async function standingMarker(config: CloudConfig, profile: { id: number; login: string }, parsed: AclParse | null) {
  const marker = await readRevocation(config.dataDir, profile.id);
  if (!marker) return null;
  const entryNow = parsed?.ok ? aclEntryFingerprint(parsed.acl, { id: profile.id, login: profile.login }) : undefined;
  return revocationStands(standingOf(marker), entryNow) ? marker : null;
}

/** Whether `profile` may still sign in: `null` when they may not, else why retiring them is refused. */
async function stillSignsIn(config: CloudConfig, profile: UserProfile, file: AclFileRead | null): Promise<string | null> {
  const parsed = file?.ok ? parseAcl(new TextDecoder('utf-8').decode(file.bytes), config.limitsMax, config.auth ?? 'github') : null;
  if (await standingMarker(config, profile, parsed)) return null;
  const who = `${profile.login} (GitHub id ${profile.id})`;
  const how = `remove them from ${config.aclPath} or run halugraph-cloud users revoke ${profile.login} first`;
  if (!parsed?.ok) return `the ACL ${config.aclPath} is invalid, so halugraph cannot tell whether ${profile.login} may still sign in; run halugraph-cloud users revoke ${profile.login} first`;
  if (!decideAcl(parsed.acl, { id: profile.id, login: profile.login }, config).allowed) return null;
  return `${who} may still sign in (the ACL lists them), and a signed-in user would get an empty workspace; ${how}`;
}

/** `users retire <login>` (spec §13.1): wsd stops the workspace and moves the image to retired/. */
async function retire(io: CliIo, config: CloudConfig, profile: UserProfile, clock: Clock, owner: Owner | null, aclFile: AclFileRead | null, wsd: WsdApi | null): Promise<number> {
  if (config.backend !== 'docker') {
    io.stderr(
      `halugraph-cloud: users retire needs wsd (the docker backend), and the process backend has none — ` +
        `its home is the plain folder ${path.join(config.dataDir, 'homes', String(profile.id))}: stop the gateway and move it aside by hand\n`,
    );
    return 1;
  }
  const refusal = await stillSignsIn(config, profile, aclFile);
  if (refusal) {
    io.stderr(`halugraph-cloud: ${refusal}\n`);
    return 1;
  }
  let ticket: HostAuditTicket;
  try {
    ticket = await beginHostAudit(config.dataDir, { event: 'volume-retired', target: `${profile.login} (${profile.id})` }, clock, owner);
  } catch (e) {
    io.stderr(`halugraph-cloud: cannot record users retire in the audit log (${(e as Error).message}), so nothing was retired\n`);
    return 1;
  }
  const finish = async (result: 'ok' | 'failed', reason: string) => {
    try {
      await ticket.finish({ result, reason });
    } catch (e) {
      io.stderr(`halugraph-cloud: the audit record ${ticket.file} could not be completed (${(e as Error).message}); the gateway audits it as "outcome unknown"\n`);
    }
  };
  try {
    if (!wsd || typeof wsd.retire !== 'function') throw new Error('this wsd cannot retire (it has no retire verb)');
    const retiredAs = await wsd.retire(profile.id);
    await finish('ok', `workspace stopped, image moved to ${retiredAs}`);
    io.stdout(
      `retired ${profile.login} (GitHub id ${profile.id}, number ${profile.seq}): the workspace is stopped and the image moved to ${retiredAs}.\n` +
        `The profile stays; if ${profile.login} is invited and signs in again, they start with a new, empty image.\n`,
    );
    await unpublishRetired(io, config, profile, clock, owner);
    return 0;
  } catch (e) {
    const msg = (e as Error).message;
    await finish('failed', msg);
    io.stderr(`halugraph-cloud: users retire ${profile.login} failed: ${msg}\n`);
    return 1;
  }
}

/** The host-audit event of a site takedown (spec §13.13): not one of the identity area, the host CLI may report it (hostAudit.ts). */
const SITE_UNPUBLISHED: HostAuditEvent = 'site-unpublished';
/** *(featured, spec §13.16)* The host-audit event of a pin the takedown removed (reason `retired`). */
const FEATURED_UNPIN: HostAuditEvent = 'featured-unpin';

/** Whether this host ever published (`data_dir/sites/` exists). */
async function hasSites(config: CloudConfig): Promise<boolean> {
  return fsp.lstat(path.join(config.dataDir, 'sites')).then(
    () => true,
    () => false,
  );
}

/** How many sites `userId` has (spec §13.13); 0 when nothing was ever published, null when the storage is damaged. */
async function countSites(config: CloudConfig, userId: number, clock: Clock, owner: Owner | null): Promise<number | null> {
  if (!(await hasSites(config))) return 0;
  const { openSiteStore } = await import('../gateway/sites');
  const store = await openSiteStore({ dataDir: config.dataDir, clock, owner, create: false, refreshMs: 0 });
  try {
    return store.state() === 'ok' ? store.ofUser(userId).sites.length : null;
  } finally {
    await store.close();
  }
}

/**
 * `users retire` (spec §13.13 Access and takedown): every site of the retired user is unpublished (reason `retired`;
 * deleted by the gateway's sweep after 5 min), each with a `site-unpublished` host-audit record. A takedown: a record
 * that cannot be written, or a damaged site store, is a warning (the user's sites are not served anyway).
 * *(featured, spec §13.16)* The same write removes every pin of the user (`featured.json` first): each is printed and
 * recorded as `featured-unpin` (reason `retired`) after the fact; a removal the store could not write is a warning.
 */
async function unpublishRetired(io: CliIo, config: CloudConfig, profile: UserProfile, clock: Clock, owner: Owner | null): Promise<void> {
  if (!(await hasSites(config))) return;
  const { openSiteStore } = await import('../gateway/sites');
  const store = await openSiteStore({ dataDir: config.dataDir, clock, owner, create: false, refreshMs: 0 });
  try {
    const sites = store.ofUser(profile.id).sites;
    // *(featured)* pins without a site left (a restored older featured.json) go too
    if (sites.length === 0 && !store.featured().pins.some((p) => p.userId === profile.id)) return;
    const slugOf = (projectId: string, fallback: string) => {
      const p = Object.prototype.hasOwnProperty.call(profile.projects, projectId) ? profile.projects[projectId] : undefined;
      return p?.id === projectId ? p.slug : fallback;
    };
    const tickets: (HostAuditTicket | null)[] = [];
    for (const s of sites) {
      const target = `${profile.login}/${slugOf(s.projectId, s.slug)}`;
      tickets.push(
        await beginHostAudit(config.dataDir, { event: SITE_UNPUBLISHED, target }, clock, owner).catch((e: Error) => {
          io.stderr(`halugraph-cloud: warning: not recorded in the audit log: site-unpublished ${target} (${e.message}); the takedown goes on\n`);
          return null;
        }),
      );
    }
    let result: 'ok' | 'failed' = 'ok';
    let reason = 'retired';
    const unpinned: FeaturedOut = {};
    try {
      const gone = await store.unpublishAll(profile.id, 'retired', unpinned);
      io.stdout(`unpublished ${gone.length} published site(s) of ${profile.login} (deleted by the gateway within minutes).\n`);
    } catch (e) {
      result = 'failed';
      reason = `retired: ${(e as Error).message}`;
      io.stderr(`halugraph-cloud: warning: the published sites of ${profile.login} could not be unpublished (${(e as Error).message}); they are not served (the ACL denies ${profile.login}) — repair the site storage (halugraph-cloud sites rebuild-index), then: halugraph-cloud sites unpublish ${profile.login} --all\n`);
    }
    for (const t of tickets) await t?.finish({ result, reason }).catch(() => undefined);
    // the pins went in the same write, first (also when the rest of it failed)
    for (const r of unpinned.unpinned ?? []) {
      const target = `${profile.login}/${slugOf(r.pin.projectId, sites.find((s) => s.projectId === r.pin.projectId)?.slug ?? r.pin.projectId)}`;
      if (r.pending) {
        io.stderr(`halugraph-cloud: warning: ${target}: ${FEATURED_WRITE_WARNING}\n`);
        continue;
      }
      io.stdout(`unpinned ${target} from the Featured page (was ${r.position}).\n`);
      const t = await beginHostAudit(config.dataDir, { event: FEATURED_UNPIN, target }, clock, owner).catch((e: Error) => {
        io.stderr(`halugraph-cloud: warning: not recorded in the audit log: featured-unpin ${target} (${e.message}); the takedown goes on\n`);
        return null;
      });
      await t?.finish({ result: 'ok', reason: r.reason }).catch(() => undefined);
    }
  } finally {
    await store.close();
  }
}

function decodeKey(raw: Buffer): Uint8Array | null {
  if (raw.length === 32) return new Uint8Array(raw);
  const text = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return new Uint8Array(Buffer.from(text, 'hex'));
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    const b = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (b.length === 32) return new Uint8Array(b);
  }
  return null;
}

export async function runAuditCli(argv: readonly string[], io: CliIo = defaultIo()): Promise<number> {
  const p = parseArgs(argv, 'audit');
  if (p.help) {
    io.stdout(AUDIT_HELP);
    return 0;
  }
  if (p.bad || p.positional[0] !== 'verify' || p.positional.length !== 1) {
    io.stderr(`halugraph-cloud: ${p.bad ?? 'unknown audit command'}\n${AUDIT_HELP}`);
    return 2;
  }
  return withConfig(io, p, async (config) => {
    let key: Uint8Array | null;
    try {
      if (p.keyFile !== undefined) {
        key = decodeKey(await fsp.readFile(p.keyFile));
        if (!key) {
          io.stderr(`halugraph-cloud: ${p.keyFile} must hold the 32 bytes of the session key (raw, base64 or hex)\n`);
          return 1;
        }
      } else {
        const load = io.loadSecrets ?? (async (c: CloudConfig, env: Record<string, string | undefined>) => (await import('../config')).loadGatewaySecrets(c, env));
        key = (await load(config, io.env ?? {})).sessionKey;
      }
      // the key was root's; the log is the data folder's
      await dropToDataOwner(config.dataDir, io.privileges === undefined ? processPrivileges : io.privileges);
    } catch (e) {
      io.stderr(`halugraph-cloud: ${(e as Error).message}\n`);
      return 1;
    }
    const log = createAuditLog({ dataDir: config.dataDir, key, clock: io.clock ?? systemClock });
    const r = await log.verify();
    const dir = path.join(config.dataDir, 'gateway', 'audit');
    if (r.ok) {
      const newest = r.lines > 0 ? (await log.read(undefined, 1)).entries[0]?.ts : undefined;
      io.stdout(`audit: ok (${r.lines} lines in ${dir}${newest ? `; the newest at ${newest} — compare with the journal` : ''})\n`);
      return 0;
    }
    io.stderr(`audit: broken at ${path.join(dir, r.file)}:${r.line} — that line or the one before it was changed, removed or inserted\n`);
    return 1;
  });
}
