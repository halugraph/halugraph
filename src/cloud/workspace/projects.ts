/**
 * The project folders of a workspace (spec §13.1): `~/projects/<slug>/` with a `.hlg` file (so a project made
 * in a terminal appears in the dashboard), creation (`halugraph init`, in-process), rename, the trash
 * (`~/.halugraph-trash/<slug>-<yyyymmddThhmmssZ>/`, purged after 7 days or by "Empty trash").
 *
 * A project folder may be a symlink, but it is used only when its real path lies inside the real home
 * (`resolve`). Every slug passes `isValidSlug` before it becomes a path. The callers (supervisor.ts) hold a
 * per-slug lock around every change.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidSlug } from '../../shared/cloudNames';
import { parseHlgYaml } from '../../shared/yaml';
import { rmrf } from '../../server/fsutil';
import { initProject } from '../../server/init';
import { isInside } from '../../server/paths';
import type { Clock } from '../contracts';
import { PROJECTS_DIR, TRASH_DIR, TRASH_KEEP_MS, parseTrashEntryName, trashEntryName, type SupervisorErrorCode } from './protocol';

/** A refusal with an HTTP status (400 bad input, 404 missing, 409 wrong state). */
export class ProjectError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: SupervisorErrorCode | 'not-a-project',
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'ProjectError';
  }
}

export interface ProjectEntry {
  slug: string;
  /** Real path (inside the home). */
  root: string;
  name?: string;
}

export interface ProjectDirsOptions {
  home: string;
  clock: Clock;
  /** Environment for git (init's commit): HOME is the workspace home. */
  env?: NodeJS.ProcessEnv;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function lexists(p: string): Promise<boolean> {
  return fsp.lstat(p).then(
    () => true,
    () => false,
  );
}

export class ProjectDirs {
  readonly home: string;
  readonly projectsDir: string;
  readonly trashDir: string;
  private readonly clock: Clock;
  private readonly env: NodeJS.ProcessEnv | undefined;

  constructor(o: ProjectDirsOptions) {
    this.home = path.resolve(o.home);
    this.projectsDir = path.join(this.home, PROJECTS_DIR);
    this.trashDir = path.join(this.home, TRASH_DIR);
    this.clock = o.clock;
    this.env = o.env;
  }

  /** `~/projects/<slug>` as spelled (not resolved); throws 400 for an invalid slug. */
  entryPath(slug: string): string {
    if (!isValidSlug(slug)) throw new ProjectError(400, `"${slug.slice(0, 60)}" is not a valid project name`, 'bad-request');
    return path.join(this.projectsDir, slug);
  }

  /** The project's real folder when it is a project inside the home, else null. */
  async resolve(slug: string): Promise<string | null> {
    if (!isValidSlug(slug)) return null;
    try {
      const realHome = await fsp.realpath(this.home);
      const real = await fsp.realpath(path.join(this.projectsDir, slug));
      if (real === realHome || !isInside(real, realHome)) return null;
      if (!(await fsp.stat(real)).isDirectory()) return null;
      if (!(await fsp.stat(path.join(real, '.hlg'))).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  }

  /** The `name` of a project's `.hlg` (empty → undefined). */
  async readName(root: string): Promise<string | undefined> {
    try {
      const fh = await fsp.open(path.join(root, '.hlg'), 'r');
      try {
        const buf = Buffer.alloc(64 * 1024);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const name = parseHlgYaml(buf.subarray(0, bytesRead).toString('utf8')).value.name.trim();
        return name ? name.slice(0, 200) : undefined;
      } finally {
        await fh.close();
      }
    } catch {
      return undefined;
    }
  }

  /** Every project, sorted by slug. */
  async list(): Promise<ProjectEntry[]> {
    const names = await fsp.readdir(this.projectsDir).catch(() => [] as string[]);
    const found = await Promise.all(
      names.filter(isValidSlug).map(async (slug): Promise<ProjectEntry | null> => {
        const root = await this.resolve(slug);
        if (!root) return null;
        const name = await this.readName(root);
        return name === undefined ? { slug, root } : { slug, root, name };
      }),
    );
    return found.filter((p): p is ProjectEntry => p !== null).sort((a, b) => compareCodeUnits(a.slug, b.slug));
  }

  /** `halugraph init` into a staging folder, then renamed into place (never a half-made project). */
  async create(slug: string, o: { name?: string; description?: string }): Promise<string> {
    const target = this.entryPath(slug);
    if (await lexists(target)) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
    await fsp.mkdir(this.projectsDir, { recursive: true });
    const staging = path.join(this.projectsDir, `.creating-${slug}-${crypto.randomBytes(6).toString('hex')}`);
    try {
      await initProject(staging, { name: o.name?.trim() || slug, description: o.description ?? '', git: { env: this.env } });
      if (await lexists(target)) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
      await fsp.rename(staging, target);
    } catch (err) {
      await rmrf(staging).catch(() => undefined);
      throw err;
    }
    const root = await this.resolve(slug);
    if (!root) throw new ProjectError(500, `the new project "${slug}" cannot be found`);
    return root;
  }

  /** Rename `~/projects/<from>` (the entry itself — a symlink stays a symlink). The caller stopped its server. */
  async rename(from: string, to: string): Promise<void> {
    const src = this.entryPath(from);
    const dst = this.entryPath(to);
    if (!(await this.resolve(from))) throw new ProjectError(404, `no project named "${from}"`, 'not-found');
    if (from === to || (await lexists(dst))) throw new ProjectError(409, `a project named "${to}" already exists`, 'exists', 'Choose another name.');
    await fsp.rename(src, dst);
  }

  /** Move `~/projects/<slug>` to the trash; returns the trash entry's name. The caller stopped its server. */
  async trash(slug: string): Promise<string> {
    const src = this.entryPath(slug);
    if (!(await lexists(src))) throw new ProjectError(404, `no project named "${slug}"`, 'not-found');
    await fsp.mkdir(this.trashDir, { recursive: true });
    const base = trashEntryName(slug, this.clock.now());
    let name = base;
    for (let n = 2; await lexists(path.join(this.trashDir, name)); n++) {
      if (n > 1000) throw new ProjectError(409, 'the trash is crowded', 'exists', 'Empty the trash.');
      name = `${base}-${n}`;
    }
    await fsp.rename(src, path.join(this.trashDir, name));
    return name;
  }

  /** Remove trash entries older than 7 days (by their name; unparsable names by mtime). */
  async purgeTrash(): Promise<string[]> {
    const names = await fsp.readdir(this.trashDir).catch(() => [] as string[]);
    const removed: string[] = [];
    for (const name of names) {
      const p = path.join(this.trashDir, name);
      let at = parseTrashEntryName(name)?.at;
      if (at === undefined) {
        const st = await fsp.lstat(p).catch(() => null);
        if (!st) continue;
        at = st.mtimeMs;
      }
      if (this.clock.now() - at > TRASH_KEEP_MS) {
        await rmrf(p);
        removed.push(name);
      }
    }
    return removed;
  }

  async emptyTrash(): Promise<void> {
    const names = await fsp.readdir(this.trashDir).catch(() => [] as string[]);
    for (const name of names) await rmrf(path.join(this.trashDir, name));
  }
}
