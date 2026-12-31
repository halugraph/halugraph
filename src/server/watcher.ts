/**
 * File watcher for a project (spec §5.5): chokidar on `graphs/`, `nodes/` and `.hlg`, mapped to
 * FileChange records, with echo suppression (changes whose content matches what the ProjectStore wrote
 * within the last 2 s are dropped) and coalescing within a debounce window.
 *
 * The project root itself is watched with a filter (instead of the three paths), so folders that are
 * deleted and re-created, or do not exist yet, keep being watched.
 *
 * Native events do not arrive for changes made on the other side of a network / VM file system (e.g. a
 * Windows editor saving into a WSL2 `/mnt/c/…` project, NFS, SMB), so the watcher polls by default when
 * the project lives on such a mount (see pollingFilesystem): on Linux by /proc/mounts; on Windows for UNC
 * paths — network shares (`\\server\share`, also a mapped drive letter, which resolves to one) and WSL
 * (`\\wsl$\…`, `\\wsl.localhost\…`). The server can force either mode: `--poll` / `HALUGRAPH_POLL=1` →
 * polling, `--no-poll` / `HALUGRAPH_POLL=0` → native events (passed in as `usePolling`).
 *
 * Windows: chokidar uses native `fs.watch` (ReadDirectoryChangesW) there; paths arrive with `\` and are
 * made project-relative with `/` (relPath) before anything else looks at them.
 *
 * *(M3)* Files directly in `assets/` (attachments, spec §12; not dot files, temp files or sub-folders) are
 * watched too. They are no FileChange: any add / change / unlink calls `onAssets` (debounced like the
 * changes), and the server re-reads the asset listing (AssetIndex.refresh → a state broadcast when it
 * changed — the server's own uploads and cleanups are already in the listing, so they broadcast nothing).
 *
 * *(atto view, spec §15.1)* A program in `atto/` likewise calls `onAtto`: the server never writes there, so there is no echo. A folder in `atto/`
 * that is a link is not followed (it could lead to the whole disk).
 *
 * chokidar drops every further `change` of a path for 50 ms after it emitted one (no trailing event).
 * When that one event was the server's own write (suppressed as an echo), an external edit landing in
 * the window would be lost — so a suppressed echo is re-read once after ECHO_RECHECK_MS and reported
 * as a `change` if the file no longer holds the server's LAST write of it (ProjectStore.isLatestOwnWrite).
 * Any own write within the window counts as an echo at first (the watcher reads files late, possibly
 * between two quick server writes), but only the last one is the state the server left: an external
 * revert to an earlier version is reported by the re-check. The store records a write before the file
 * changes, so a re-check waits while one is in flight (ProjectStore.isWriting) and reads again when one
 * was recorded during its read (ProjectStore.ownWriteVersion). Likewise a delete event
 * matching an own delete is an echo only while the server's last word was that delete or the file
 * exists again.
 *
 * An outside change the watcher reported is the file's state from then on: the server's own writes before
 * it are no echoes any more. So per path the watcher remembers the store's ownWriteVersion when it reported
 * an outside change / delete, and a read (or a delete) matches an own write only when the server wrote the
 * path after that (`ownSinceReported`). Otherwise the UI saving A, the agent writing B (reported), then
 * `git checkout` / the agent's undo putting A back within the window was taken for the save's echo — the
 * UI kept showing B while the disk held A.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { watch } from 'chokidar';
import { entityNameFromRelPath, isValidEntityName } from '../shared/names';
import { ASSETS_DIR, type FileChange, type FileKind } from '../shared/types';
import { ATTO_DIR, ATTO_EXT, attoNameOf } from './atto';
import { isTempFile } from './fsutil';
import { GRAPHS_DIR, NODES_DIR, HLG_FILE, canonicalRoot, existingEntityFiles, isInside, relPath, stripWin32Prefix } from './paths';
import type { ProjectStore } from './store';

export interface WatchOptions {
  /** Coalescing window in ms, measured from the first change of a batch (default 100). */
  debounceMs?: number;
  /**
   * Poll instead of using native events. Default: true when the project is on a network / VM file
   * system (pollingFilesystem), else false.
   */
  usePolling?: boolean;
  /** Called with watcher errors (default: ignored). */
  onError?: (err: Error) => void;
  /** Called (debounced) when a file directly in `assets/` was added, changed or removed. */
  onAssets?: () => void;
  /** *(atto view, spec §15.1)* Called (debounced) with the project-relative paths of the programs in `atto/` that were added, changed or removed. */
  onAtto?: (files: string[]) => void;
}

