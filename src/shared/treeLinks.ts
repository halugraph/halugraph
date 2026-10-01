/**
 * *(M7, spec §13.8, D7)* The symbolic links of a git tree that would lead out of a folder once checked out — ONE
 * rule for the project server's pull (`src/server/gitRemote.ts` `escapingLinks`, used by `gitRoutes.ts`) and the
 * supervisor's import (`src/cloud/workspace/gitOps.ts` `cloneBundle`). Pure: no Node, no DOM.
 *
 * `checkTreeLinks(links, {prefix})`: every link of the tree as `{path, target}` BYTE strings (one character per byte,
 * `Buffer#toString('latin1')`), so a name that is not UTF-8 keeps its identity; `prefix` is the folder that must not
 * be left (the project folder relative to the repository top, `''` or `a/b/`). A link is refused
 * (`LinkProblem.reason`) when
 *
 *  - its target is empty, holds a NUL byte, or is longer than 4095 bytes (Linux cannot create it);
 *  - *(round 5)* a part of its name or of its target is longer than 255 bytes (`MAX_NAME_BYTES`) — refused before any
 *    normalization, which is quadratic on a run of combining marks. Linux and macOS cannot create or look up such a
 *    name (NAME_MAX); a Windows (NTFS) name may hold 255 UTF-16 units, up to 765 UTF-8 bytes, but the project must
 *    open on every platform (spec §10), so such a link is refused there too — a refusal only stops the pull or the
 *    import, it never lets a link through. A long part of the link's name that is exactly the matching part of
 *    `prefix` (a Windows project folder of a long name) is the folder itself, not a problem; any other long part
 *    where `prefix` goes is refused (it might fold to the folder's name);
 *  - its target is absolute (`/…`, `C:…`), holds a backslash (a folder separator on Windows, a name character
 *    elsewhere: no one reading covers both), names a stream or a drive (`:` in a component) or a Windows short name
 *    (`GIT~1`, 8.3) — Windows reads both as another file's name; its own name holds a backslash;
 *  - its name equals another link's once letter case, Unicode form (NFC / NFD), trailing dots / spaces and the code
 *    points HFS+ ignores are — a case-insensitive file system (Windows, macOS, WSL's `/mnt/c`, a casefolded ext4) keeps only one of
 *    them, and which one depends on the order of the checkout, so neither can be checked (refused on every
 *    platform: the project must also open on Windows, spec §10);
 *  - the folder `prefix` itself, or a folder above it, is the link;
 *  - its target leaves `prefix` when resolved the way ANY platform might resolve it. From the link's own folder,
 *    each `/`-separated component: `.` stays, `..` goes up (above `prefix` is leaving it — also when the
 *    walk would come back in later), a name goes down. A name that is a link of the tree (folded as above) is
 *    followed — its target resolved from ITS folder, once per link (memoized) — AND also taken as a plain folder: Windows resolves a target's `..` lexically, and a case-insensitive file
 *    system may hold a folder of that name instead of the link. A name of dots and spaces only (`...`, `.. `) is
 *    taken as `.`, as `..` and as a name. Every alternative is followed; the link is refused when ANY leaves. A
 *    loop, a chain of more than 40 links, or a link leading through a refused link is refused too.
 *
 * The work is bounded whatever the tree: a position is a (node of a trie of the links' folders, depth below it)
 * pair — no path string is built per step —, each link is resolved once, and a tree with more than
 * `MAX_TREE_LINKS` links or whose check takes more than `MAX_LINK_STEPS` steps (across all links) is refused as a
 * whole (`TreeLinkCheck.refused`). *(round 5)* Folding a name the check has not folded yet costs its length in
 * bytes of the same budget (one step per position per target part otherwise), so names of combining marks cannot
 * buy unbounded normalization either; *(round 6)* only a name that needs Unicode normalization (a byte over 0x7f)
 * pays its length, an ASCII name one step per 8 bytes (`foldCost`), so a tree of 20 000 links with long ASCII names
 * still passes.
 *
 * `LsTreeLinkReader` / `BlobBatchReader`: linear, bounded readers of `git ls-tree -r -z` and `git cat-file --batch`
 * output, so the listing of a hostile tree (a path or a link blob of many MB, too many links) costs neither
 * quadratic copying nor unbounded memory — a listing past its limits refuses the tree (`refused`). `bytesToText` turns a byte string into text for a message.
 */

