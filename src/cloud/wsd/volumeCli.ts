/**
 * `halugraph-cloud volume` (spec §13.1, §13.5): offline volume work on the host, as root, done by wsd itself on
 * its admin socket (`/run/halugraph-wsd/admin.sock`, root 0600), so wsd's per-user lock covers it: while it runs,
 * the user's workspace cannot start ("your workspace is under maintenance"), and wsd never fscks, mounts or grows
 * the image under it.
 *
 *   volume check <login> [--repair] [--stop] [--timeout <n>h]   e2fsck -f -n (look only) or -f -y (repair)
 *   volume shrink <login> <gb> [--stop] [--timeout <n>h]        e2fsck -f -p, dumpe2fs -h, resize2fs, truncate —
 *                                                               only with 10 % to spare
 *
 * The workspace must be stopped; `--stop` has wsd stop it first, under the same lock (no start can slip in
 * between). `--timeout <n>h` bounds each long command of this run (1–168 h; default 24 h): a repair of a large damaged
 * image takes hours. Every subcommand takes `--config <cloud.yaml>` (default /etc/halugraph/cloud.yaml). wsd finishes
 * the work even when this command is interrupted, and a restart of wsd waits for it.
 *
 * Order (spec §13.9, D6): what needs root first — cloud.yaml, the connection to admin.sock, the ACL — then the
 * process drops to data_dir's owner (setgroups / setgid / setuid) before it reads data_dir to resolve the login to a
 * GitHub id (`users/*\/profile.json`); wsd resolves the id to the workspace number from its own binding. data_dir is
 * the gateway's to write, so where `acl.yaml` (root's file) names the login's `id`, that id wins: a profile that says
 * another one is refused before wsd is asked. With `auth: password` (spec §13.3 Password sign-in) the ACL is read and
 * parsed as the password file (`config.auth`: one readable by others is refused, as the gateway refuses it); its
 * `login:` entries never name an id, so the profile's id (2^50 + n) is used without a note — but a profile of the
 * GitHub range (id below 2^50, kept from before a switch to `auth: password`) gets one: a password entry never matches
 * it, so that volume is the GitHub account's (`users rebind` gives the login to the password user). Exit 0 done, 1
 * failed, 2 usage.
 */
import fsp from 'node:fs/promises';
import type net from 'node:net';
import { normalizeLogin } from '../../shared/cloudNames';
import type { Acl, CloudConfig } from '../contracts';
import { connectWsd, createWsdClient } from './client';
import { adminSocketPath, WsdError } from './protocol';
import { DEFAULT_MAINTENANCE_HOURS, MAX_MAINTENANCE_HOURS } from './volumes';

export interface PrivilegeProcess {
  setgroups(groups: number[]): void;
  setgid(gid: number): void;
  setuid(uid: number): void;
  getuid(): number;
}

/**
 * Become the owner of `dataDir` (the gateway's user) for good: setgroups, setgid, setuid, in that order. A folder
 * root owns needs no drop (→ null). A symbolic link in its place is refused, never followed.
 */
export async function dropToDataOwner(dataDir: string, proc: PrivilegeProcess = process as unknown as PrivilegeProcess): Promise<{ uid: number; gid: number } | null> {
  const st = await fsp.lstat(dataDir);
  if (st.isSymbolicLink()) throw new Error(`${dataDir} is a symbolic link`);
  if (!st.isDirectory()) throw new Error(`${dataDir} is not a directory`);
  if (st.uid === 0) return null;
  proc.setgroups([st.gid]);
  proc.setgid(st.gid);
  proc.setuid(st.uid);
  if (proc.getuid() !== st.uid) throw new Error(`still uid ${proc.getuid()} after setuid(${st.uid})`);
  return { uid: st.uid, gid: st.gid };
}

export interface VolumeCliIo {
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
  loadConfig?: (file: string) => Promise<CloudConfig>;
  isRoot?: () => boolean;
  /** Open the connection to admin.sock (as root). */
  connect?: (socketPath: string) => Promise<net.Socket>;
  /** Drop to data_dir's owner before data_dir is read. */
  dropPrivileges?: (dataDir: string) => Promise<unknown>;
  /** The id of a login (data_dir/users: a GitHub id, or a password user's 2^50 + n), null when it never signed in. */
  userOf?: (config: CloudConfig, login: string) => Promise<{ id: number; login: string } | null>;
  /** acl.yaml (root's own file), read as root; throws when it cannot be read or parsed. */
  loadAcl?: (config: CloudConfig) => Promise<Acl>;
}