export interface ProjectWatcher {
  /** Stop watching; no callback is made afterwards. Idempotent. */
  close(): Promise<void>;
  /** Resolves once the initial scan is done (or the watcher was closed). */
  ready: Promise<void>;
}

/** Re-read a suppressed own write after chokidar's 50 ms per-path change throttle has passed. */
export const ECHO_RECHECK_MS = 80;

/** File system types whose remote-side changes never reach inotify. */
const POLLED_FILESYSTEMS = new Set(['9p', 'drvfs', 'nfs', 'nfs4', 'cifs', 'smb3', 'smbfs', 'fuse.sshfs', 'vboxsf', 'prl_fs']);

function readProcMounts(): string {
  try {
    return fs.readFileSync('/proc/mounts', 'utf8');
  } catch {
    return ''; // not Linux
  }
}

/** Undo the octal escapes of /proc/mounts (`\040` = space). */
function unescapeMountPath(p: string): string {
  return p.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

/**
 * Why a Windows project path needs polling, or null (pure): `wsl` for the WSL file system
 * (`\\wsl$\<distro>\…`, `\\wsl.localhost\<distro>\…` — events from the Linux side never reach Windows),
 * `unc` for any other UNC path (a network share: SMB does not deliver every change). `\\?\` / `\\.\`
 * prefixes are seen through; drive paths (`C:\…`) → null.
 */
export function windowsPollingReason(root: string): string | null {
  const p = stripWin32Prefix(root);
  const m = /^[\\/]{2}([^\\/?.][^\\/]*)[\\/]/.exec(p) ?? /^[\\/]{2}([^\\/?.][^\\/]*)$/.exec(p);
  if (!m) return null;
  const host = m[1].toLowerCase();
  return host === 'wsl$' || host === 'wsl.localhost' ? 'wsl' : 'unc';
}

/**
 * Windows: the real location of a drive path (a mapped network drive resolves to its UNC path), else
 * `root`. A UNC path is taken as it is — resolving one on an unreachable host blocks for the SMB timeout.
 */
function realWindowsPath(root: string): string {
  if (!/^[A-Za-z]:[\\/]/.test(root)) return root;
  try {
    return fs.realpathSync.native(root);
  } catch {
    return root;
  }
}

/**
 * The type of the network / VM file system `root` lives on (9p, drvfs, nfs, cifs, …; on Windows `unc` or
 * `wsl`, see windowsPollingReason), or null when native file events work there. `mounts` is the text of
 * /proc/mounts (read when omitted; empty on other platforms). The longest mount point containing `root`
 * decides. `platform` (default: this one) picks the rules; for another platform than this one, `root` is
 * taken as it is (not resolved on this machine).
 */
export function pollingFilesystem(root: string, mounts?: string, platform: NodeJS.Platform = process.platform): string | null {
  const here = platform === process.platform;
  if (platform === 'win32') return windowsPollingReason(here ? realWindowsPath(path.resolve(root)) : root);
  const resolved = here ? canonicalRoot(root) : path.posix.resolve(root);
  mounts ??= here ? readProcMounts() : '';
  let best: { mount: string; type: string } | null = null;
  for (const line of mounts.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const mount = unescapeMountPath(fields[1]);
    const inside = resolved === mount || resolved.startsWith(mount.endsWith('/') ? mount : `${mount}/`);
    if (inside && (!best || mount.length > best.mount.length)) best = { mount, type: fields[2] };
  }
  return best && POLLED_FILESYSTEMS.has(best.type) ? best.type : null;
}

/** What a path inside the project is, or null when the watcher does not care about it. */
export function classifyProjectPath(root: string, abs: string): { kind: FileKind; name: string } | null {
  const rel = relPath(root, abs);
  if (rel === HLG_FILE) return { kind: 'project', name: '' };
  const segments = rel.split('/');
  const top = segments[0];
  if ((top !== GRAPHS_DIR && top !== NODES_DIR) || segments.length < 2) return null;
  const rest = segments.slice(1);
  if (rest.some((s) => s.startsWith('.')) || isTempFile(rest[rest.length - 1])) return null;
  const name = entityNameFromRelPath(rest.join('/'));
  if (name === null || !isValidEntityName(name)) return null;
  return { kind: top === GRAPHS_DIR ? 'graph' : 'node', name };
}

/**
 * Merge two changes of the same entity within one window: add+change → add, add+unlink → nothing (null),
 * unlink+add / unlink+change / change+add → change, otherwise the later one.
 */
export function mergeChange(prev: FileChange, next: FileChange): FileChange | null {
  const [a, b] = [prev.event, next.event];
  if (a === 'add' && b === 'unlink') return null;
  if (a === 'add' && b !== 'unlink') return { ...next, event: 'add' };
  if (a === 'unlink' && b !== 'unlink') return { ...next, event: 'change' };
  if (a === 'change' && b === 'add') return { ...next, event: 'change' };
  return next;
}

/** A file directly in `assets/` that the asset listing may contain (not a dot / temp file, not deeper). */
export function isAssetsPath(root: string, abs: string): boolean {
  const segments = relPath(root, abs).split('/');
  return segments.length === 2 && segments[0] === ASSETS_DIR && !segments[1].startsWith('.') && !isTempFile(segments[1]);
}

/** After a new folder in `atto/`: soon, and once more for a busy machine. */
const NEW_FOLDER_LOOKS_MS = [200, 2000];

/**
 * After the last word on a program in `atto/`, once more. chokidar says nothing of a write that comes less than 50 ms after one that it
 * told, so the last of several quick writes can be one of those.
 */
const ATTO_LAST_LOOK_MS = 250;

/** A link that leads to something else than a file. */
function isLinkedFolder(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink() && !fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Should chokidar skip this path? Only `.hlg`, `graphs/**`, `nodes/**`, `atto/**` and files directly in `assets/` are of interest. */
function ignoredPath(root: string, p: string, stats?: { isFile(): boolean }): boolean {
  if (!isInside(p, root)) return true;
  const rel = relPath(root, p);
  if (rel === '') return false;
  const segments = rel.split('/');
  const top = segments[0];
  if (top === ASSETS_DIR) return segments.length > 2 || (segments.length === 2 && !isAssetsPath(root, p));
  if (top === ATTO_DIR) {
    if (segments.slice(1).some((s) => s.startsWith('.')) || isTempFile(rel)) return true;
    if (isLinkedFolder(p)) return true;
    return segments.length > 1 && rel.endsWith(ATTO_EXT) ? attoNameOf(rel) === null : stats?.isFile() === true;
  }
  if (segments.length === 1) return !(top === HLG_FILE || top === GRAPHS_DIR || top === NODES_DIR);
  if (top !== GRAPHS_DIR && top !== NODES_DIR) return true;
  const last = segments[segments.length - 1];
  if (segments.slice(1).some((s) => s.startsWith('.')) || isTempFile(last)) return true;
  if (stats?.isFile() && !/\.ya?ml$/.test(last)) return true;
  return false;
}

/**
 * Watch `root` and call `onChanges` with coalesced external changes (never with an empty list).
 * Changes the store made itself (see ProjectStore.isOwnWrite) are not reported.
 */
export function watchProject(root: string, store: ProjectStore, onChanges: (changes: FileChange[]) => void, opts: WatchOptions = {}): ProjectWatcher {
  const abs = path.resolve(root);
  const debounceMs = opts.debounceMs ?? 100;
  const pending = new Map<string, FileChange>();
  const rechecks = new Map<string, NodeJS.Timeout>();
  /** Per absolute path: the store's ownWriteVersion when the watcher last reported an outside change of it. */
  const reportedAt = new Map<string, number>();
  let timer: NodeJS.Timeout | null = null;
  let assetsTimer: NodeJS.Timeout | null = null;
  let attoTimer: NodeJS.Timeout | null = null;
  const attoFiles = new Set<string>();
  let attoLooks: NodeJS.Timeout[] = [];
  const attoLate = new Set<string>();
  let attoLateTimer: NodeJS.Timeout | null = null;
  let closed = false;

  /** A file in assets/ changed: tell the server once per debounce window. */
  function assetsChanged(file: string): boolean {
    if (!isAssetsPath(abs, file)) return false;
    if (!closed && opts.onAssets && !assetsTimer) {
      assetsTimer = setTimeout(() => {
        assetsTimer = null;
        if (!closed) opts.onAssets?.();
      }, debounceMs);
    }
    return true;
  }

  /** A program in atto/ changed: tell the server once per debounce window which ones. */
  function attoChanged(file: string): boolean {
    const rel = relPath(abs, file);
    if (attoNameOf(rel) === null) return false;
    attoFiles.add(rel);
    attoLate.add(rel);
    if (attoLateTimer) clearTimeout(attoLateTimer);
    if (!closed && opts.onAtto) {
      attoLateTimer = setTimeout(() => {
        attoLateTimer = null;
        const files = [...attoLate];
        attoLate.clear();
        if (!closed) opts.onAtto?.(files);
      }, debounceMs + ATTO_LAST_LOOK_MS);
    }
    if (!closed && opts.onAtto && !attoTimer) {
      attoTimer = setTimeout(() => {
        attoTimer = null;
        const files = [...attoFiles];
        attoFiles.clear();
        if (!closed) opts.onAtto?.(files);
      }, debounceMs);
    }
    return true;
  }
  /** chokidar lists a new folder and then starts to watch it; what is written between the two it never tells. The listing looks at the disk itself, so look again. */
  function attoFolderAdded(dir: string): void {
    const rel = relPath(abs, dir);
    if (closed || !opts.onAtto || (rel !== ATTO_DIR && !rel.startsWith(`${ATTO_DIR}/`))) return;
    for (const t of attoLooks) clearTimeout(t);
    attoLooks = NEW_FOLDER_LOOKS_MS.map((ms) => setTimeout(() => void (closed || opts.onAtto?.([])), ms));
  }
  const elsewhere = (file: string) => assetsChanged(file) || attoChanged(file);

  const watcher = watch(abs, {
    ignoreInitial: true,
    persistent: true,
    usePolling: opts.usePolling ?? pollingFilesystem(abs) !== null,
    interval: 100,
    ignored: (p: string, stats?: { isFile(): boolean }) => ignoredPath(abs, p, stats),
  });

  function flush(): void {
    timer = null;
    if (closed || pending.size === 0) return;
    const changes = [...pending.values()];
    pending.clear();
    onChanges(changes);
  }

  /** The server wrote / deleted `file` since the watcher last reported an outside change of it (`version`: read before looking at the file). */
  function ownSinceReported(file: string, version: number): boolean {
    const at = reportedAt.get(path.resolve(file));
    return at === undefined || version !== at;
  }

  /** Report an outside change of `file`, seen while the store's own write version of it was `version`. */
  function report(file: string, version: number, change: FileChange): void {
    if (closed) return;
    reportedAt.set(path.resolve(file), version);
    push(change);
  }

  function push(change: FileChange): void {
    if (closed) return;
    const key = `${change.kind}:${change.name}`;
    const prev = pending.get(key);
    const merged = prev ? mergeChange(prev, change) : change;
    if (merged) pending.set(key, merged);
    else pending.delete(key);
    if (!timer && pending.size > 0) timer = setTimeout(flush, debounceMs);
  }

  async function onUpsert(file: string, event: 'add' | 'change'): Promise<void> {
    const target = classifyProjectPath(abs, file);
    if (!target || closed) return;
    // taken before the read: if the server writes the file meanwhile, its write stays an echo after the report
    const version = store.ownWriteVersion(file);
    let content: Buffer | null;
    try {
      content = await fsp.readFile(file);
    } catch {
      content = null; // already gone again
    }
    if (content === null) return onUnlink(file);
    if (ownSinceReported(file, store.ownWriteVersion(file)) && store.isOwnWrite(file, content)) {
      recheckEcho(file);
      return;
    }
    report(file, version, { ...target, event });
  }

  /** See the module header: report an external edit that chokidar's change throttle swallowed. */
  function recheckEcho(file: string): void {
    if (closed || rechecks.has(file)) return;
    const t = setTimeout(async () => {
      rechecks.delete(file);
      const target = classifyProjectPath(abs, file);
      if (closed || !target) return;
      // an own write / delete of it is under way: judge the file once it landed (the file still shows
      // the previous own write, which is not the latest one — that is no change)
      if (store.isWriting(file)) return recheckEcho(file);
      const version = store.ownWriteVersion(file);
      const content = await fsp.readFile(file).catch(() => null);
      if (closed) return;
      // the server wrote / deleted it while we read: what we read may predate that → read again
      if (store.isWriting(file) || store.ownWriteVersion(file) !== version) return recheckEcho(file);
      // gone → chokidar reports the unlink itself; still what the server left there → nothing happened
      // (unless an outside change was reported since that write: then the file changed back to it)
      if (content === null || (ownSinceReported(file, version) && store.isLatestOwnWrite(file, content))) return;
      report(file, version, { ...target, event: 'change' });
    }, ECHO_RECHECK_MS);
    rechecks.set(file, t);
  }

  /**
   * A delete event that matches an own delete: ours unless the server re-created the file since and it is
   * gone now — a re-creation still being written (recorded, not landed: `isWriting`) counts as there (the
   * event can arrive in that gap, seen on Windows; whatever else deleted it, the server's write wins).
   */
  function isOwnDelete(file: string): boolean {
    if (!ownSinceReported(file, store.ownWriteVersion(file)) || !store.isOwnWrite(file, null)) return false;
    return store.isLatestOwnWrite(file, null) || fs.existsSync(file) || store.isWriting(file);
  }

  function onUnlink(file: string): void {
    const target = classifyProjectPath(abs, file);
    if (!target || closed || isOwnDelete(file)) return;
    const version = store.ownWriteVersion(file);
    if (target.kind !== 'project') {
      // the other extension of the same name may still exist (x.yml + x.yaml) → the entity changed
      let remaining: string[] = [];
      try {
        remaining = existingEntityFiles(abs, target.kind, target.name);
      } catch {
        remaining = [];
      }
      if (remaining.length) {
        report(file, version, { ...target, event: 'change' });
        return;
      }
    }
    report(file, version, { ...target, event: 'unlink' });
  }

  watcher.on('add', (file: string) => void (elsewhere(file) || onUpsert(file, 'add')));
  watcher.on('change', (file: string) => void (elsewhere(file) || onUpsert(file, 'change')));
  watcher.on('unlink', (file: string) => void (elsewhere(file) || onUnlink(file)));
  watcher.on('addDir', attoFolderAdded);
  watcher.on('error', (err: unknown) => opts.onError?.(err instanceof Error ? err : new Error(String(err))));

  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => (resolveReady = resolve));
  watcher.once('ready', () => resolveReady());

  let closing: Promise<void> | null = null;
  return {
    ready,
    close(): Promise<void> {
      if (!closing) {
        closed = true;
        if (timer) clearTimeout(timer);
        timer = null;
        if (assetsTimer) clearTimeout(assetsTimer);
        assetsTimer = null;
        if (attoTimer) clearTimeout(attoTimer);
        attoTimer = null;
        if (attoLateTimer) clearTimeout(attoLateTimer);
        attoLateTimer = null;
        for (const t of attoLooks) clearTimeout(t);
        for (const t of rechecks.values()) clearTimeout(t);
        rechecks.clear();
        pending.clear();
        reportedAt.clear();
        closing = watcher.close().finally(() => resolveReady());
      }
      return closing;
    },
  };
}