/** The most links a tree may have (a listing stops reading after one more). */
export const MAX_TREE_LINKS = 20_000;
/** The most resolution steps across all links of one tree. */
export const MAX_LINK_STEPS = 1_000_000;
/** The longest link target, in bytes (Linux: PATH_MAX − 1). A reader keeps one byte more, so "longer" shows. */
export const MAX_LINK_TARGET_BYTES = 4095;
/** The longest part of a link's name or target, in bytes (NAME_MAX of Linux and macOS; see the module header). */
export const MAX_NAME_BYTES = 255;
/** The longest chain of links followed (Linux follows 40). */
export const MAX_LINK_HOPS = 40;
/** The longest name (path) of one link, in bytes (Windows long paths: 32 767 characters), … */
export const MAX_LINK_PATH_BYTES = 32_768;
/** … and of all of a tree's link names together. A listing beyond either refuses the tree. */
export const MAX_TREE_LINK_BYTES = 16 * 1024 * 1024;

/** A symbolic link of a tree: its path from the repository top (`/`-separated) and its target, as byte strings. */
export interface TreeLink {
  path: string;
  target: string;
}

export interface LinkProblem {
  path: string;
  target: string;
  reason: string;
}

export interface TreeLinkCheck {
  /** The refused links, sorted by path (bytes). */
  problems: LinkProblem[];
  /** Set when the whole tree is refused (too many links, too much work); `problems` may then be incomplete. */
  refused: string | null;
}

export interface TreeLinkOptions {
  /** The folder that must not be left, relative to the repository top: `''` (default) or `a/b/` (bytes). */
  prefix?: string;
  /** Default `MAX_TREE_LINKS`. */
  maxLinks?: number;
  /** Default `MAX_LINK_STEPS`. */
  maxSteps?: number;
}

const ABSOLUTE = /^(?:\/|[A-Za-z]:)/;
/** Code points HFS+ ignores in a name (git's `is_hfs_dotgit` list). */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
/** A Windows 8.3 short name (`GIT~1`, `PROGRA~1`, `LONGNA~2.TXT`). */
const SHORT_NAME = /^[^.~/]{1,7}~[1-9][0-9]{0,5}(?:\.[^./]{1,3})?$/;
/** A component of dots and spaces only (other than `.` and `..`). */
const DOTS_AND_SPACES = /^[. ]+$/;
// eslint-disable-next-line no-control-regex
const ASCII = /^[\u0000-\u007f]*$/;
const HIGH_BYTE = /[\u0080-ÿ]/;

const REASON = {
  empty: 'its target is empty',
  nul: 'its target is not a path (it holds a NUL byte)',
  long: `its target is longer than ${MAX_LINK_TARGET_BYTES} bytes`,
  longPart: `its target has a part longer than ${MAX_NAME_BYTES} bytes, which Linux and macOS cannot look up`,
  longName: `its name has a part longer than ${MAX_NAME_BYTES} bytes, which Linux and macOS cannot create`,
  absolute: 'its target is an absolute path',
  backslash: 'its target holds a backslash (a folder separator on Windows, part of a name elsewhere)',
  name: 'its name holds a backslash (a folder separator on Windows)',
  stream: 'its target names a stream or a drive (":"), which Windows reads as another file',
  short: 'its target names a Windows short name (8.3, like GIT~1), which may be another file',
  collision: 'another link has the same name apart from letter case or Unicode form, and a case-insensitive file system keeps only one of them',
  folder: 'the project folder, or a folder above it, is this link',
  outside: 'it points outside the project',
  through: 'it leads through a link that is refused',
  loop: 'it is part of a loop of links',
  chain: `it leads through more than ${MAX_LINK_HOPS} links`,
} as const;

let decoder: TextDecoder | null = null;

/** A byte string (one character per byte) as text: UTF-8 decoded, an invalid sequence → U+FFFD. */
export function bytesToText(bytes: string): string {
  if (!HIGH_BYTE.test(bytes)) return bytes;
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i) & 0xff;
  decoder ??= new TextDecoder('utf-8');
  return decoder.decode(arr);
}

/**
 * The name a case-insensitive, normalizing file system may give a component: UTF-8 decoded, the code points HFS+
 * ignores dropped, NFC, letter case folded (lower then upper: `ß` ~ `SS`, `ς` ~ `σ`, `K` (Kelvin) ~ `k`), trailing
 * dots and spaces dropped (Windows). Errs towards calling two names the same.
 */
