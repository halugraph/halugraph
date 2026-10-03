/**
 * The project folders of a workspace (spec §13.1): `~/projects/<slug>/` with a `.hlg` file (so a project made
 * in a terminal appears in the dashboard), creation (`halugraph init`, in-process; or a clone of a template, spec
 * §13.8, templates.ts; *(M7, zip)* or an uploaded `.zip`, spec §13.15, zipImport.ts), rename, the trash
 * (`~/.halugraph-trash/<slug>-<yyyymmddThhmmssZ>/`, purged after 7 days by that name, or by "Empty trash"; a
 * trash that is a link or a file is never followed: purge and empty do nothing, trash refuses with 409).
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
import type { Clock, TemplateSource } from '../contracts';
import { ProjectError } from './projectError';
import { applyTemplateHlg, cloneTemplate, type TemplateLimits } from './templates';
import type { ZipWarning } from '../../shared/zipRules';
import { importZip, type ZipImportOptions, type ZipImportResult } from './zipImport';
import { PROJECTS_DIR, TRASH_DIR, TRASH_KEEP_MS, parseTrashEntryName, trashEntryName } from './protocol';

// a leaf module (templates.ts uses it too, and projects.ts uses templates.ts); re-exported for the callers
export { ProjectError };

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

/**
 * A staging folder under `~/projects` (`.import-<slug>-<12 hex>`, `.creating-<slug>-<12 hex>`,
 * `.template-<slug>-<12 hex>`, *(M7, zip)* `.upload-<slug>-<12 hex>`); only these are swept.
 */
