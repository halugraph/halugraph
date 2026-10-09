/**
 * First-start seeding of a workspace home (spec §13.4): the skeleton (`/etc/skel`, only into an empty home — one that
 * holds nothing but ext4's `lost+found`, as every new volume's root does),
 * `~/.gitconfig` with `user.name` (the GitHub name, else the login) and `user.email` when there is none yet, and
 * `~/projects/` — a folder (or a link to one) inside the home; anything else there (a file, a dangling link, a
 * link out of the home) is moved aside to `~/projects.broken-<yyyymmddThhmmssZ>` and a new folder made, so a
 * broken entry never stops the workspace.
 *
 * `user.email` (`workspaceEmail`): a GitHub user gets GitHub's noreply address `<id>+<login>@users.noreply.github.com`;
 * a password user (`auth: password`, an id above 2^50 that GitHub never issued) gets `<login>@<public host>`, e.g.
 * `alice@halugraph.com` — the host is the gateway's public host: the supervisor's `--public-host` when given (the
 * `.gitconfig` is written at its start; wsd passes it with `auth: password`, `supervisorPublicHost`), else learnt from
 * the first project start's options (`emailHostOf(publicOrigin)`): the supervisor writes the `.gitconfig` then
 * (`seedGitConfig`), before that project server (and so any terminal) starts. A public host that cannot be an e-mail
 * domain (an underscore: the URL parser accepts it) is refused by cloud.yaml with `auth: password`.
 *
 * The identity comes from the supervisor's flags (`--user-id`, `--login`, `--name`) or its environment
 * (`HALUGRAPH_USER_ID`, `HALUGRAPH_USER_LOGIN`, `HALUGRAPH_USER_NAME`); both are validated here.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizeLogin } from '../../shared/cloudNames';
import { isInside } from '../../server/paths';
import { isPasswordUserId } from '../auth/passwords';
import { runGit } from './gitExec';
import { PROJECTS_DIR, noreplyEmail, safeGitName, utcStamp } from './protocol';

export interface WorkspaceIdentity {
  /** Numeric user id: a GitHub id, or 2^50 + n for a password user (`auth: password`). */
  id: number;
  /** Lower-case login. */
  login: string;
  name?: string;
}

/** A validated identity from raw strings (flags / environment), or null. */
export function parseIdentity(id: string | undefined, login: string | undefined, name: string | undefined): WorkspaceIdentity | null {
  if (id === undefined || login === undefined || !/^[1-9]\d{0,15}$/.test(id)) return null;
  const n = Number(id);
  if (!Number.isSafeInteger(n)) return null;
  const l = normalizeLogin(login);
  if (l === null) return null;
  const out: WorkspaceIdentity = { id: n, login: l };
  const clean = name === undefined ? '' : safeGitName(name);
  if (clean) out.name = clean;
  return out;
}

