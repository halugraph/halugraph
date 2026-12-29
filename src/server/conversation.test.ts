/**
 * The stored conversation's files (tracked prompts, spec §6.7), against real git repositories in temp folders: the
 * choice, when a new file starts (a save, a terminal's `git add`, a checkout), branches that both talked, a disk that
 * refuses, links, the size limits, reading back and deleting. The format itself: src/shared/conversation.test.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONVERSATION_DIR, CONVERSATION_FILE_RE, CONVERSATION_INTRO, CONVERSATION_LIMITS, formatEntry, parseConversation, type ConversationEntry } from '../shared/conversation';
import { CompileManager } from './compiles';
import { ConversationStore, type ConversationStoreOptions } from './conversation';
import { rmrf } from './fsutil';
import { Git } from './git';
import { initProject } from './init';
import { ProjectStore } from './store';

const tmpDirs: string[] = [];
const stores: ConversationStore[] = [];
async function tmp(prefix = 'hlg conv ü-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-conv-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '[user]\n\tname = T\n\temail = t@example.invalid\n');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
});
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.close()));
});
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function put(root: string, rel: string, content: string | Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await fsp.writeFile(path.join(root, rel), content);
}

/** A repository with one commit that holds `agents/`. */
async function project(): Promise<string> {
  const root = await tmp();
  g(root, 'init', '--quiet', '--initial-branch=main');
  await put(root, 'agents/README.md', 'agents\n');
  g(root, 'add', '-A');
  g(root, 'commit', '--quiet', '-m', 'first');
  return root;
}

async function open(root: string, opts: ConversationStoreOptions & { on?: boolean } = {}): Promise<ConversationStore> {
  const { on = true, ...rest } = opts;
  const store = new ConversationStore(root, new Git(root, { env }), rest);
  stores.push(store);
  await store.load();
  if (on && store.state().choice !== 'on') await store.setStore(true);
  return store;
}

let counter = 0;
function msg(text: string, more: Partial<ConversationEntry> = {}): ConversationEntry {
  const n = ++counter;
  return { id: `log-${n}`, from: 'user', at: new Date(Date.UTC(2026, 11, 29, 10, 0, 0) + n * 1000).toISOString(), text, ...more };
}