async function defaultLoadAcl(config: CloudConfig): Promise<Acl> {
  const { readAclFile, parseAcl } = await import('../auth/acl');
  // with its kind, as the gateway reads it: a password file must not be readable by others (spec §13.3)
  const f = await readAclFile(config.aclPath, config.insecureDev, config.auth ?? 'github');
  if (!f.ok) throw new Error(f.error);
  // the kind cloud.yaml says: with auth: password the ACL is the password file (login: entries)
  const p = parseAcl(f.bytes.toString('utf8'), config.limitsMax, config.auth);
  if (!p.ok) throw new Error(`${config.aclPath}: ${p.error}`);
  return p.acl;
}

const USAGE = `usage: halugraph-cloud volume check <login> [--repair] [--stop] [--timeout <n>h] [--config <cloud.yaml>]
       halugraph-cloud volume shrink <login> <gb> [--stop] [--timeout <n>h] [--config <cloud.yaml>]
       --timeout: the bound of each long command (e2fsck -f -y, resize2fs), 1–${MAX_MAINTENANCE_HOURS} h; default ${DEFAULT_MAINTENANCE_HOURS} h`;

async function defaultUserOf(config: CloudConfig, login: string): Promise<{ id: number; login: string } | null> {
  const mod = await import('../auth/users');
  const users = mod.createUserStore({ dataDir: config.dataDir, clock: { now: () => Date.now() } });
  const p = await users.byLogin(login);
  return p ? { id: p.id, login: p.login } : null;
}

