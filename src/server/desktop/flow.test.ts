/**
 * The desktop flow (spec §14.5): fake picker, dialogs, login shell, start and start page in a temp world; the real
 * `classifyFolder` on temp folders. Asserted by the order of events (the picker opens before the login shell
 * answers; nothing starts after a cancel), never by durations.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT, fillText } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import type { ConfirmTexts, MessageTexts } from './dialogs';
import { runDesktop, type DesktopFlowOptions, type StartOutcome } from './flow';
import type { ActivationToken, PickResult } from './picker';
import { readRecent } from './recent';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

/** A recursive listing (names, kinds, sizes) for "nothing was written" checks. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        out.push(`${r}/`);
        walk(path.join(d, e.name), r);
      } else out.push(`${r} ${fs.statSync(path.join(d, e.name)).size}`);
    }
  };
  walk(dir, '');
  return out;
}

interface World {
  home: string;
  hh: string;
  logsDir: string;
  recentFile: string;
  events: string[];
  opened: string[];
  messages: MessageTexts[];
  confirms: ConfirmTexts[];
  started: string[];
  logLines: string[];
  env: Record<string, string | undefined>;
}

async function world(): Promise<World> {
  const base = await tmp('hlg flow ü-');
  const home = path.join(base, 'home');
  await fsp.mkdir(home);
  const hh = path.join(home, '.halugraph');
  return {
    home,
    hh,
    logsDir: path.join(hh, 'desktop', 'logs'),
    recentFile: path.join(hh, 'desktop', 'recent.json'),
    events: [],
    opened: [],
    messages: [],
    confirms: [],
    started: [],
    logLines: [],
    env: { PATH: '/usr/bin', HOME: home },
  };
}

/** Options with fakes: `picks` answers the picker in turn; `confirmAnswers` the questions; `start` the start. */
function options(w: World, o: {
  picks: PickResult[];
  confirmAnswers?: ('yes' | 'no' | 'unavailable')[];
  messageAnswer?: 'ok' | 'link' | 'unavailable';
  start?: (folder: string) => StartOutcome;
  desktop?: boolean;
  platform?: NodeJS.Platform;
  extra?: Partial<DesktopFlowOptions>;
}): DesktopFlowOptions {
  const picks = [...o.picks];
  const answers = [...(o.confirmAnswers ?? [])];
  return {
    desktop: o.desktop ?? true,
    platform: o.platform ?? 'linux',
    env: w.env,
    home: w.home,
    halugraphHome: w.hh,
    logsDir: w.logsDir,
    recentFile: w.recentFile,
    now: () => new Date(2026, 9, 3, 12).getTime(),
    log: (line) => {
      w.logLines.push(line);
      w.events.push(`log ${line}`);
    },
    open: (url) => {
      w.opened.push(url);
      w.events.push(`open ${url}`);
    },
    start: async (folder, so) => {
      w.started.push(folder);
      w.events.push(`start ${folder}${so.open ? ' (open)' : ''}`);
      return o.start ? o.start(folder) : { kind: 'started', url: 'http://127.0.0.1:4747/', closed: Promise.resolve(0) };
    },
    backgroundUpdate: () => w.events.push('update'),
    pick: async (start) => {
      w.events.push(`pick ${start}`);
      const next = picks.shift();
      if (!next) throw new Error('the picker was opened once too often');
      return next;
    },
    confirm: async (t) => {
      w.confirms.push(t);
      w.events.push('confirm');
      return answers.shift() ?? 'no';
    },
    message: async (t) => {
      w.messages.push(t);
      w.events.push(`message ${t.text.split('\n')[0]}`);
      return o.messageAnswer ?? 'ok';
    },
    loginPath: async () => {
      w.events.push('login-path');
    },
    git: async () => null,
    ...o.extra,
  };
}

const picked = (p: string): PickResult => ({ kind: 'picked', path: p, backend: 'zenity' });