const dirOf = (root: string): string => path.join(root, ...CONVERSATION_DIR.split('/'));
function files(root: string): string[] {
  try {
    return fs.readdirSync(dirOf(root)).sort();
  } catch {
    return [];
  }
}
const read = (root: string, name: string): string => fs.readFileSync(path.join(dirOf(root), name), 'utf8');
const texts = (entries: ConversationEntry[]): string[] => entries.map((e) => e.text);
const storedTexts = (root: string): string[] => files(root).flatMap((f) => texts(parseConversation(read(root, f))));
const enospc = (): Error => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
async function until(ok: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('the choice', () => {
  it('unset: nothing is stored, read or written; after the choice only what follows is stored', async () => {
    const root = await project();
    const config = fs.readFileSync(path.join(root, '.git', 'config'), 'utf8');
    const s = await open(root, { on: false });
    expect(s.state()).toEqual({ choice: 'unset', files: 0 });
    expect(s.add(msg('before'))).toBe(false);
    await s.flush();
    expect(fs.existsSync(dirOf(root))).toBe(false);
    expect(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')).toBe(config);
    let changes = 0;
    s.on('change', () => changes++);
    await s.setStore(true);
    expect(changes).toBeGreaterThan(0);
    expect(s.state()).toEqual({ choice: 'on', files: 0 });
    expect(fs.existsSync(dirOf(root))).toBe(false); // a file only with the first entry
    expect(s.add(msg('after'))).toBe(true);
    await s.flush();
    expect(storedTexts(root)).toEqual(['after']);
    expect(s.state()).toEqual({ choice: 'on', files: 1 });
  });

  it('an existing project: load, add, save and init again leave no folder and no value, and the same commit content', async () => {
    const root = path.join(await tmp(), 'old project');
    await initProject(root, { git: { env } });
    g(root, 'config', '--local', '--unset', 'halugraph.conversation'); // a project from before the feature
    const twin = path.join(await tmp(), 'twin');
    g(path.dirname(twin), 'clone', '--quiet', root, twin);
    const s = await open(root, { on: false });
    expect(s.state().choice).toBe('unset');
    expect(s.add(msg('marker-4711'))).toBe(false);
    await s.flush();
    for (const at of [root, twin]) {
      await put(at, 'graphs/x.yml', 'description: x\nnodes: []\n');
      await new Git(at, { env }).commitAll('save');
      await initProject(at, { git: { env } });
    }
    expect(files(root)).toEqual([]);
    expect(fs.existsSync(dirOf(root))).toBe(false);
    expect(g(root, 'config', '--local', '--list')).not.toMatch(/halugraph/);
    expect(g(root, 'rev-parse', 'HEAD^{tree}')).toBe(g(twin, 'rev-parse', 'HEAD^{tree}'));
  });

  it('off keeps the files and stores nothing; the choice survives a restart; on again reads the old entries', async () => {
    const root = await project();
    const s = await open(root);
    s.add(msg('one'));
    await s.setStore(false); // writes what is queued first
    expect(storedTexts(root)).toEqual(['one']);
    expect(s.state()).toEqual({ choice: 'off', files: 1 });
    expect(s.add(msg('two'))).toBe(false);
    expect(await s.page()).toEqual({ entries: [], more: false });
    expect(s.recent()).toEqual([]);
    const again = await open(root, { on: false });
    expect(again.state()).toEqual({ choice: 'off', files: 1 });
    await again.setStore(true);
    expect(texts(again.recent())).toEqual(['one']);
    expect(texts((await again.page()).entries)).toEqual(['one']);
  });

  it('turning off drops what the disk refused: nothing is written after the user stopped', async () => {
    const root = await project();
    let refuse = true;
    const s = await open(root, {
      retryMs: 5,
      append: async (file, data) => {
        if (refuse) throw enospc();
        await fsp.appendFile(file, data);
      },
    });
    s.add(msg('late'));
    await s.setStore(false);
    refuse = false;
    await new Promise((r) => setTimeout(r, 40));
    await s.flush();
    expect(files(root)).toEqual([]);
    expect(s.state()).toEqual({ choice: 'off', files: 0 });
    await s.setStore(true);
    s.add(msg('new'));
    await s.flush();
    expect(storedTexts(root)).toEqual(['new']);
  });

  it('a batch still on its way when the user turns storing off is not written', async () => {
    const root = await project();
    const git = new Git(root, { env });
    const s = new ConversationStore(root, git);
    stores.push(s);
    await s.load();
    await s.setStore(true);
    s.add(msg('one'));
    await s.flush();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    git.tracked = async () => {
      await held;
      return new Set();
    };
    s.add(msg('two'));
    await s.setStore(false); // waits 2 s at most
    release();
    await s.flush();
    expect(storedTexts(root)).toEqual(['one']);
  });

  it('no repository: off, turning on is refused with 409, turning off is fine', async () => {
    const root = await tmp();
    const s = await open(root, { on: false });
    expect(s.state()).toEqual({ choice: 'off', files: 0 });
    await expect(s.setStore(true)).rejects.toMatchObject({ status: 409 });
    await s.setStore(false);
    expect(s.state().choice).toBe('off');
    expect(s.add(msg('x'))).toBe(false);
  });

  it('git cannot run: load and add do not throw, nothing is stored', async () => {
    const root = await project();
    const s = new ConversationStore(root, new Git(root, { env, binary: '/nonexistent/git' }));
    await s.load();
    expect(s.state().choice).toBe('off');
    expect(s.add(msg('x'))).toBe(false);
    await s.close();
  });
});

describe('writing', () => {
  it('one file per run, named after its first entry; a file is the intro and its entries', async () => {
    const root = await project();
    const s = await open(root);
    const [a, b, c] = [msg('eins\n\n### x <!-- hlg-msg {} -->'), msg('zwei ✨'), msg('drei')];
    expect(s.add(a)).toBe(true);
    expect(s.add(b)).toBe(true);
    await s.flush();
    s.add(c);
    await s.flush();
    expect(files(root)).toHaveLength(1);
    const [name] = files(root);
    expect(name).toMatch(CONVERSATION_FILE_RE);
    expect(name.startsWith(a.at.slice(0, 19).replace(/[-:]/g, '').replace('T', '-'))).toBe(true);
    expect(read(root, name)).toBe(CONVERSATION_INTRO + [a, b, c].map(formatEntry).join(''));
    const next = await open(root);
    next.add(msg('vier'));
    await next.flush();
    expect(files(root)).toHaveLength(2);
    expect(texts((await next.page()).entries)).toEqual([a.text, 'zwei ✨', 'drei', 'vier']);
  });

  it('refuses what could not be read back (no id, no UTC time) and never throws', async () => {
    const s = await open(await project());
    expect(s.add({ ...msg('x'), id: '' })).toBe(false);
    expect(s.add({ ...msg('x'), at: 'yesterday' })).toBe(false);
    expect(s.add(null as unknown as ConversationEntry)).toBe(false);
    expect(s.add({ ...msg('x'), text: undefined as unknown as string })).toBe(false);
    expect(s.recent()).toEqual([]);
  });

  it('a new file after a save, after a git add in a terminal, after a checkout took the file, and after an edit by hand', async () => {
    const root = await project();
    const s = await open(root);
    const talk = async (text: string): Promise<void> => {
      s.add(msg(text));
      await s.flush();
    };
    await talk('1');
    await talk('1b');
    expect(files(root)).toHaveLength(1);
    await new Git(root, { env }).commitAll('save');
    await talk('2');
    expect(files(root)).toHaveLength(2);
    expect(g(root, 'status', '--porcelain', '--untracked-files=no')).toBe(''); // the committed file is untouched
    g(root, 'add', '--', CONVERSATION_DIR); // staged, not committed
    await talk('3');
    expect(files(root)).toHaveLength(3);
    g(root, 'add', '-A');
    g(root, 'commit', '--quiet', '-m', 'terminal');
    g(root, 'checkout', '--quiet', '-b', 'old', 'HEAD~2');
    expect(files(root)).toEqual([]);
    await talk('4');
    expect(storedTexts(root)).toEqual(['4']);
    await fsp.appendFile(path.join(dirOf(root), files(root)[0]), 'by hand\n');
    await talk('5');
    expect(files(root)).toHaveLength(2);
    expect(read(root, files(root)[0])).toMatch(/by hand\n$/);
  });

  it('two branches that both talked: checkout both ways and merge without a conflict', async () => {
    const root = await project();
    const s = await open(root);
    const git = new Git(root, { env });
    const talk = async (text: string): Promise<void> => {
      s.add(msg(text));
      await s.flush();
    };
    await talk('base');
    await git.commitAll('base');
    g(root, 'checkout', '--quiet', '-b', 'side');
    await talk('on side');
    await git.commitAll('side');
    g(root, 'checkout', '--quiet', 'main');
    await talk('on main');
    await git.commitAll('main');
    await talk('not saved yet'); // an untracked file stops neither
    g(root, 'checkout', '--quiet', 'side');
    g(root, 'checkout', '--quiet', 'main');
    g(root, 'merge', '--quiet', '-m', 'merge', 'side');
    expect(storedTexts(root).sort()).toEqual(['base', 'not saved yet', 'on main', 'on side']);
  });

  it('a file over the size limit is followed by a new one', async () => {
    const root = await project();
    const s = await open(root);
    const big = 'x'.repeat(CONVERSATION_LIMITS.entryBytes);
    for (let i = 0; i < 20; i++) expect(s.add(msg(big))).toBe(true);
    await s.flush(30_000);
    expect(files(root)).toHaveLength(2);
    for (const f of files(root)) expect(fs.statSync(path.join(dirOf(root), f)).size).toBeLessThanOrEqual(CONVERSATION_LIMITS.fileBytes);
    expect(storedTexts(root)).toHaveLength(20);
  });

  it('agents/ missing is created; a missing project folder is not', async () => {
    const root = await project();
    const s = await open(root);
    await rmrf(path.join(root, 'agents'));
    s.add(msg('a'));
    await s.flush();
    expect(storedTexts(root)).toEqual(['a']);
    await rmrf(root);
    s.add(msg('b'));
    await s.flush();
    expect(fs.existsSync(root)).toBe(false);
    expect(s.state().problem).toBe('failed');
  });
});

describe('a disk that refuses', () => {
  it('ENOSPC after a partial write, in a new and in a current file: add said true, the problem shows, the retry stores each entry once', async () => {
    const root = await project();
    let refuse = false;
    const s = await open(root, {
      retryMs: 200,
      append: async (file, data, create) => {
        if (refuse) {
          await fsp.writeFile(file, data.slice(0, Math.floor(data.length / 2)), { flag: create ? 'wx' : 'a' });
          throw enospc();
        }
        await fsp.writeFile(file, data, { flag: create ? 'wx' : 'a' });
      },
    });
    refuse = true;
    expect(s.add(msg('a'))).toBe(true);
    await s.flush();
    expect(s.state()).toEqual({ choice: 'on', files: 0, problem: 'disk-full' });
    expect(files(root)).toEqual([]); // no half file
    expect(texts((await s.page()).entries)).toEqual(['a']); // waiting entries are part of the conversation
    refuse = false;
    await until(() => s.state().problem === undefined, 'the timer tries again');
    expect(storedTexts(root)).toEqual(['a']);
    const before = read(root, files(root)[0]);
    refuse = true;
    s.add(msg('b'));
    await s.flush();
    expect(s.state().problem).toBe('disk-full');
    expect(read(root, files(root)[0])).toBe(before); // cut back
    refuse = false;
    s.add(msg('c')); // the next entry tries again
    await s.flush();
    expect(s.state()).toEqual({ choice: 'on', files: 1 });
    expect(storedTexts(root)).toEqual(['a', 'b', 'c']);
    expect(files(root)).toHaveLength(1);
  });

  it('another error is "failed"; at most 500 entries wait, the oldest go', async () => {
    const root = await project();
    let ok = false;
    const s = await open(root, {
      append: async (file, data) => {
        if (!ok) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        await fsp.appendFile(file, data);
      },
    });
    for (let i = 0; i < CONVERSATION_LIMITS.queue + 3; i++) expect(s.add(msg(`m${i}`))).toBe(true);
    await s.flush();
    expect(s.state().problem).toBe('failed');
    ok = true;
    await s.flush();
    expect(s.state().problem).toBeUndefined();
    const got = storedTexts(root);
    expect(got).toHaveLength(CONVERSATION_LIMITS.queue);
    expect(got[0]).toBe('m3');
  });

  it('an append that hangs: add returns at once, flush, page and close come back', async () => {
    const root = await project();
    const s = await open(root, { append: () => new Promise<void>(() => undefined) });
    expect(s.add(msg('a'))).toBe(true);
    const start = Date.now();
    await s.flush(50);
    expect(texts((await s.page()).entries)).toEqual(['a']);
    await s.close();
    expect(Date.now() - start).toBeLessThan(8000);
    expect(s.add(msg('b'))).toBe(false); // closed
    stores.splice(stores.indexOf(s), 1);
  });

  it('32 MiB in all: storing stops with "full"; deleting makes room', async () => {
    const root = await project();
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, Buffer.alloc(CONVERSATION_LIMITS.totalBytes - 1000, 'x'));
    const s = await open(root);
    expect(s.state().problem).toBeUndefined();
    expect(s.add(msg('small'))).toBe(true);
    expect(s.add(msg('y'.repeat(2000)))).toBe(false);
    await s.flush();
    expect(s.state()).toEqual({ choice: 'on', files: 2, problem: 'full' });
    expect(s.add(msg('z'))).toBe(false);
    expect(files(root)).toHaveLength(2);
    await s.removeAll();
    expect(s.state()).toEqual({ choice: 'on', files: 0 });
    expect(s.add(msg('again'))).toBe(true);
  });
});

describe('the problem ends when nothing waits any more', () => {
  it.each([['one', 'disk-full'], ['all', 'failed']] as const)('delete %s: the refused entry is gone, so is "%s"', async (which, problem) => {
    const root = await project();
    const s = await open(root, {
      append: async () => {
        throw problem === 'failed' ? Object.assign(new Error('EIO'), { code: 'EIO' }) : enospc();
      },
    });
    s.add(msg('waits', { id: 'log-waits' }));
    await s.flush();
    expect(s.state().problem).toBe(problem);
    if (which === 'all') await s.removeAll();
    else expect((await s.remove('log-waits')).removed).toHaveLength(1);
    expect(s.state()).toEqual({ choice: 'on', files: 0 });
  });

  it('while another entry still waits, it stays', async () => {
    const root = await project();
    const s = await open(root, {
      append: async () => {
        throw enospc();
      },
    });
    s.add(msg('a', { id: 'log-gone' }));
    s.add(msg('b'));
    await s.flush();
    await s.remove('log-gone');
    expect(s.state().problem).toBe('disk-full');
  });
});

describe('halugraph’s own commit holds the writer', () => {
  it('entries of the commit wait and stay complete; what was sent before is in the commit; nothing is left modified', async () => {
    const root = await project();
    const git = new Git(root, { env });
    const s = await open(root);
    s.add(msg('before'));
    const result = await s.duringCommit(async () => {
      expect(storedTexts(root)).toEqual(['before']);
      s.add(msg('meanwhile')); // git may have read the file, and its index does not say so yet
      await new Promise((r) => setTimeout(r, 150));
      expect(storedTexts(root)).toEqual(['before']);
      expect(texts((await s.page()).entries)).toEqual(['before', 'meanwhile']);
      return git.commitAll('save');
    });
    expect(result).toMatch(/^[0-9a-f]{40}/);
    await s.flush();
    expect(storedTexts(root)).toEqual(['before', 'meanwhile']);
    expect(files(root)).toHaveLength(2);
    expect(g(root, 'status', '--porcelain')).toMatch(/^\?\? /); // untracked, never " M"
  });

  it('a commit that fails or finds nothing: the error comes through, the same file goes on', async () => {
    const root = await project();
    const s = await open(root);
    s.add(msg('a'));
    await expect(s.duringCommit(() => Promise.reject(new Error('no commit')))).rejects.toThrow('no commit');
    s.add(msg('b'));
    await s.flush();
    expect(storedTexts(root)).toEqual(['a', 'b']);
    expect(files(root)).toHaveLength(1);
  });

  it('a stuck commit: after the limit the entries go into a new file', async () => {
    const root = await project();
    const s = await open(root, { holdMs: 80 });
    s.add(msg('a'));
    let finish!: () => void;
    const commit = s.duringCommit(() => new Promise<void>((r) => (finish = r)));
    await until(() => files(root).length === 1 && finish !== undefined, 'the commit runs');
    s.add(msg('b'));
    await until(() => storedTexts(root).length === 2, 'the hold ends');
    expect(files(root)).toHaveLength(2);
    finish();
    await commit;
  });

  it('a stop during a commit, storing turned off and a long queue do not wait for it', async () => {
    for (const how of ['close', 'off', 'queue'] as const) {
      const root = await project();
      const s = await open(root);
      let finish!: () => void;
      const commit = s.duringCommit(() => new Promise<void>((r) => (finish = r)));
      await until(() => finish !== undefined, 'the commit runs');
      const n = how === 'queue' ? CONVERSATION_LIMITS.queue + 5 : 1;
      for (let i = 0; i < n; i++) {
        s.add(msg(`m${i}`));
        if (i % 50 === 0) await new Promise((r) => setTimeout(r, 5));
      }
      if (how === 'close') await s.close();
      if (how === 'off') await s.setStore(false);
      await until(() => storedTexts(root).length === n, how);
      finish();
      await commit;
    }
  });

  it('a delete waits for the commit, so its answer about the history is right', async () => {
    const root = await project();
    const git = new Git(root, { env });
    const s = await open(root);
    s.add(msg('secret', { id: 'log-s' }));
    let removing!: ReturnType<ConversationStore['remove']>;
    await s.duringCommit(async () => {
      removing = s.remove('log-s');
      await new Promise((r) => setTimeout(r, 50));
      return git.commitAll('save');
    });
    expect(await git.everCommitted((await removing).files)).toBe(true);
  });
});

describe('what git knows of the folder', () => {
  it('committed: once a commit holds it, also when the files are gone, on another branch, or only the reflog has it', async () => {
    const root = await project();
    const git = new Git(root, { env });
    const s = await open(root);
    s.add(msg('a'));
    await s.flush();
    expect(s.state()).toEqual({ choice: 'on', files: 1 });
    await s.duringCommit(() => git.commitAll('save'));
    await until(() => s.state().committed === true, 'the save is seen');
    await s.removeAll();
    expect(s.state()).toEqual({ choice: 'on', files: 0, committed: true });
    g(root, 'reset', '--quiet', '--hard', 'HEAD~1');
    const next = await open(root);
    await until(() => next.state().committed === true, 'the reflog is read');
    expect(next.state()).toEqual({ choice: 'on', files: 0, committed: true });
  });

  it('a history without it does not say so; one that was rewritten no longer does', async () => {
    const root = await project();
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, CONVERSATION_INTRO);
    g(root, 'add', '-A');
    g(root, 'commit', '--quiet', '-m', 'talk');
    let now = Date.UTC(2026, 11, 29);
    const s = await open(root, { on: false, now: () => new Date(now) });
    await until(() => s.state().committed === true, 'read');
    g(root, 'reset', '--quiet', '--hard', 'HEAD~1');
    g(root, 'reflog', 'expire', '--expire=now', '--all');
    now += 60_000;
    await until(() => s.state().committed === undefined, 'read again');
    expect(s.state()).toEqual({ choice: 'unset', files: 0 });
  });

  it('a slow git holds up neither load nor state', async () => {
    const root = await project();
    const git = new Git(root, { env });
    vi.spyOn(git, 'committedIn').mockImplementation(() => new Promise(() => undefined));
    const s = new ConversationStore(root, git);
    await s.load();
    expect(s.state()).toEqual({ choice: 'unset', files: 0 });
    await s.close();
  });

  it('files counts what a save commits; ignored the others', async () => {
    const root = await project();
    await put(root, '.gitignore', 'agents/conversation/\n');
    const s = await open(root);
    s.add(msg('a'));
    await s.flush();
    await until(() => s.state().ignored === 1, 'git was asked');
    expect(s.state()).toEqual({ choice: 'on', files: 0, ignored: 1 });
    expect(texts((await s.page()).entries)).toEqual(['a']); // stored on this computer all the same
    g(root, 'add', '-f', '--', CONVERSATION_DIR); // tracked: the ignore line no longer counts
    s.add(msg('b'));
    await s.flush();
    await until(() => s.state().files === 1, 'git was asked again');
    expect(s.state()).toEqual({ choice: 'on', files: 1, ignored: 1 });
  });

  it('git that fails changes nothing that was known', async () => {
    const root = await project();
    await put(root, '.gitignore', 'agents/conversation/\n');
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, CONVERSATION_INTRO);
    let now = Date.UTC(2026, 11, 29);
    const git = new Git(root, { env });
    const s = new ConversationStore(root, git, { now: () => new Date(now) });
    stores.push(s);
    await s.load();
    await until(() => s.state().ignored === 1, 'git was asked');
    const failing = vi.spyOn(git, 'ignored').mockResolvedValue(null);
    now += 60_000;
    s.state();
    await until(() => failing.mock.calls.length > 0, 'asked again');
    await new Promise((r) => setTimeout(r, 50));
    expect(s.state()).toEqual({ choice: 'unset', files: 0, ignored: 1 });
  });
});