function foldName(bytes: string): string {
  const text = bytesToText(bytes);
  const folded = ASCII.test(text) ? text.toUpperCase() : text.replace(HFS_IGNORED, '').normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
  return folded.replace(/[. ]+$/, '');
}

/** ASCII bytes folded per step (round 6). */
const ASCII_FOLD_BYTES_PER_STEP = 8;

/**
 * What folding a part (byte string) costs of the step budget. A part with a byte over 0x7f is normalized
 * (`String#normalize`, quadratic on a run of combining marks; at most 255 bytes, 12–60 ns per byte): its length in
 * bytes (round 5). An ASCII part only goes through `toUpperCase` (linear): one step per 8 bytes, at least one
 * (round 6) — charging it its length refused ordinary trees of thousands of long names. Measured: a resolution step
 * costs ~65 ns, an ASCII fold with its cache ~5 ns per byte, so 8 bytes keep a tree of distinct 250-byte ASCII
 * parts that exhausts the budget (~117 ms) as cheap as one of combining marks; 32 bytes let it take ~270 ms.
 */
function foldCost(bytes: string): number {
  return HIGH_BYTE.test(bytes) ? bytes.length : Math.max(1, Math.ceil(bytes.length / ASCII_FOLD_BYTES_PER_STEP));
}

class BudgetExceeded extends Error {}

interface TrieNode {
  id: number;
  parent: TrieNode | null;
  kids: Map<string, TrieNode> | null;
  /** Indexes (into `own`) of the links at exactly this folded path. */
  links: number[] | null;
}

/** A position: a trie node and the depth of plain folders below it (no link there). Encoded as one number. */
const DEPTH_SPAN = 2 ** 24;