export const STAGING_RE = /^\.(?:import|creating|template|upload)-(.+)-[0-9a-f]{12}$/;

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

  /** A fresh staging folder name under `~/projects` for an import, a create or a template of `slug` (not created here). */
  stagingPath(kind: 'import' | 'creating' | 'template' | 'upload', slug: string): string {
    if (!isValidSlug(slug)) throw new ProjectError(400, `"${slug.slice(0, 60)}" is not a valid project name`, 'bad-request');
    return path.join(this.projectsDir, `.${kind}-${slug}-${crypto.randomBytes(6).toString('hex')}`);
  }

  /**
   * Staging folders a crash left behind (finding #49): real folders (never a link) under `~/projects` whose name
   * `stagingPath` gives. The supervisor lists them before it listens (so an import that starts afterwards is
   * never among them) and removes them in the background.
   */
  async stagingLeftovers(): Promise<string[]> {
    const names = await fsp.readdir(this.projectsDir).catch(() => [] as string[]);
    const out: string[] = [];
    for (const name of names.sort(compareCodeUnits)) {
      const m = STAGING_RE.exec(name);
      if (!m || !isValidSlug(m[1])) continue;
      const p = path.join(this.projectsDir, name);
      const st = await fsp.lstat(p).catch(() => null);
      if (st?.isDirectory()) out.push(p);
    }
    return out;
  }

  /** `halugraph init` into a staging folder, then renamed into place (never a half-made project). */
  async create(slug: string, o: { name?: string; description?: string }): Promise<string> {
    const target = this.entryPath(slug);
    if (await lexists(target)) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
    await fsp.mkdir(this.projectsDir, { recursive: true });
    const staging = this.stagingPath('creating', slug);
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

  /**
   * A new project from a template (spec §13.8): `cloneTemplate` into a staging folder `.template-<slug>-<12 hex>`, the
   * dialog's title / description into `.hlg` (`applyTemplateHlg`, committed as the workspace user), then renamed into
   * place. A taken name (before, or one that appeared during the download) is 409 `exists`; a full disk 507 `full`; any
   * failure removes the staging folder. The caller holds the slug's lock. `clone` is a seam for tests.
   */
  async createFromTemplate(
    slug: string,
    r: { name?: string; description?: string; template: TemplateSource },
    o: { signal?: AbortSignal; limits?: Partial<TemplateLimits>; clone?: typeof cloneTemplate } = {},
  ): Promise<string> {
    const target = this.entryPath(slug);
    const taken = () => new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
    if (await lexists(target)) throw taken();
    await fsp.mkdir(this.projectsDir, { recursive: true });
    const staging = this.stagingPath('template', slug);
    try {
      await (o.clone ?? cloneTemplate)({ source: r.template, dest: staging, env: this.env, ...(o.signal ? { signal: o.signal } : {}), ...(o.limits ? { limits: o.limits } : {}) });
      await applyTemplateHlg(staging, { slug, templateId: r.template.id, ...(r.name !== undefined ? { name: r.name } : {}), ...(r.description !== undefined ? { description: r.description } : {}), env: this.env });
      if (await lexists(target)) throw taken();
      await fsp.rename(staging, target);
    } catch (err) {
      await rmrf(staging).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new ProjectError(507, 'the workspace is full: the template does not fit', 'full', 'Free some space (empty the trash, remove old builds), then try again.');
      throw err;
    }
    const root = await this.resolve(slug);
    if (!root) throw new ProjectError(500, `the new project "${slug}" cannot be found`);
    return root;
  }

  /**
   * *(M7, zip; spec §13.15)* A new project from an uploaded `.zip`: `importZip` (zipImport.ts) into a staging folder
   * `.upload-<slug>-<12 hex>`, then renamed into place. A taken name (before, or one that appeared meanwhile) is 409
   * `exists`; a full disk 507 `full`; any failure removes the staging folder. The caller holds the slug's lock and removes
   * the upload. `importZip` is a seam for tests.
   */
  async createFromZip(
    slug: string,
    r: { name?: string; description?: string; zipFile: string; file: string },
    o: { signal?: AbortSignal; importZip?: (o: ZipImportOptions) => Promise<ZipImportResult>; importOptions?: Partial<ZipImportOptions> } = {},
  ): Promise<{ root: string; warnings: ZipWarning[]; warningsTotal?: number }> {
    const target = this.entryPath(slug);
    const taken = () => new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
    if (await lexists(target)) throw taken();
    await fsp.mkdir(this.projectsDir, { recursive: true });
    const staging = this.stagingPath('upload', slug);
    let warnings: ZipWarning[];
    let warningsTotal: number | undefined;
    try {
      const result = await (o.importZip ?? importZip)({
        zipFile: r.zipFile,
        staging,
        slug,
        file: r.file,
        env: this.env,
        ...(r.name !== undefined ? { name: r.name } : {}),
        ...(r.description !== undefined ? { description: r.description } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
        ...o.importOptions,
      });
      warnings = result.warnings;
      warningsTotal = result.warningsTotal;
      if (await lexists(target)) throw taken();
      await fsp.rename(staging, target);
    } catch (err) {
      await rmrf(staging).catch(() => undefined);
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new ProjectError(507, 'the workspace is full: the .zip does not fit', 'full', 'Free some space (empty the trash, remove old builds), then try again.');
      throw err;
    }
    const root = await this.resolve(slug);
    if (!root) throw new ProjectError(500, `the new project "${slug}" cannot be found`);
    return { root, warnings, ...(warningsTotal !== undefined ? { warningsTotal } : {}) };
  }

  /** Rename `~/projects/<from>` (the entry itself — a symlink stays a symlink). The caller stopped its server. */
  async rename(from: string, to: string): Promise<void> {
    const src = this.entryPath(from);
    const dst = this.entryPath(to);
    if (!(await this.resolve(from))) throw new ProjectError(404, `no project named "${from}"`, 'not-found');
    if (from === to || (await lexists(dst))) throw new ProjectError(409, `a project named "${to}" already exists`, 'exists', 'Choose another name.');
    await fsp.rename(src, dst);
  }

  /**
   * `~/.halugraph-trash` when it is a real folder (never a symlink, never a file), else null — the trash is
   * only ever read, filled or purged through a folder of the home itself (finding #46: a link to the home made
   * the purge delete `~/projects` and `~/.claude`).
   */
  async realTrashDir(): Promise<string | null> {
    const st = await fsp.lstat(this.trashDir).catch(() => null);
    return st?.isDirectory() ? this.trashDir : null;
  }

  /** Move `~/projects/<slug>` to the trash; returns the trash entry's name. The caller stopped its server. */
  async trash(slug: string): Promise<string> {
    const src = this.entryPath(slug);
    if (!(await lexists(src))) throw new ProjectError(404, `no project named "${slug}"`, 'not-found');
    if (!(await lexists(this.trashDir))) await fsp.mkdir(this.trashDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    if (!(await this.realTrashDir())) throw new ProjectError(409, `~/${TRASH_DIR} is not a folder (a link or a file), so nothing is moved there`, undefined, `Move ~/${TRASH_DIR} away in a terminal, then trash the project again.`);
    const base = trashEntryName(slug, this.clock.now());
    let name = base;
    for (let n = 2; await lexists(path.join(this.trashDir, name)); n++) {
      if (n > 1000) throw new ProjectError(409, 'the trash is crowded', 'exists', 'Empty the trash.');
      name = `${base}-${n}`;
    }
    await fsp.rename(src, path.join(this.trashDir, name));
    return name;
  }

  /**
   * Remove trash entries older than 7 days — only names `trash` gives (`<slug>-<yyyymmddThhmmssZ>[-n]`), by the
   * time in the name; anything else in the trash stays. Nothing when the trash is no real folder.
   */
  async purgeTrash(): Promise<string[]> {
    const trash = await this.realTrashDir();
    if (!trash) return [];
    const names = await fsp.readdir(trash).catch(() => [] as string[]);
    const removed: string[] = [];
    for (const name of names) {
      const at = parseTrashEntryName(name)?.at;
      if (at === undefined || this.clock.now() - at <= TRASH_KEEP_MS) continue;
      await rmrf(path.join(trash, name));
      removed.push(name);
    }
    return removed;
  }

  /** "Empty trash": every entry of the trash folder (a link inside is removed, never followed); nothing when the trash is no real folder. */
  async emptyTrash(): Promise<void> {
    const trash = await this.realTrashDir();
    if (!trash) return;
    const names = await fsp.readdir(trash).catch(() => [] as string[]);
    for (const name of names) await rmrf(path.join(trash, name));
  }
}