describe('links', () => {
  const link = async (target: string, at: string, type: 'dir' | 'file'): Promise<void> => {
    // Windows: a junction needs no privilege; a file symlink may
    await fsp.symlink(target, at, type === 'dir' ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
  };

  it.each([['agents/conversation'], ['agents']])('%s is a link: nothing is read or written through it', async (rel) => {
    const root = await project();
    const outside = await tmp();
    const target = rel === 'agents' ? path.join(outside, 'conversation') : outside;
    const name = '20260101-000000-00000000.md';
    await fsp.mkdir(target, { recursive: true });
    await fsp.writeFile(path.join(target, name), CONVERSATION_INTRO + formatEntry(msg('foreign', { id: 'log-foreign' })));
    if (rel === 'agents') await rmrf(path.join(root, 'agents'));
    await link(outside, path.join(root, ...rel.split('/')), 'dir');
    const s = await open(root);
    expect(s.state()).toEqual({ choice: 'on', files: 0, problem: 'link' });
    expect(s.recent()).toEqual([]);
    expect(s.add(msg('mine'))).toBe(true);
    await s.flush();
    expect(s.state().problem).toBe('link');
    expect(texts((await s.page()).entries)).toEqual(['mine']);
    await expect(s.remove('log-foreign')).rejects.toMatchObject({ status: 409 }); // never "gone"
    await expect(s.removeAll()).rejects.toMatchObject({ status: 409 });
    expect(fs.readdirSync(target)).toEqual([name]);
    expect(fs.readFileSync(path.join(target, name), 'utf8')).toContain('foreign');
  });

  it('the folder is a real one again: the problem ends, and what waited is written', async () => {
    const root = await project();
    await link(await tmp(), dirOf(root), 'dir');
    let now = Date.UTC(2026, 11, 29);
    const s = await open(root, { now: () => new Date(now) });
    expect(s.state().problem).toBe('link');
    s.add(msg('waits'));
    await s.flush();
    await fsp.unlink(dirOf(root));
    now += 60_000;
    await until(() => s.state().problem === undefined, 'looked again');
    await until(() => storedTexts(root).length === 1, 'written');
    // the same with nothing waiting
    await rmrf(dirOf(root));
    await link(await tmp(), dirOf(root), 'dir');
    now += 60_000;
    await until(() => s.state().problem === 'link', 'a link again');
    await fsp.unlink(dirOf(root));
    now += 60_000;
    await until(() => s.state().problem === undefined, 'and gone');
  });

  // (Windows: a file symlink needs a privilege; the folder case above runs there with a junction)
  it.skipIf(process.platform === 'win32')('a file that is a link is not read, counted, appended to or changed; deleting all removes the link only', async () => {
    const root = await project();
    const outside = path.join(await tmp(), 'secret.md');
    await fsp.writeFile(outside, CONVERSATION_INTRO + formatEntry(msg('foreign', { id: 'log-foreign' })));
    const before = fs.readFileSync(outside, 'utf8');
    await fsp.mkdir(dirOf(root), { recursive: true });
    await link(outside, path.join(dirOf(root), '20260101-000000-00000000.md'), 'file');
    const s = await open(root);
    expect(s.state().files).toBe(0);
    s.add(msg('a'));
    await s.flush();
    const mine = files(root).find((f) => !f.startsWith('20260101')) as string;
    await fsp.rename(path.join(dirOf(root), mine), path.join(path.dirname(outside), 'moved.md'));
    await link(path.join(path.dirname(outside), 'moved.md'), path.join(dirOf(root), mine), 'file'); // same size, but a link
    s.add(msg('b'));
    await s.flush();
    expect(fs.readFileSync(path.join(path.dirname(outside), 'moved.md'), 'utf8')).not.toContain('\nb\n');
    expect(texts((await s.page()).entries)).toEqual(['b']);
    expect((await s.remove('log-foreign')).files).toEqual([]);
    await s.removeAll();
    expect(fs.existsSync(dirOf(root))).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe(before);
  });
});

describe('reading back', () => {
  it('the newest 200, oldest first, sorted by time; more says there are older ones; recent holds 12', async () => {
    const root = await project();
    const make = (n: number, base: number): ConversationEntry[] => Array.from({ length: n }, (_, i) => ({ id: `log-${base}-${i}`, from: 'user', at: new Date(base + i * 1000).toISOString(), text: `${base}/${i}` }));
    const day = 86_400_000;
    const t0 = Date.UTC(2026, 0, 1);
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, CONVERSATION_INTRO + make(150, t0).map(formatEntry).join(''));
    await put(root, `${CONVERSATION_DIR}/20260102-000000-00000000.md`, CONVERSATION_INTRO + make(150, t0 + day).map(formatEntry).join(''));
    await put(root, `${CONVERSATION_DIR}/notes.md`, formatEntry(msg('not ours')));
    const s = await open(root);
    const page = await s.page();
    expect(page.entries).toHaveLength(200);
    expect(page.more).toBe(true);
    expect(page.entries[0].text).toBe(`${t0}/100`);
    expect(page.entries[199].text).toBe(`${t0 + day}/149`);
    expect(texts(s.recent())).toEqual(texts(page.entries.slice(-12)));
    const last = msg('new', { at: '2026-12-31T00:00:00.000Z' });
    s.add(last);
    expect(s.recent()).toHaveLength(12);
    expect(s.recent().at(-1)?.text).toBe('new');
  });

  it('a page is at most 1 MiB; files over 4 MiB are skipped; damaged files do no harm', async () => {
    const root = await project();
    const big = 'x'.repeat(CONVERSATION_LIMITS.entryBytes);
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, Array.from({ length: 30 }, () => formatEntry(msg(big))).join(''));
    await put(root, `${CONVERSATION_DIR}/20260102-000000-00000000.md`, Buffer.concat([Buffer.from(formatEntry(msg('huge'))), Buffer.alloc(CONVERSATION_LIMITS.readFileBytes, 'y')]));
    await put(root, `${CONVERSATION_DIR}/20260103-000000-00000000.md`, Buffer.from([0xff, 0xfe, 0x00, 0x23]));
    const s = await open(root);
    const page = await s.page();
    expect(page.more).toBe(true);
    expect(page.entries.length).toBeGreaterThan(10);
    expect(Buffer.byteLength(JSON.stringify(page.entries))).toBeLessThanOrEqual(CONVERSATION_LIMITS.pageBytes + 1024);
    expect(texts(page.entries)).not.toContain('huge');
  });

  it('recent and page hold the cleaned text, as the file does; an entry with the same kind and id counts once', async () => {
    const root = await project();
    const s = await open(root);
    const e = msg('a\u0000b\r\nc');
    s.add(e);
    s.add({ ...e, text: 'again' });
    expect(texts(s.recent())).toEqual(['again']);
    await s.flush();
    expect(texts((await s.page()).entries)).toEqual(['again']);
    s.add(msg('x\u0000y'));
    expect(s.recent().at(-1)?.text).toBe('xy');
  });

  it('files that come or go outside halugraph are counted soon', async () => {
    const root = await project();
    let now = Date.UTC(2026, 11, 29);
    const s = await open(root, { on: false, now: () => new Date(now) });
    expect(s.state().files).toBe(0);
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, CONVERSATION_INTRO); // a pull
    let changed = 0;
    s.on('change', () => changed++);
    now += 60_000;
    s.state();
    await until(() => changed > 0, 'the count changes');
    expect(s.state()).toEqual({ choice: 'unset', files: 1 });
  });
});