/** Which links of a tree lead out of `prefix` (see the module header). Never throws for any input. */
export function checkTreeLinks(links: readonly TreeLink[], opts: TreeLinkOptions = {}): TreeLinkCheck {
  const maxLinks = opts.maxLinks ?? MAX_TREE_LINKS;
  const maxSteps = Math.min(opts.maxSteps ?? MAX_LINK_STEPS, DEPTH_SPAN - 1);
  if (links.length > maxLinks) return { problems: [], refused: `the tree has more than ${maxLinks} symbolic links` };

  let steps = 0;
  const spend = (n: number): void => {
    steps += n;
    if (steps > maxSteps) throw new BudgetExceeded();
  };
  const foldCache = new Map<string, string>();
  /** A part folded (`foldName`); one not folded yet costs `foldCost` steps (round 5, round 6). Only the prefix's
   *  parts (a real folder) may be longer than `MAX_NAME_BYTES`: a link's longer part is refused before it gets here. */
  const fold = (name: string): string => {
    let f = foldCache.get(name);
    if (f === undefined) {
      spend(foldCost(name));
      f = foldName(name);
      if (foldCache.size < 100_000) foldCache.set(name, f);
    }
    return f;
  };
  const split = (p: string): string[] => p.split('/').filter((s) => s !== '');

  const nodes: TrieNode[] = [];
  const newNode = (parent: TrieNode | null): TrieNode => {
    const n: TrieNode = { id: nodes.length, parent, kids: null, links: null };
    nodes.push(n);
    return n;
  };
  const root = newNode(null);
  const pos = (n: TrieNode, depth: number): number => n.id * DEPTH_SPAN + depth;

  const problems: LinkProblem[] = [];
  /** Links inside the prefix: the link, its folder's trie node. */
  const own: { link: TreeLink; dir: TrieNode }[] = [];
  // per link: 0 not yet resolved, 1 resolving, 2 done (`outcomes` or `bad`)
  let state = new Uint8Array(0);
  let outcomes: (number[] | null)[] = [];
  let bad: (string | null)[] = [];
  const settle = (i: number, reason: string): void => {
    state[i] = 2;
    bad[i] = reason;
  };

  /** The trie of the links inside `prefix`, and the links refused by their name or target alone. */
  const collect = (): void => {
    const preParts = split(opts.prefix ?? '');
    const preKeys = preParts.map(fold); // (the project folder: a real path, any length)
    for (const link of links) {
      const parts = split(link.path);
      let inside = true;
      let longName = false;
      for (let i = 0; i < parts.length && inside && !longName; i++) {
        if (i < preParts.length && parts[i] === preParts[i]) continue; // (exactly the folder's name: no fold)
        if (parts[i].length > MAX_NAME_BYTES) longName = true; // never folded (round 5)
        else if (i < preParts.length && fold(parts[i]) !== preKeys[i]) inside = false;
      }
      if (!inside) continue; // outside the folder (an enclosing repository's own link)
      if (longName) {
        problems.push({ path: link.path, target: link.target, reason: REASON.longName });
        continue;
      }
      if (parts.length <= preParts.length) {
        problems.push({ path: link.path, target: link.target, reason: REASON.folder });
        continue;
      }
      let node = root;
      for (let i = preParts.length; i < parts.length; i++) {
        const key = fold(parts[i]);
        node.kids ??= new Map();
        let kid = node.kids.get(key);
        if (!kid) {
          kid = newNode(node);
          node.kids.set(key, kid);
        }
        node = kid;
      }
      (node.links ??= []).push(own.length);
      own.push({ link, dir: node.parent! });
    }

    state = new Uint8Array(own.length);
    outcomes = new Array(own.length).fill(null);
    bad = new Array(own.length).fill(null);
    for (const n of nodes) if (n.links && n.links.length > 1) for (const i of n.links) settle(i, REASON.collision);
    own.forEach(({ link }, i) => {
      if (state[i] === 2) return;
      const t = link.target;
      if (t === '') settle(i, REASON.empty);
      else if (t.includes('\0')) settle(i, REASON.nul);
      else if (t.length > MAX_LINK_TARGET_BYTES) settle(i, REASON.long);
      else if (ABSOLUTE.test(t)) settle(i, REASON.absolute);
      else if (t.includes('\\')) settle(i, REASON.backslash);
      else if (link.path.includes('\\')) settle(i, REASON.name);
      else {
        for (const part of t.split('/')) {
          if (part.length > MAX_NAME_BYTES) return settle(i, REASON.longPart); // never folded (round 5)
          if (part.includes(':')) return settle(i, REASON.stream);
          if (SHORT_NAME.test(part) && part.split('.')[0].length <= 8) return settle(i, REASON.short);
        }
      }
    });
  };

  /** `p` one folder up into `next`; false when that leaves the prefix. */
  const up = (p: number, next: Set<number>): boolean => {
    const depth = p % DEPTH_SPAN;
    if (depth > 0) {
      next.add(p - 1);
      return true;
    }
    const parent = nodes[(p - depth) / DEPTH_SPAN].parent;
    if (!parent) return false;
    next.add(pos(parent, 0));
    return true;
  };

  /** `p` down into `key` (folded) into `next`, following a link there too; a reason when that is refused. */
  const down = (p: number, key: string, next: Set<number>, hops: number): string | null => {
    const depth = p % DEPTH_SPAN;
    if (depth > 0) {
      if (depth + 1 >= DEPTH_SPAN) throw new BudgetExceeded();
      next.add(p + 1);
      return null;
    }
    const node = nodes[p / DEPTH_SPAN];
    const kid = node.kids?.get(key);
    if (!kid) {
      next.add(pos(node, 1));
      return null;
    }
    next.add(pos(kid, 0)); // a plain folder of that name
    if (kid.links) {
      for (const j of kid.links) {
        if (state[j] === 1) return REASON.loop; // back to a link that is being resolved
        const r = resolve(j, hops + 1);
        if (typeof r === 'string') return r === REASON.chain ? r : REASON.through;
        spend(r.length);
        for (const q of r) next.add(q);
      }
    }
    return null;
  };

  /** Every position link `i` may resolve to, or why it is refused (memoized). */
  const resolve = (i: number, hops: number): number[] | string => {
    if (state[i] === 2) return bad[i] ?? outcomes[i]!;
    if (state[i] === 1) return REASON.loop;
    if (hops > MAX_LINK_HOPS) return REASON.chain;
    state[i] = 1;
    let cur: number[] = [pos(own[i].dir, 0)];
    let result: number[] | string | null = null;
    for (const part of own[i].link.target.split('/')) {
      if (part === '' || part === '.') continue;
      spend(cur.length);
      const next = new Set<number>();
      if (part === '..') {
        for (const p of cur) if (!up(p, next)) result = REASON.outside;
      } else if (DOTS_AND_SPACES.test(part)) {
        // Windows may read it as "." or ".." (trailing dots and spaces dropped), POSIX as a name
        const key = fold(part);
        for (const p of cur) {
          next.add(p);
          if (!up(p, next)) result = REASON.outside;
          result ??= down(p, key, next, hops);
        }
      } else {
        const key = fold(part);
        for (const p of cur) result ??= down(p, key, next, hops);
      }
      if (result !== null) break;
      cur = Array.from(next);
    }
    if (result === null) result = cur;
    state[i] = 2;
    if (typeof result === 'string') bad[i] = result;
    else outcomes[i] = result;
    return result;
  };

  let refused: string | null = null;
  try {
    collect();
    for (const i of own.map((_, k) => k).sort((a, b) => byBytes(own[a].link.path, own[b].link.path))) resolve(i, 0);
  } catch (err) {
    if (!(err instanceof BudgetExceeded)) throw err;
    refused = `checking where the tree's symbolic links lead takes more than ${maxSteps} steps`;
  }
  for (let i = 0; i < state.length; i++) if (state[i] === 2 && bad[i] !== null) problems.push({ path: own[i].link.path, target: own[i].link.target, reason: bad[i]! });
  problems.sort((a, b) => byBytes(a.path, b.path));
  return { problems, refused };
}