describe('runDesktop — the picker loop', () => {
  it('a project folder (or a folder inside one) opens that project; recent.json gets it; the update check runs once the folder is chosen', async () => {
    const w = await world();
    const proj = path.join(w.home, 'synths', 'my synth ✨');
    await fsp.mkdir(path.join(proj, 'graphs', 'deep'), { recursive: true });
    await fsp.writeFile(path.join(proj, '.hlg'), 'name: x\n');
    const code = await runDesktop(options(w, { picks: [picked(path.join(proj, 'graphs', 'deep'))] }));
    expect(code).toBe(0);
    expect(w.started).toEqual([proj]);
    expect(await readRecent(w.recentFile)).toEqual([proj]);
    expect(w.events.indexOf('update')).toBeLessThan(w.events.indexOf(`start ${proj} (open)`));
    expect(w.events.filter((e) => e === 'update')).toHaveLength(1);
  });

  it('an empty folder or a missing one becomes a new project without a question', async () => {
    const w = await world();
    const empty = path.join(w.home, 'empty');
    await fsp.mkdir(empty);
    await fsp.writeFile(path.join(empty, '.DS_Store'), '');
    expect(await runDesktop(options(w, { picks: [picked(empty)] }))).toBe(0);
    expect(w.started).toEqual([empty]);
    expect(w.confirms).toEqual([]);
  });

  it('refused (home, Desktop, $HALUGRAPH_HOME) → its message → the picker again; never initialized (snapshot)', async () => {
    const w = await world();
    const desk = path.join(w.home, 'Desktop');
    await fsp.mkdir(desk);
    await fsp.writeFile(path.join(desk, 'notes.txt'), 'mine');
    const fine = path.join(desk, 'synth');
    const before = snapshot(w.home);
    const code = await runDesktop(options(w, { picks: [picked(w.home), picked(desk), picked(path.join(w.hh, 'x')), picked(fine)] }));
    expect(code).toBe(0);
    expect(w.messages.map((m) => m.text)).toEqual([DESKTOP_TEXT.refusedHome, fillText(DESKTOP_TEXT.refusedUserFolder, { path: desk }), fillText(DESKTOP_TEXT.refusedOther, { path: path.join(w.hh, 'x') })]);
    expect(w.started).toEqual([fine]);
    expect(snapshot(w.home).filter((l) => !l.includes('.halugraph'))).toEqual(before);
    // the refusals are in the log too, and the picker reopened each time
    expect(w.events.filter((e) => e.startsWith('pick '))).toHaveLength(4);
    expect(w.logLines.some((l) => l.includes(DESKTOP_TEXT.refusedHome))).toBe(true);
  });

  it('a non-empty folder → the question → "Choose another folder" → the picker (nothing written); → "Make it a project" → started', async () => {
    const w = await world();
    const full = path.join(w.home, 'stuff');
    await fsp.mkdir(full);
    await fsp.writeFile(path.join(full, 'a.txt'), 'x');
    await fsp.writeFile(path.join(full, 'b.txt'), 'y');
    const before = snapshot(full);
    expect(await runDesktop(options(w, { picks: [picked(full), picked(full)], confirmAnswers: ['no', 'yes'] }))).toBe(0);
    expect(w.confirms).toHaveLength(2);
    expect(w.confirms[0]).toEqual({ title: DESKTOP_TEXT.confirmTitle, text: fillText(DESKTOP_TEXT.confirmText, { name: 'stuff', items: '2 items' }), yes: DESKTOP_TEXT.confirmYes, no: DESKTOP_TEXT.confirmNo });
    expect(w.started).toEqual([full]);
    expect(snapshot(full)).toEqual(before); // the flow itself writes nothing there; the start initializes
    expect(w.events.filter((e) => e.startsWith('pick '))).toEqual([`pick ${w.home}`, `pick ${full}`]);
  });

  it('a cancel ends the run: exit 1, the log line, nothing started, no update check, no dialog; the login shell is stopped', async () => {
    const w = await world();
    let aborted = false;
    const code = await runDesktop(
      options(w, {
        picks: [{ kind: 'cancel', backend: 'zenity' }],
        extra: {
          loginPath: (signal) =>
            new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => {
                aborted = true;
                resolve();
              });
            }),
        },
      }),
    );
    expect(code).toBe(1);
    expect(w.logLines).toContain(DESKTOP_TEXT.noFolderChosen);
    expect(w.started).toEqual([]);
    expect(w.messages).toEqual([]);
    expect(w.events).not.toContain('update');
    expect(aborted).toBe(true);
  });

  it('the picker opens before the login shell answers, and the server starts only after it did (POSIX)', async () => {
    const w = await world();
    let answer: () => void = () => undefined;
    const proj = path.join(w.home, 'p');
    const run = runDesktop(
      options(w, {
        picks: [picked(proj)],
        extra: {
          loginPath: () =>
            new Promise<void>((resolve) => {
              w.events.push('login-path started');
              answer = () => {
                w.events.push('login-path done');
                resolve();
              };
            }),
        },
      }),
    );
    for (let i = 0; i < 200 && !w.events.includes(`pick ${w.home}`); i++) await new Promise((r) => setImmediate(r));
    expect(w.events).toContain(`pick ${w.home}`);
    expect(w.events).not.toContain('login-path done');
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(w.started).toEqual([]); // waits for the PATH
    answer();
    expect(await run).toBe(0);
    expect(w.events.indexOf('login-path done')).toBeLessThan(w.events.indexOf(`start ${proj} (open)`));
  });

  it('Windows: no login-shell step; a terminal start (not --desktop) neither', async () => {
    const w = await world();
    const calls: string[] = [];
    await runDesktop(options(w, { platform: 'win32', picks: [picked(path.join(w.home, 'p'))], extra: { loginPath: async () => void calls.push('x'), classify: async (f) => ({ kind: 'new', path: f }) } }));
    await runDesktop(options(w, { desktop: false, picks: [picked(path.join(w.home, 'q'))], extra: { loginPath: async () => void calls.push('y') } }));
    expect(calls).toEqual([]);
  });

  it('the picker opens on the newest recent folder that exists', async () => {
    const w = await world();
    const recent = path.join(w.home, 'recent one');
    await fsp.mkdir(recent);
    await fsp.mkdir(path.dirname(w.recentFile), { recursive: true });
    await fsp.writeFile(w.recentFile, JSON.stringify({ folders: [path.join(w.home, 'gone'), recent] }));
    await runDesktop(options(w, { picks: [{ kind: 'cancel', backend: 'zenity' }] }));
    expect(w.events.find((e) => e.startsWith('pick '))).toBe(`pick ${recent}`);
  });

  it('the activation token leaves the server\'s environment and goes to the dialogs', async () => {
    const w = await world();
    w.env.XDG_ACTIVATION_TOKEN = 'tok';
    let given: Record<string, string> | null = null;
    await runDesktop(options(w, { picks: [], extra: { pick: async (_start: string, token?: ActivationToken) => ((given = token!.next()), { kind: 'cancel', backend: 'zenity' }) } }));
    expect(w.env.XDG_ACTIVATION_TOKEN).toBeUndefined();
    expect(given).toEqual({ XDG_ACTIVATION_TOKEN: 'tok' });
  });

  it('desktop logs older than 14 days are removed at a desktop start', async () => {
    const w = await world();
    await fsp.mkdir(w.logsDir, { recursive: true });
    for (const n of ['desktop-20261003.log', 'desktop-20260901.log']) await fsp.writeFile(path.join(w.logsDir, n), '');
    await runDesktop(options(w, { picks: [{ kind: 'cancel', backend: 'zenity' }] }));
    expect(fs.readdirSync(w.logsDir)).toEqual(['desktop-20261003.log']);
  });
});