describe('files that change outside halugraph', () => {
  it('hello follows: removed, edited and new files', async () => {
    const root = await project();
    let now = Date.UTC(2026, 11, 29);
    const s = await open(root, { now: () => new Date(now) });
    s.add(msg('gone'));
    await s.flush();
    expect(texts(s.recent())).toEqual(['gone']);
    const [mine] = files(root);
    await fsp.rm(path.join(dirOf(root), mine));
    const looked = async (want: string[]): Promise<void> => {
      now += 60_000;
      s.state();
      await until(() => JSON.stringify(texts(s.recent())) === JSON.stringify(want), want.join());
    };
    await looked([]);
    const pulled = `${CONVERSATION_DIR}/20260101-000000-00000000.md`;
    await put(root, pulled, CONVERSATION_INTRO + formatEntry(msg('pulled')));
    await looked(['pulled']);
    await put(root, pulled, CONVERSATION_INTRO + formatEntry(msg('edited by hand')));
    await looked(['edited by hand']);
  });

  it('fresh looks before it answers, without a state read; an edit of the same size counts', async () => {
    const root = await project();
    const s = await open(root);
    s.add(msg('gone'));
    await s.flush();
    await fsp.rm(path.join(dirOf(root), files(root)[0]));
    const changes = vi.fn();
    s.on('change', changes);
    expect(await s.fresh()).toEqual([]);
    expect(changes).toHaveBeenCalled(); // the number of files, too
    const e = msg('abc');
    for (const text of ['abc', 'xyz']) {
      await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, CONVERSATION_INTRO + formatEntry({ ...e, text }));
      expect(texts(await s.fresh())).toEqual([text]);
    }
    await s.setStore(false);
    expect(await s.fresh()).toEqual([]);
  });

  it('fresh answers from memory while the writer is held or the disk fails', async () => {
    const root = await project();
    const s = await open(root);
    s.add(msg('known'));
    await s.flush();
    let finish!: () => void;
    const commit = s.duringCommit(() => new Promise<void>((r) => (finish = r)));
    const t0 = performance.now();
    expect(texts(await s.fresh(50))).toEqual(['known']);
    expect(performance.now() - t0).toBeLessThan(5000);
    finish();
    await commit;
    const readdir = vi.spyOn(fsp, 'readdir').mockRejectedValue(new Error('EIO'));
    expect(texts(await s.fresh())).toEqual(['known']);
    readdir.mockRestore();
  });

  it('an entry added while the files are read again is not lost', async () => {
    const root = await project();
    let now = Date.UTC(2026, 11, 29);
    const s = await open(root, { now: () => new Date(now) });
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, CONVERSATION_INTRO + formatEntry(msg('pulled')));
    now += 60_000;
    s.state();
    for (let i = 0; i < 5; i++) {
      s.add(msg(`m${i}`));
      await new Promise((r) => setTimeout(r, 2));
    }
    await s.flush();
    await until(() => s.recent().length === 6, 'all of them');
  });
});