function byBytes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// readers of git's output (linear, bounded)
// ---------------------------------------------------------------------------

/** Bytes as a byte string (one character per byte). */
export function bytesToByteString(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

/** Concatenate pieces into one array. */
function concat(pieces: Uint8Array[], total: number): Uint8Array {
  if (pieces.length === 1) return pieces[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const LINK_MODE = [0x31, 0x32, 0x30, 0x30, 0x30, 0x30, 0x20]; // "120000 "

/**
 * `git ls-tree -r -z` output, fed in chunks of any size: the symbolic links (mode 120000) as `{oid, path}` (byte
 * strings). Linear in the output and bounded in memory whatever the tree: a record that is no link is skipped
 * without being held (however long its name), and the reading stops (`push` → false, `refused` says why) after more
 * than `maxLinks` links, a link name longer than `MAX_LINK_PATH_BYTES` or more than `MAX_TREE_LINK_BYTES` of link
 * names — the tree is then refused. Throws on a malformed record.
 */
export class LsTreeLinkReader {
  readonly links: { oid: string; path: string }[] = [];
  /** Why the tree is refused (set once; the reading stops). */
  refused: string | null = null;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  /** Inside a record that is not a link: its bytes are dropped up to the next NUL. */
  private skipping = false;
  private nameBytes = 0;

  constructor(
    private readonly maxLinks = MAX_TREE_LINKS,
    private readonly maxPathBytes = MAX_LINK_PATH_BYTES,
    private readonly maxTotalBytes = MAX_TREE_LINK_BYTES,
  ) {}

  push(chunk: Uint8Array): boolean {
    let start = 0;
    for (;;) {
      if (this.refused !== null) return false;
      const nul = chunk.indexOf(0, start);
      const end = nul < 0 ? chunk.length : nul;
      if (!this.skipping && end > start) {
        this.pending.push(chunk.subarray(start, end));
        this.pendingBytes += end - start;
        if (this.pendingBytes >= LINK_MODE.length && !this.startsAsLink()) this.drop(true);
        else if (this.pendingBytes > this.maxPathBytes + 128) this.refused = `a symbolic link's name is longer than ${this.maxPathBytes} bytes`;
      }
      if (nul < 0) return this.refused === null;
      if (!this.skipping && this.pendingBytes > 0 && this.refused === null) this.record(concat(this.pending, this.pendingBytes));
      this.drop(false);
      start = nul + 1;
    }
  }

  /** The output ended: nothing may be left over. */
  end(): void {
    if (this.pendingBytes > 0 || this.skipping) throw new Error('git ls-tree: the last record is incomplete');
  }

  private drop(skipping: boolean): void {
    this.pending = [];
    this.pendingBytes = 0;
    this.skipping = skipping;
  }

  /** The pending record starts with "120000 " (its first bytes may sit in several pieces). */
  private startsAsLink(): boolean {
    let k = 0;
    for (const piece of this.pending) {
      for (let i = 0; i < piece.length && k < LINK_MODE.length; i++, k++) if (piece[i] !== LINK_MODE[k]) return false;
      if (k === LINK_MODE.length) return true;
    }
    return k === LINK_MODE.length;
  }

  private record(r: Uint8Array): void {
    const tab = r.indexOf(9);
    if (tab < 0) throw new Error('git ls-tree: unexpected output');
    const meta = bytesToByteString(r.subarray(0, tab)).split(' ');
    if (meta.length !== 3 || !/^[0-9a-f]{40,64}$/.test(meta[2])) throw new Error('git ls-tree: unexpected output');
    const name = r.length - tab - 1;
    if (name > this.maxPathBytes) {
      this.refused = `a symbolic link's name is longer than ${this.maxPathBytes} bytes`;
      return;
    }
    this.nameBytes += name;
    if (this.nameBytes > this.maxTotalBytes) {
      this.refused = `the names of the tree's symbolic links are longer than ${this.maxTotalBytes} bytes together`;
      return;
    }
    if (this.links.length >= this.maxLinks) {
      this.refused = `the tree has more than ${this.maxLinks} symbolic links`;
      return;
    }
    this.links.push({ oid: meta[2], path: bytesToByteString(r.subarray(tab + 1)) });
  }
}

/** Receives every object of `BlobBatchReader` as it streams (its content in pieces, in order). */
export interface BlobListener {
  start(oid: string, size: number): void;
  data(piece: Uint8Array): void;
  end(): void;
}

/**
 * `git cat-file --batch` output (`<oid> <type> <size>\n<content>\n` per object), fed in chunks of any size: the
 * first `keep` bytes of each object's content (default `MAX_LINK_TARGET_BYTES` + 1, so a longer target shows as
 * longer) by oid, as byte strings; a `listener` also gets the whole content as it streams. Linear; at most `keep`
 * bytes held per object. Throws on `missing`, a type other than `blob`, or malformed output.
 */
export class BlobBatchReader {
  readonly blobs = new Map<string, string>();
  private header: number[] = [];
  private oid = '';
  private left = -1; // content bytes still to come (-1: reading a header)
  private kept: Uint8Array[] = [];
  private keptBytes = 0;
  private trailer = false;

  constructor(
    private readonly keep = MAX_LINK_TARGET_BYTES + 1,
    private readonly listener?: BlobListener,
  ) {}

  push(chunk: Uint8Array): void {
    let i = 0;
    while (i < chunk.length) {
      if (this.trailer) {
        if (chunk[i] !== 10) throw new Error('git cat-file: unexpected output');
        this.trailer = false;
        i++;
        continue;
      }
      if (this.left < 0) {
        const nl = chunk.indexOf(10, i);
        const end = nl < 0 ? chunk.length : nl;
        if (this.header.length + (end - i) > 512) throw new Error('git cat-file: unexpected output');
        for (let k = i; k < end; k++) this.header.push(chunk[k]);
        i = end;
        if (nl < 0) return;
        i++;
        this.startObject(String.fromCharCode(...this.header));
        this.header = [];
        continue;
      }
      const take = Math.min(this.left, chunk.length - i);
      this.listener?.data(chunk.subarray(i, i + take));
      const room = this.keep - this.keptBytes;
      if (room > 0) {
        const piece = chunk.subarray(i, i + Math.min(room, take));
        this.kept.push(piece);
        this.keptBytes += piece.length;
      }
      this.left -= take;
      i += take;
      if (this.left === 0) this.finishObject();
    }
  }

  /** The output ended: every object complete. */
  end(): void {
    if (this.left >= 0 || this.header.length > 0 || this.trailer) throw new Error('git cat-file: the output ended early');
  }

  private startObject(header: string): void {
    const [oid, type, sizeText] = header.split(' ');
    if (type === 'missing') throw new Error(`object ${oid.slice(0, 64)} is missing`);
    const size = Number(sizeText);
    if (type !== 'blob' || !/^[0-9a-f]{40,64}$/.test(oid) || !/^\d+$/.test(sizeText ?? '') || !Number.isSafeInteger(size)) throw new Error('git cat-file: unexpected output');
    this.oid = oid;
    this.left = size;
    this.listener?.start(oid, size);
    if (size === 0) this.finishObject();
  }

  private finishObject(): void {
    this.listener?.end();
    this.blobs.set(this.oid, bytesToByteString(concat(this.kept, this.keptBytes)));
    this.kept = [];
    this.keptBytes = 0;
    this.left = -1;
    this.trailer = true;
  }
}