describe('runDesktop — the start', () => {
  it('already running: the browser opens at its URL, exit 3', async () => {
    const w = await world();
    const proj = path.join(w.home, 'p');
    const code = await runDesktop(options(w, { picks: [picked(proj)], start: () => ({ kind: 'running', url: 'http://127.0.0.1:4750/', message: `halugraph: already running for ${proj}` }) }));
    expect(code).toBe(3);
    expect(w.opened).toEqual(['http://127.0.0.1:4750/']);
    expect(await readRecent(w.recentFile)).toEqual([proj]);
  });

  it('a startup error: the message (title, error, hint, Details: <log>), exit 1; git missing → the Get Git link, opened when chosen', async () => {
    const w = await world();
    const proj = path.join(w.home, 'my synth');
    const code = await runDesktop(
      options(w, {
        picks: [picked(proj)],
        messageAnswer: 'link',
        start: () => ({ kind: 'error', error: new Error('git is not installed'), message: 'git is not installed (or not on PATH)', hint: 'Install git.', gitMissing: true }),
      }),
    );
    expect(code).toBe(1);
    expect(w.messages).toHaveLength(1);
    const m = w.messages[0];
    expect(m.title).toBe(fillText(DESKTOP_TEXT.errorTitle, { name: 'my synth' }));
    expect(m.text).toBe(`git is not installed (or not on PATH)\nInstall git.\n\n${fillText(DESKTOP_TEXT.errorDetails, { log: path.join(w.logsDir, 'desktop-20261003.log') })}`);
    expect(m.link).toEqual({ label: DESKTOP_TEXT.getGit, url: 'https://git-scm.com/downloads' });
    expect(w.opened).toEqual(['https://git-scm.com/downloads']);
    expect(await readRecent(w.recentFile)).toEqual([]);
  });

  it('Windows: the Get Git link is Git for Windows', async () => {
    const w = await world();
    await runDesktop(
      options(w, {
        platform: 'win32',
        picks: [picked('C:\\Users\\Ada\\p')],
        extra: { classify: async (f) => ({ kind: 'new', path: f }) },
        start: () => ({ kind: 'error', error: new Error('x'), message: 'x', gitMissing: true }),
      }),
    );
    expect(w.messages[0].link?.url).toBe('https://git-scm.com/downloads/win');
  });

  it('a terminal start (no --desktop): no dialog for an error (stderr only), the browser only when asked', async () => {
    const w = await world();
    const code = await runDesktop(options(w, { desktop: false, picks: [picked(path.join(w.home, 'p'))], start: () => ({ kind: 'error', error: new Error('x'), message: 'boom' }) }));
    expect(code).toBe(1);
    expect(w.messages).toEqual([]);
    expect(w.events).not.toContain('update');
  });

  it('--desktop <path>: no picker for a new folder or a project; the desktop extras still run', async () => {
    const w = await world();
    const given = path.join(w.home, 'recent project');
    const code = await runDesktop(options(w, { picks: [], extra: { folder: given } }));
    expect(code).toBe(0);
    expect(w.started).toEqual([given]);
    expect(w.events).toEqual(['login-path', 'update', `start ${given} (open)`]);
    // a folder inside a project starts that project
    const proj = path.join(w.home, 'proj');
    await fsp.mkdir(path.join(proj, 'graphs'), { recursive: true });
    await fsp.writeFile(path.join(proj, '.hlg'), 'name: p\n');
    const w2 = { ...(await world()), home: w.home };
    expect(await runDesktop(options(w2, { picks: [], extra: { folder: path.join(proj, 'graphs') } }))).toBe(0);
    expect(w2.started).toEqual([proj]);
  });

  it('--desktop <path> (a folder dropped on the Windows icon) runs the folder rules (C-F1): home, Documents → the refusal, then the picker; nothing initialized', async () => {
    for (const target of ['', 'Documents']) {
      const w = await world();
      const folder = target ? path.join(w.home, target) : w.home;
      await fsp.mkdir(folder, { recursive: true });
      await fsp.writeFile(path.join(w.home, 'taxes.txt'), 'private');
      const code = await runDesktop(options(w, { picks: [{ kind: 'cancel', backend: 'zenity' }], extra: { folder } }));
      expect(code).toBe(1);
      expect(w.started).toEqual([]);
      expect(w.messages.map((m) => m.text)).toEqual([target ? fillText(DESKTOP_TEXT.refusedUserFolder, { path: folder }) : DESKTOP_TEXT.refusedHome]);
      expect(w.events.filter((e) => e.startsWith('pick') || e.startsWith('message')).map((e) => e.split(' ')[0])).toEqual(['message', 'pick']);
      expect(w.events).toContain(`pick ${folder}`);
      expect(w.events).not.toContain('update');
    }
  });

  it('--desktop <path>, a non-empty folder: the question first — yes starts it, no opens the picker, no dialog → the start page', async () => {
    const mk = async (w: World) => {
      const f = path.join(w.home, 'stuff');
      await fsp.mkdir(f);
      await fsp.writeFile(path.join(f, 'mine.txt'), 'x');
      return f;
    };
    const yes = await world();
    const f1 = await mk(yes);
    expect(await runDesktop(options(yes, { picks: [], confirmAnswers: ['yes'], extra: { folder: f1, git: async () => null } }))).toBe(0);
    expect(yes.confirms).toHaveLength(1);
    expect(yes.started).toEqual([f1]);
    const no = await world();
    const f2 = await mk(no);
    expect(await runDesktop(options(no, { picks: [{ kind: 'cancel', backend: 'zenity' }], confirmAnswers: ['no'], extra: { folder: f2, git: async () => null } }))).toBe(1);
    expect(no.started).toEqual([]);
    expect(no.events).toContain(`pick ${f2}`);
    const none = await world();
    const f3 = await mk(none);
    const pages: string[] = [];
    const startPage = async () => {
      pages.push('start page');
      return { url: 'http://127.0.0.1:5000/start/T/', done: Promise.resolve('expired' as const), close: async () => undefined };
    };
    expect(await runDesktop(options(none, { picks: [], confirmAnswers: ['unavailable'], extra: { folder: f3, git: async () => null, startPage } }))).toBe(1);
    expect(pages).toEqual(['start page']);
    expect(none.started).toEqual([]);
  });

  it('the exit code is the server\'s once it stopped', async () => {
    const w = await world();
    let stop: (code: number) => void = () => undefined;
    const closed = new Promise<number>((r) => (stop = r));
    const run = runDesktop(options(w, { picks: [picked(path.join(w.home, 'p'))], start: () => ({ kind: 'started', url: 'http://x/', closed }) }));
    let done = false;
    void run.then(() => (done = true));
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    stop(0);
    expect(await run).toBe(0);
  });
});