export function identityFromEnv(env: NodeJS.ProcessEnv): WorkspaceIdentity | null {
  return parseIdentity(env.HALUGRAPH_USER_ID, env.HALUGRAPH_USER_LOGIN, env.HALUGRAPH_USER_NAME);
}

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^(?:${HOST_LABEL}(?:\\.${HOST_LABEL})*|\\[[0-9a-f:.]{2,45}\\])$`);

/**
 * A host name as a password user's e-mail domain (`--public-host`): ASCII letters, digits and hyphens in dot-separated
 * labels (an IDN as punycode), or an IPv6 literal in brackets; lower-cased, one trailing dot dropped; ≤ 253
 * characters. No port, no path, no user part. Null otherwise.
 */
export function parseHostName(value: string): string | null {
  const host = value.toLowerCase().replace(/\.$/, '');
  return host.length <= 253 && HOST_RE.test(host) ? host : null;
}

/**
 * The host name of the public origin for a password user's `user.email` (`parseHostName` of its host: no port), or
 * null when it is not an http(s) URL with such a host.
 */
export function emailHostOf(publicOrigin: string): string | null {
  let url: URL;
  try {
    url = new URL(publicOrigin);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return parseHostName(url.hostname);
}

/**
 * The `--public-host` wsd gives a workspace's supervisor (spec §13.4; src/cloud/wsd/local.ts, docker.ts): with
 * `auth: password` the host of `public_url` (`emailHostOf`), so a password user's `~/.gitconfig` is written when the
 * workspace first starts — the first project, made from the dashboard, already commits as `<login>@<host>`. Null with
 * `auth: github` (a GitHub user gets the noreply address) and for a host that cannot be an e-mail domain (cloud.yaml
 * refuses one with `auth: password`: src/cloud/config.ts).
 */
export function supervisorPublicHost(config: { auth?: string; publicUrl?: string }): string | null {
  return config.auth === 'password' && config.publicUrl ? emailHostOf(config.publicUrl) : null;
}

/**
 * The `user.email` a workspace is seeded with (spec §13.4): GitHub's noreply address for a GitHub user, and
 * `<login>@<emailHost>` for a password user — null for one while the host is not known yet.
 */
export function workspaceEmail(identity: WorkspaceIdentity, emailHost: string | null): string | null {
  if (!isPasswordUserId(identity.id)) return noreplyEmail(identity.id, identity.login);
  return emailHost ? `${identity.login}@${emailHost}` : null;
}

/**
 * Write `~/.gitconfig` (`user.name`, `user.email`) when there is none yet: into a private temporary file first, then
 * linked into place without ever replacing one (a `.gitconfig` the user made meanwhile wins, two callers never both
 * write). True when it was written; false when one exists or the email is not known yet (a password user without
 * `emailHost`). Throws when git or the file system fails.
 */
export async function seedGitConfig(o: { home: string; identity: WorkspaceIdentity; emailHost: string | null }): Promise<boolean> {
  const gitconfig = path.join(o.home, '.gitconfig');
  if (await exists(gitconfig)) return false;
  const email = workspaceEmail(o.identity, o.emailHost);
  if (email === null) return false;
  const name = o.identity.name ? safeGitName(o.identity.name) || o.identity.login : o.identity.login;
  const tmp = path.join(o.home, `.gitconfig.halugraph-${crypto.randomBytes(6).toString('hex')}`);
  try {
    for (const [key, value] of [
      ['user.name', name],
      ['user.email', email],
    ] as const) {
      const r = await runGit(['config', '--file', tmp, key, value], { cwd: o.home });
      if (r.code !== 0) throw new Error(`git config ${key} failed: ${r.stderr.trim()}`);
    }
    try {
      await fsp.link(tmp, gitconfig);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') return false;
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EXDEV') throw err;
      // no hard links on this file system: copy, still never over an existing file
      await fsp.copyFile(tmp, gitconfig, fsp.constants.COPYFILE_EXCL).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
    }
    return true;
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

function exists(file: string): Promise<boolean> {
  return fsp.lstat(file).then(
    () => true,
    () => false,
  );
}

async function copySkeleton(src: string, dst: string): Promise<void> {
  const entries = await fsp.readdir(src, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const e of entries) {
    const from = path.join(src, e.name);
    const to = path.join(dst, e.name);
    if (e.isDirectory()) {
      await fsp.mkdir(to, { recursive: true });
      await copySkeleton(from, to);
    } else if (e.isFile()) {
      await fsp.copyFile(from, to, fsp.constants.COPYFILE_EXCL).catch(() => undefined);
    }
    // symlinks and special files of the skeleton are not copied
  }
}

/** What mkfs.ext4 leaves at a new volume's root (a workspace home is one, spec §13.5): an empty home may hold it. */
const LOST_FOUND = 'lost+found';

export interface SeedOptions {
  home: string;
  identity: WorkspaceIdentity | null;
  /** The skeleton folder (production: /etc/skel); null = none. */
  skelDir: string | null;
  /** The public host for a password user's `user.email` (`emailHostOf`); unknown (default) = seeded at the first project start. */
  emailHost?: string | null;
  /** For the name of a `~/projects` moved aside (default the system clock). */
  now?: number;
}

/**
 * Seed the home; `seeded` tells whether a `.gitconfig` was written, `movedAside` names where a `~/projects` that
 * was no usable folder went (`projects.broken-<yyyymmddThhmmssZ>[-n]`), `needsEmailHost` that a password user has
 * no `.gitconfig` yet because the public host is not known (the caller seeds it with `seedGitConfig` later).
 */
export async function seedHome(o: SeedOptions): Promise<{ seeded: boolean; movedAside?: string; needsEmailHost?: true }> {
  await fsp.mkdir(o.home, { recursive: true });
  // a new home is the root of a new ext4 volume (spec §13.5): mkfs.ext4's lost+found does not make it a used one
  const before = (await fsp.readdir(o.home)).filter((n) => n !== LOST_FOUND);
  if (before.length === 0 && o.skelDir) await copySkeleton(o.skelDir, o.home);

  const projects = path.join(o.home, PROJECTS_DIR);
  const realHome = await fsp.realpath(o.home);
  let movedAside: string | undefined;
  if (!(await usableProjectsDir(projects, realHome))) {
    // a file, a dangling link, a link out of the home: never fatal — the supervisor must start, or the user has no
    // terminal left to repair it (finding #47). The entry itself (never a link's target) is moved aside.
    if (await fsp.lstat(projects).catch(() => null)) {
      const base = `${PROJECTS_DIR}.broken-${utcStamp(o.now ?? Date.now())}`;
      let name = base;
      for (let n = 2; await fsp.lstat(path.join(o.home, name)).catch(() => null); n++) {
        if (n > 1000) throw new Error(`~/${PROJECTS_DIR} is not a folder and cannot be moved aside`);
        name = `${base}-${n}`;
      }
      await fsp.rename(projects, path.join(o.home, name));
      movedAside = name;
    }
    await fsp.mkdir(projects, { mode: 0o755 });
  }

  const emailHost = o.emailHost ?? null;
  const seeded = o.identity ? await seedGitConfig({ home: o.home, identity: o.identity, emailHost }) : false;
  const out: { seeded: boolean; movedAside?: string; needsEmailHost?: true } = { seeded };
  if (movedAside !== undefined) out.movedAside = movedAside;
  if (!seeded && o.identity && workspaceEmail(o.identity, emailHost) === null && !(await exists(path.join(o.home, '.gitconfig')))) out.needsEmailHost = true;
  return out;
}

/** `~/projects` is a folder (or a link to one) whose real path lies inside the real home, not the home itself. */
async function usableProjectsDir(projects: string, realHome: string): Promise<boolean> {
  const real = await fsp.realpath(projects).catch(() => null);
  if (!real || real === realHome || !isInside(real, realHome)) return false;
  return (await fsp.stat(real).catch(() => null))?.isDirectory() ?? false;
}
