/**
 * First-start seeding of a workspace home (spec §13.4): the skeleton (`/etc/skel`, only into an empty home),
 * `~/.gitconfig` with `user.name` (the GitHub name, else the login) and `user.email`
 * (`<id>+<login>@users.noreply.github.com`) when there is none yet, and `~/projects/` — a folder (or a link to
 * one) inside the home; anything else there (a file, a dangling link, a link out of the home) is moved aside to
 * `~/projects.broken-<yyyymmddThhmmssZ>` and a new folder made, so a broken entry never stops the workspace.
 *
 * The identity comes from the supervisor's flags (`--user-id`, `--login`, `--name`) or its environment
 * (`HALUGRAPH_USER_ID`, `HALUGRAPH_USER_LOGIN`, `HALUGRAPH_USER_NAME`); both are validated here.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import { normalizeLogin } from '../../shared/cloudNames';
import { isInside } from '../../server/paths';
import { runGit } from './gitExec';
import { PROJECTS_DIR, noreplyEmail, safeGitName, utcStamp } from './protocol';

export interface WorkspaceIdentity {
  /** Numeric GitHub id. */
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

export interface SeedOptions {
  home: string;
  identity: WorkspaceIdentity | null;
  /** The skeleton folder (production: /etc/skel); null = none. */
  skelDir: string | null;
  /** For the name of a `~/projects` moved aside (default the system clock). */
  now?: number;
}

/**
 * Seed the home; `seeded` tells whether a `.gitconfig` was written, `movedAside` names where a `~/projects` that
 * was no usable folder went (`projects.broken-<yyyymmddThhmmssZ>[-n]`).
 */
export async function seedHome(o: SeedOptions): Promise<{ seeded: boolean; movedAside?: string }> {
  await fsp.mkdir(o.home, { recursive: true });
  const before = await fsp.readdir(o.home);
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

  let seeded = false;
  const gitconfig = path.join(o.home, '.gitconfig');
  const exists = await fsp.lstat(gitconfig).then(
    () => true,
    () => false,
  );
  if (!exists && o.identity) {
    const name = o.identity.name ? safeGitName(o.identity.name) || o.identity.login : o.identity.login;
    for (const [key, value] of [
      ['user.name', name],
      ['user.email', noreplyEmail(o.identity.id, o.identity.login)],
    ] as const) {
      const r = await runGit(['config', '--file', gitconfig, key, value], { cwd: o.home });
      if (r.code !== 0) throw new Error(`git config ${key} failed: ${r.stderr.trim()}`);
    }
    seeded = true;
  }
  return movedAside === undefined ? { seeded } : { seeded, movedAside };
}

/** `~/projects` is a folder (or a link to one) whose real path lies inside the real home, not the home itself. */
async function usableProjectsDir(projects: string, realHome: string): Promise<boolean> {
  const real = await fsp.realpath(projects).catch(() => null);
  if (!real || real === realHome || !isInside(real, realHome)) return false;
  return (await fsp.stat(real).catch(() => null))?.isDirectory() ?? false;
}