describe('runDesktop — no native picker or dialog', () => {
  it('terminal start, no picker: noProjectHere on stderr, exit 1', async () => {
    const w = await world();
    const code = await runDesktop(options(w, { desktop: false, picks: [{ kind: 'unavailable', reasons: ['no display'] }] }));
    expect(code).toBe(1);
    expect(w.logLines).toContain(DESKTOP_TEXT.noProjectHere);
    expect(w.started).toEqual([]);
  });

  function startPageFake(w: World, end: 'opened' | 'running' | 'expired', folder?: string) {
    const calls: { url?: string }[] = [];
    return {
      calls,
      startPage: async (o: { open(url: string): void; startProject(f: string): Promise<{ url: string; alreadyRunning?: boolean }> }) => {
        w.events.push('start page');
        o.open('http://127.0.0.1:5000/start/TOKEN/');
        let done: Promise<'opened' | 'running' | 'expired'> = Promise.resolve(end);
        if (folder) done = o.startProject(folder).then((r) => (calls.push(r), end));
        return { url: 'http://127.0.0.1:5000/start/TOKEN/', done, close: async () => undefined };
      },
    };
  }

  it('--desktop, no picker → the start page; a project opened there → this process is its server (its exit code)', async () => {
    const w = await world();
    const proj = path.join(w.home, 'from the page');
    const fake = startPageFake(w, 'opened', proj);
    let stop: (c: number) => void = () => undefined;
    const closed = new Promise<number>((r) => (stop = r));
    const run = runDesktop(options(w, { picks: [{ kind: 'unavailable', reasons: [] }], start: () => ({ kind: 'started', url: 'http://127.0.0.1:4747/', closed }), extra: { startPage: fake.startPage } }));
    for (let i = 0; i < 2000 && !fake.calls.length; i++) await new Promise((r) => setTimeout(r, 1));
    expect(fake.calls).toEqual([{ url: 'http://127.0.0.1:4747/' }]);
    expect(w.events).toContain(`start ${proj}`); // the page navigates itself: no browser opened by the start
    expect(w.opened).toEqual(['http://127.0.0.1:5000/start/TOKEN/']);
    expect(await readRecent(w.recentFile)).toEqual([proj]);
    stop(0);
    expect(await run).toBe(0);
  });

  it('the start page: already running → exit 3 (its URL answered); expired → exit 1', async () => {
    const w = await world();
    const proj = path.join(w.home, 'p');
    const running = startPageFake(w, 'running', proj);
    expect(await runDesktop(options(w, { picks: [{ kind: 'unavailable', reasons: [] }], start: () => ({ kind: 'running', url: 'http://127.0.0.1:4800/', message: 'm' }), extra: { startPage: running.startPage } }))).toBe(3);
    expect(running.calls).toEqual([{ url: 'http://127.0.0.1:4800/', alreadyRunning: true }]);
    const expired = startPageFake(w, 'expired');
    expect(await runDesktop(options(w, { picks: [{ kind: 'unavailable', reasons: [] }], extra: { startPage: expired.startPage } }))).toBe(1);
  });

  it('the start page: a startup error reaches the page as an error with its hint', async () => {
    const w = await world();
    let thrown: unknown = null;
    const startPage = async (o: { open(url: string): void; startProject(f: string): Promise<{ url: string }> }) => {
      const done = o.startProject(path.join(w.home, 'p')).then(
        () => 'opened' as const,
        (err) => ((thrown = err), 'expired' as const),
      );
      return { url: 'u', done, close: async () => undefined };
    };
    expect(await runDesktop(options(w, { picks: [{ kind: 'unavailable', reasons: [] }], start: () => ({ kind: 'error', error: new Error('x'), message: 'cannot', hint: 'do this' }), extra: { startPage } }))).toBe(1);
    expect(thrown).toMatchObject({ message: 'cannot', hint: 'do this' });
  });

  it('--desktop, a question without a dialog backend → the start page', async () => {
    const w = await world();
    const full = path.join(w.home, 'full');
    await fsp.mkdir(full);
    await fsp.writeFile(path.join(full, 'x'), '');
    const fake = startPageFake(w, 'expired');
    expect(await runDesktop(options(w, { picks: [picked(full)], confirmAnswers: ['unavailable'], extra: { startPage: fake.startPage } }))).toBe(1);
    expect(w.events).toContain('start page');
    expect(w.started).toEqual([]);
  });

  it('a terminal start, a question without a dialog: the question and noProjectHere on stderr, exit 1, nothing started', async () => {
    const w = await world();
    const full = path.join(w.home, 'full');
    await fsp.mkdir(full);
    await fsp.writeFile(path.join(full, 'x'), '');
    expect(await runDesktop(options(w, { desktop: false, picks: [picked(full)], confirmAnswers: ['unavailable'] }))).toBe(1);
    expect(w.logLines).toContain(DESKTOP_TEXT.noProjectHere);
    expect(w.logLines.some((l) => l.includes('is not a halugraph project'))).toBe(true);
    expect(w.started).toEqual([]);
  });

  it('a refusal with no message backend: the log only, then the picker again', async () => {
    const w = await world();
    const code = await runDesktop(options(w, { picks: [picked(w.home), { kind: 'cancel', backend: 'zenity' }], messageAnswer: 'unavailable' }));
    expect(code).toBe(1);
    expect(w.logLines.some((l) => l.includes(DESKTOP_TEXT.refusedHome))).toBe(true);
  });
});