describe('deleting', () => {
  it('a file too large to read may hold it: an error that names the file, unless it was found elsewhere', async () => {
    const root = await project();
    const name = '20260101-000000-00000000.md';
    await put(root, `${CONVERSATION_DIR}/${name}`, Buffer.concat([Buffer.from(formatEntry(msg('huge', { id: 'log-huge' }))), Buffer.alloc(CONVERSATION_LIMITS.readFileBytes, 'y')]));
    const s = await open(root);
    s.add(msg('small', { id: 'log-small' }));
    await s.flush();
    await expect(s.remove('log-huge')).rejects.toMatchObject({ status: 409, message: expect.stringContaining(name) });
    expect((await s.remove('log-small')).removed).toHaveLength(1);
  });

  const question = (id: string): ConversationEntry => msg('The bass and the pad disagree.', { id, from: 'question', title: 'Which key?', kind: 'ask', choices: ['C', 'D'] });
  const answer = (id: string): ConversationEntry => msg('', { id, from: 'answer', title: 'Which key?', action: 'D' });

  it('one entry: a question with its answers, over two files; an empty file goes, every other byte stays', async () => {
    const root = await project();
    const s = await open(root);
    s.add(msg('before'));
    s.add(question('dlg-1'));
    s.add(msg('after'));
    await s.flush();
    await new Git(root, { env }).commitAll('save');
    s.add(answer('dlg-1'));
    await s.flush();
    const [first, second] = files(root);
    // bytes that are not UTF-8 stay as they are
    const bytes = Buffer.concat([fs.readFileSync(path.join(dirOf(root), first)), Buffer.from([0xff, 0x0a])]);
    await put(root, `${CONVERSATION_DIR}/${first}`, bytes);
    const q = formatEntry(parseConversation(bytes.toString('utf8'))[1]);
    const res = await s.remove('dlg-1');
    expect(res.removed.map((e) => e.from).sort()).toEqual(['answer', 'question']);
    expect(res.files.sort()).toEqual([`${CONVERSATION_DIR}/${first}`, `${CONVERSATION_DIR}/${second}`]);
    expect(files(root)).toEqual([first]);
    const at = bytes.indexOf(q);
    expect(at).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(dirOf(root), first)).equals(Buffer.concat([bytes.subarray(0, at), bytes.subarray(at + Buffer.byteLength(q))]))).toBe(true);
    expect(s.state().files).toBe(1);
    expect(texts(s.recent())).toEqual(['before', 'after\n\n\ufffd']);
    expect(s.add(answer('dlg-1'))).toBe(false); // a later answer to a deleted question
    expect(await s.remove('nope')).toEqual({ removed: [], files: [] });
    expect(s.add(msg('fine', { id: 'nope' }))).toBe(true); // an id that was not there is not blocked
  });

  it('an entry that still waits goes too, and an add during the delete is not stored', async () => {
    const root = await project();
    let ok = false;
    const s = await open(root, {
      append: async (file, data) => {
        if (!ok) throw enospc();
        await fsp.appendFile(file, data);
      },
    });
    s.add(question('dlg-2'));
    s.add(msg('stays'));
    await s.flush();
    const removing = s.remove('dlg-2');
    expect(s.add(answer('dlg-2'))).toBe(false);
    expect((await removing).removed.map((e) => e.from)).toEqual(['question']);
    ok = true;
    await s.flush();
    expect(storedTexts(root)).toEqual(['stays']);
    expect(texts(s.recent())).toEqual(['stays']);
  });

  it('`before` runs with what was found, before anything is cut; when it fails the files stay and the next try works', async () => {
    const root = await project();
    const s = await open(root);
    s.add(question('dlg-3'));
    await s.flush();
    const refuse = (): Promise<void> => Promise.reject(new Error('EACCES'));
    const seen: string[][] = [];
    await expect(s.remove('dlg-3', refuse)).rejects.toThrow('EACCES');
    await expect(s.removeAll(refuse)).rejects.toThrow('EACCES');
    expect(storedTexts(root)).toHaveLength(1);
    const { removed } = await s.remove('dlg-3', async (found) => {
      seen.push(found.map((e) => e.from), storedTexts(root));
    });
    expect(seen).toEqual([['question'], ['The bass and the pad disagree.']]);
    expect([removed.length, storedTexts(root)]).toEqual([1, []]);
  });

  it('a file with words of the user keeps them', async () => {
    const root = await project();
    const e = msg('x', { id: 'log-only' });
    await put(root, `${CONVERSATION_DIR}/20260101-000000-00000000.md`, `my own note\n\n${formatEntry(e)}`);
    const s = await open(root);
    expect((await s.remove('log-only')).files).toHaveLength(1);
    expect(read(root, files(root)[0])).toBe('my own note\n\n');
  });

  it('all: every file with our name, the folder only when it is empty; storing goes on', async () => {
    const root = await project();
    const s = await open(root);
    s.add(msg('a'));
    await s.flush();
    await new Git(root, { env }).commitAll('save');
    s.add(msg('b'));
    const res = await s.removeAll();
    expect(res.files.length).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(dirOf(root))).toBe(false);
    // `committed` is asked of git in the background and may or may not be known here: the save above did commit a file
    expect(s.state()).toMatchObject({ choice: 'on', files: 0 });
    expect(await s.page()).toEqual({ entries: [], more: false });
    s.add(msg('c'));
    await s.flush();
    await put(root, `${CONVERSATION_DIR}/mine.md`, 'keep');
    await s.removeAll();
    expect(files(root)).toEqual(['mine.md']);
    s.add(msg('d'));
    await s.flush();
    expect(texts((await s.page()).entries)).toEqual(['d']);
  });

  it('everCommitted knows a file of this branch, of another branch only, and one that was never committed', async () => {
    const root = await project();
    const git = new Git(root, { env });
    const s = await open(root);
    s.add(msg('never', { id: 'log-a' }));
    await s.flush();
    expect(await git.everCommitted((await s.remove('log-a')).files)).toBe(false);
    g(root, 'checkout', '--quiet', '-b', 'side');
    s.add(msg('side', { id: 'log-b' }));
    await s.flush();
    const [name] = files(root);
    await git.commitAll('side');
    g(root, 'checkout', '--quiet', 'main');
    expect(files(root)).toEqual([]);
    expect(await git.everCommitted([`${CONVERSATION_DIR}/${name}`])).toBe(true);
  });

  it.each(['reset', 'amend', 'deleted branch', 'an older stash'] as const)('everCommitted knows a commit only the reflog holds: %s', async (how) => {
    const root = await project();
    const git = new Git(root, { env });
    const s = await open(root);
    if (how === 'deleted branch') g(root, 'checkout', '--quiet', '-b', 'side');
    s.add(msg('secret', { id: 'log-s' }));
    await s.flush();
    const rel = `${CONVERSATION_DIR}/${files(root)[0]}`;
    if (how === 'an older stash') {
      g(root, 'add', '-A');
      g(root, 'stash', '--quiet');
      await put(root, 'other', 'x');
      g(root, 'add', '-A');
      g(root, 'stash', '--quiet'); // the conversation's stash is only in refs/stash's reflog now
      expect(g(root, 'log', '--all', '--format=%H', '--', rel)).toBe('');
    } else await git.commitAll('save');
    if (how === 'reset') g(root, 'reset', '--quiet', '--mixed', 'HEAD~1');
    if (how === 'amend') {
      g(root, 'rm', '--quiet', '--cached', '--', rel);
      g(root, 'commit', '--quiet', '--amend', '--allow-empty', '-m', 'without it');
    }
    if (how === 'deleted branch') {
      g(root, 'checkout', '--quiet', 'main');
      g(root, 'branch', '--quiet', '-D', 'side');
    }
    expect(await git.everCommitted([rel])).toBe(true);
    expect(await git.everCommitted([CONVERSATION_DIR])).toBe(true);
    expect(await git.everCommitted(['agents/nothing'])).toBe(false);
  });
});

describe('where the conversation never goes', () => {
  it('no compile snapshot holds it', async () => {
    const root = path.join(await tmp(), 'p');
    await initProject(root, { git: { env } });
    const s = await open(root);
    s.add(msg('marker-4711'));
    await s.flush();
    expect(storedTexts(root)).toEqual(['marker-4711']);
    const store = new ProjectStore(root);
    const compiles = new CompileManager(root, store, new Git(root, { env }));
    await compiles.load();
    const { record, ready } = await compiles.request();
    await ready;
    const input = path.join(root, 'agents', 'compiles', record.id);
    const all = fs.readdirSync(input, { recursive: true, withFileTypes: true }).filter((d) => d.isFile());
    expect(all.length).toBeGreaterThan(1);
    for (const d of all) expect(fs.readFileSync(path.join(d.parentPath, d.name), 'utf8'), d.name).not.toContain('marker-4711');
    await compiles.close();
  });
});