export async function runVolumeCli(argv: string[], io: VolumeCliIo = {}): Promise<number> {
  const out = io.stdout ?? ((s: string) => void process.stdout.write(s));
  const err = io.stderr ?? ((s: string) => void process.stderr.write(s));
  let configPath = '/etc/halugraph/cloud.yaml';
  let repair = false;
  let stop = false;
  let hours: number | undefined;
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' && argv[i + 1] !== undefined) configPath = argv[++i];
    else if (a === '--timeout') {
      const m = /^([1-9]\d{0,2})h$/.exec(argv[i + 1] ?? '');
      if (!m || Number(m[1]) > MAX_MAINTENANCE_HOURS) {
        err(`halugraph-cloud volume: --timeout takes whole hours, 1h to ${MAX_MAINTENANCE_HOURS}h (e.g. --timeout 48h)\n${USAGE}\n`);
        return 2;
      }
      hours = Number(m[1]);
      i++;
    } else if (a === '--repair') repair = true;
    else if (a === '--stop') stop = true;
    else if (a.startsWith('-')) {
      err(`halugraph-cloud volume: unknown option ${a}\n${USAGE}\n`);
      return 2;
    } else pos.push(a);
  }
  const [cmd, rawLogin, gbText] = pos;
  if ((cmd !== 'check' && cmd !== 'shrink') || rawLogin === undefined || (cmd === 'check' && pos.length !== 2) || (cmd === 'shrink' && (pos.length !== 3 || repair))) {
    err(`${USAGE}\n`);
    return 2;
  }
  const login = normalizeLogin(rawLogin);
  if (!login) {
    err(`halugraph-cloud volume: ${JSON.stringify(rawLogin)} is not a login\n`);
    return 2;
  }
  let gb = 0;
  if (cmd === 'shrink') {
    gb = Number(gbText);
    if (!/^[1-9]\d{0,5}$/.test(gbText ?? '')) {
      err(`halugraph-cloud volume: <gb> must be a whole number of GB\n`);
      return 2;
    }
  }
  if (!(io.isRoot ?? (() => process.getuid?.() === 0))()) {
    err('halugraph-cloud volume: run this as root on the host (it talks to wsd on its admin socket)\n');
    return 1;
  }
  let config: CloudConfig;
  try {
    config = await (io.loadConfig ?? (async (f: string) => (await import('../config')).loadCloudConfig(f)))(configPath);
  } catch (e) {
    err(`halugraph-cloud volume: ${(e as Error).message}\n`);
    return 1;
  }
  if (config.backend !== 'docker') {
    err('halugraph-cloud volume: only the docker backend has volume images\n');
    return 1;
  }
  // 1. root: the connection to wsd's admin socket
  const socketPath = adminSocketPath(config.docker.wsdSocket);
  let conn: net.Socket;
  try {
    conn = await (io.connect ?? ((p: string) => connectWsd(p)))(socketPath);
  } catch (e) {
    err(`halugraph-cloud volume: ${(e as Error).message} — is wsd running? (systemctl status halugraph-wsd)\n`);
    return 1;
  }
  try {
    // 1b. root: the ACL's id for the login, if it names one (the gateway cannot write acl.yaml)
    const password = config.auth === 'password';
    let aclId: number | null = null;
    let aclNote = '';
    try {
      const acl = await (io.loadAcl ?? defaultLoadAcl)(config);
      const { entryLogin } = await import('../auth/acl');
      const entry = acl.users.find((u) => entryLogin(u).toLowerCase() === login);
      if (entry?.id !== undefined) aclId = entry.id;
      // a password entry never names an id (spec §13.3 Password sign-in): the profile's is the normal case, no note
      else if (!(entry && password)) aclNote = entry ? `acl.yaml names no id for ${login}` : `${login} is not in acl.yaml`;
    } catch (e) {
      aclNote = `could not read the ACL (${(e as Error).message})`;
    }
    // 2. no longer root before anything in data_dir is read (the gateway's user can write there)
    try {
      await (io.dropPrivileges ?? ((d: string) => dropToDataOwner(d)))(config.dataDir);
    } catch (e) {
      err(`halugraph-cloud volume: could not drop to the owner of ${config.dataDir}: ${(e as Error).message}\n`);
      return 1;
    }
    // 3. the login's id (the ACL's when it names one); wsd knows its number
    const profile = await (io.userOf ?? defaultUserOf)(config, login);
    if (aclId !== null && profile && profile.id !== aclId) {
      err(`halugraph-cloud volume: acl.yaml names GitHub id ${aclId} for ${login}, but data_dir's profile says ${profile.id} — refusing (halugraph-cloud users list; a renamed login: users rebind)\n`);
      return 1;
    }
    const user = aclId !== null ? { id: aclId, login } : profile;
    if (!user) {
      err(`halugraph-cloud volume: ${login} has never signed in (no profile)\n`);
      return 1;
    }
    // without an id in acl.yaml it comes from data_dir alone: say so (pin it with id: in acl.yaml — GitHub entries only)
    if (aclId === null && aclNote !== '') err(`halugraph-cloud volume: note: ${aclNote}: ${password ? `id ${user.id}` : `GitHub id ${user.id}`} comes from data_dir${password ? '' : ' (add its id: to acl.yaml to pin it)'}\n`);
    // auth: password, but data_dir binds the login to a GitHub profile (kept from before a switch): a password entry
    // never matches it (spec §13.3), so this is that GitHub account's volume, not the password user's
    if (password && !(await import('../auth/passwords')).isPasswordUserId(user.id)) {
      err(`halugraph-cloud volume: note: ${login} in data_dir is a GitHub profile (id ${user.id}), not the password user — this is that account's volume (halugraph-cloud users rebind ${login} gives the login to the password user)\n`);
    }
    const wsd = createWsdClient(socketPath, { connection: conn });
    const bound = `bounded by ${hours ?? DEFAULT_MAINTENANCE_HOURS} h${hours === undefined ? ', --timeout to change' : ''}`;
    if (cmd === 'check') {
      if (repair) out(`${login}: e2fsck -f -y — this can take hours (${bound}); the workspace cannot start meanwhile\n`);
      const r = await wsd.volumeCheck(user.id, repair, { stop, ...(hours !== undefined ? { hours } : {}) });
      if (r.output) out(r.output + '\n');
      if (r.outcome === 'failed') {
        err(`halugraph-cloud volume: the volume of ${login} (#${r.seq}) has errors${repair ? ' that e2fsck could not repair' : ' — run again with --repair (workspace stopped)'}\n`);
        return 1;
      }
      out(`${login} (#${r.seq}): ${r.outcome === 'clean' ? 'clean' : 'repaired'}\n`);
      return 0;
    }
    out(`${login}: shrinking to ${gb} GB (${bound}); the workspace cannot start meanwhile\n`);
    const r = await wsd.volumeShrink(user.id, gb, { stop, ...(hours !== undefined ? { hours } : {}) });
    out(`${login} (#${r.seq}): shrunk to ${gb} GB — lower quota_gb in the ACL to match, or the next start grows it again\n`);
    return 0;
  } catch (e) {
    const msg = (e as Error).message;
    let hint = '';
    // maintenance: another volume verb of this workspace is under way; busy + running: stop it, or --stop
    if (e instanceof WsdError && e.code === 'maintenance') hint = ' (try again when it is done)';
    else if (e instanceof WsdError && e.code === 'busy' && /running/.test(msg) && !/--stop/.test(msg)) hint = ' — or pass --stop';
    err(`halugraph-cloud volume: ${msg}${hint}\n`);
    return 1;
  } finally {
    conn.destroy();
  }
}
