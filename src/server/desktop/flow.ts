/**
 * Opening a project from the desktop (spec §14.5; installers): `runDesktop` is the flow of `halugraph --desktop` and of
 * a terminal `halugraph` without a path outside a project (§5.1).
 *
 *   1. *(desktop)* remove desktop logs older than 14 days;
 *   2. take the activation token out of the environment (the first dialog gets it), and start two things together:
 *      the picker and *(desktop, POSIX)* the login shell's PATH — the server starts only when both are done, and a
 *      slow rc file never delays the dialog;
 *   3. the picker (on the newest recent folder that exists, else home): a cancel ends the run (exit 1, `noFolderChosen`
 *      in the log); no picker → *(desktop)* the start page (§14.6), *(terminal)* `noProjectHere`, exit 1;
 *   4. `classifyFolder`: refused → its message, then the picker again; a question → `confirmYes` starts a new project,
 *      `confirmNo` (or closing it) the picker again, no dialog → *(desktop)* the start page, *(terminal)* the question
 *      and `noProjectHere` on stderr, exit 1;
 *   5. *(desktop)* the background update check once the folder is chosen (§14.7); then the start (`start`, the CLI's
 *      `halugraph <folder> --open`): `recent.json` gets the folder; already running → the browser at its URL, exit 3;
 *      a startup error → *(desktop)* a message (`errorTitle`, the error, its hint, `errorDetails`; the `getGit` link
 *      when git is missing), exit 1;
 *   6. the process then is that project's server: the exit code is the server's.
 *
 * `--desktop <path>` (`folder`) skips the first picker, never step 4: the folder rules decide as for a picked folder
 * (a refusal or "Choose another folder" opens the picker on it). Every dependency is injectable (tests use fakes; the defaults are the real
 * picker, dialogs, login shell, classify and start page). Nothing here initializes a folder: the start does, after
 * the verdict.
 */
import { DESKTOP_DEPENDENCIES, DESKTOP_TEXT, dependencyLink, fillText, osOf } from '../../shared/desktop';
import { pathFor } from '../paths';
import { classifyFolder, type FolderClass, type GitFacts } from './classify';
import { confirmDialog, messageDialog, type ConfirmAnswer, type ConfirmTexts, type MessageAnswer, type MessageTexts } from './dialogs';
import { defaultDesktopHooks, type StartPage, type StartPageOptions } from './hooks';
import { desktopLogFile, pruneDesktopLogs } from './logs';
import { pickFolder, takeActivationToken, type ActivationToken, type PickResult } from './picker';
import { addRecent, pickerStartFolder } from './recent';
import { applyLoginShellPath } from './shellEnv';

/** What a start did. */
export type StartOutcome =
  /** The server runs in this process; `closed` resolves with the exit code once it stopped. */
  | { kind: 'started'; url: string; closed: Promise<number> }
  /** Another server runs for that project (`message`: the §5.1 line). */
  | { kind: 'running'; url: string; message: string }
  | { kind: 'error'; error: unknown; message: string; hint?: string; gitMissing?: boolean };

export interface DesktopFlowOptions {
  /** `--desktop` (else a terminal start without a path). */
  desktop: boolean;
  /** `--desktop <path>`: classified as if it had been picked first (the picker opens only when it does not start). */
  folder?: string;
  platform: NodeJS.Platform;
  /** The server's environment (`process.env`): the activation token is removed from it, the login PATH set in it. */
  env: Record<string, string | undefined>;
  home: string;
  /** `$HALUGRAPH_HOME`, `''` = not set. */
  halugraphHome: string;
  /** `<H>/desktop/logs`. */
  logsDir: string;
  /** `<H>/desktop/recent.json`. */
  recentFile: string;
  now(): number;
  /** A line for stderr (the desktop log). */
  log(line: string): void;
  /** Opens the browser. */
  open(url: string): void;
  /** Start the project at `folder` (init when needed), printing the startup lines; `open`: also open the browser. */
  start(folder: string, o: { open: boolean }): Promise<StartOutcome>;
  /** The background update check (§14.7; it decides itself whether it is due). */
  backgroundUpdate(): void;
  /** `--open` / `--no-open` (default: a desktop start opens the browser, a terminal start does not). */
  openBrowser?: boolean;
  // ---- injectable (tests); defaults: the real ones ----
  pick?(start: string, token: ActivationToken): Promise<PickResult>;
  confirm?(t: ConfirmTexts, token: ActivationToken): Promise<ConfirmAnswer>;
  message?(t: MessageTexts, token: ActivationToken): Promise<MessageAnswer>;
  loginPath?(signal: AbortSignal): Promise<void>;
  classify?(folder: string): Promise<FolderClass>;
  /** For `classifyFolder` and the start page (default `gitFacts`). */
  git?: (dir: string) => Promise<GitFacts | null>;
  startPage?(o: StartPageOptions): Promise<StartPage>;
}

/** The title of a refusal's message (the spec names none). */
export const REFUSAL_TITLE = 'halugraph';

export async function runDesktop(o: DesktopFlowOptions): Promise<number> {
  const pp = pathFor(o.platform);
  const ctx = { platform: o.platform, env: o.env };
  if (o.desktop) await pruneDesktopLogs(o.logsDir, new Date(o.now()));
  const token = takeActivationToken(o.env);
  const pick = o.pick ?? ((start: string, t: ActivationToken) => pickFolder(ctx, { title: DESKTOP_TEXT.pickerTitle, start }, { token: t }));
  const confirm = o.confirm ?? ((t: ConfirmTexts, tok: ActivationToken) => confirmDialog(ctx, t, { token: tok }));
  const message = o.message ?? ((t: MessageTexts, tok: ActivationToken) => messageDialog(ctx, t, { token: tok }));
  const classify = o.classify ?? ((folder: string) => classifyFolder(folder, { home: o.home, halugraphHome: o.halugraphHome, platform: o.platform, env: o.env, git: o.git }));
  const logFile = desktopLogFile(o.logsDir, new Date(o.now()));

  // the login shell's PATH, in parallel with the picker (desktop, POSIX)
  const abort = new AbortController();
  const loginPath = o.loginPath ?? ((signal: AbortSignal) => applyLoginShellPath({ env: o.env, log: o.log, signal }));
  const pathReady = o.desktop && o.platform !== 'win32' ? loginPath(abort.signal).catch((err: unknown) => o.log(`halugraph: the login shell's PATH is not used — ${(err as Error).message}`)) : Promise.resolve();

  const show = async (t: MessageTexts): Promise<MessageAnswer> => {
    const answer = await message(t, token);
    if (answer === 'link' && t.link) o.open(t.link.url);
    return answer;
  };

  /** Start `folder`: recent.json, the outcome's exit code (or the outcome for the start page). */
  const startFolder = async (folder: string, openBrowser: boolean): Promise<StartOutcome> => {
    await pathReady;
    const outcome = await o.start(folder, { open: openBrowser });
    if (outcome.kind !== 'error') await addRecent(o.recentFile, folder, o.platform).catch((err: unknown) => o.log(`halugraph: cannot write ${o.recentFile}: ${(err as Error).message}`));
    return outcome;
  };

  const viaStartPage = async (): Promise<number> => {
    let server: Promise<number> | null = null;
    const startPage = o.startPage ?? defaultDesktopHooks().startStartPage;
    let page: StartPage;
    try {
      page = await startPage({
        home: o.home,
        halugraphHome: o.halugraphHome,
        platform: o.platform,
        env: o.env,
        ...(o.git ? { git: o.git } : {}),
        open: o.open,
        startProject: async (folder) => {
          o.backgroundUpdate();
          const outcome = await startFolder(folder, false);
          if (outcome.kind === 'started') {
            server = outcome.closed;
            return { url: outcome.url };
          }
          if (outcome.kind === 'running') return { url: outcome.url, alreadyRunning: true };
          throw Object.assign(new Error(outcome.message), outcome.hint !== undefined ? { hint: outcome.hint } : {});
        },
      });
    } catch (err) {
      o.log(`halugraph: the start page could not start: ${(err as Error).message}`);
      return 1;
    }
    o.log(`halugraph: no folder dialog here — choose the folder in the browser: ${page.url.replace(/\/start\/[^/]+\/$/, '/start/…/')}`);
    const end = await page.done;
    if (end === 'opened') return server ? await server : 0;
    return end === 'running' ? 3 : 1;
  };

  // `--desktop <path>` (a folder dropped on the Windows icon, a test) is classified like a picked folder (C-F1): only a
  // project or a new folder starts at once; a refusal or a question goes the picker's way
  let given = o.folder;
  let folder: string;
  let start: string | null = null;
  for (;;) {
    let chosen: string;
    if (given !== undefined) {
      chosen = given;
      given = undefined;
    } else {
      start ??= await pickerStartFolder(o.recentFile, o.home);
      const picked = await pick(start, token);
      if (picked.kind === 'cancel') {
        abort.abort();
        o.log(DESKTOP_TEXT.noFolderChosen);
        return 1;
      }
      if (picked.kind === 'unavailable') {
        for (const reason of picked.reasons) o.log(`halugraph: folder dialog unavailable: ${reason}`);
        if (!o.desktop) {
          abort.abort();
          o.log(DESKTOP_TEXT.noProjectHere);
          return 1;
        }
        return viaStartPage();
      }
      chosen = picked.path;
    }
    const verdict = await classify(chosen);
    if (verdict.kind === 'refused') {
      o.log(`halugraph: ${verdict.message}`);
      if ((await show({ title: REFUSAL_TITLE, text: verdict.message })) === 'unavailable') o.log('halugraph: (no dialog could show this message)');
      start = verdict.reason === 'not-folder' || verdict.reason === 'unreadable' ? pp.dirname(verdict.path) : verdict.path;
      continue;
    }
    if (verdict.kind === 'ask') {
      const answer = await confirm({ title: DESKTOP_TEXT.confirmTitle, text: verdict.text, yes: DESKTOP_TEXT.confirmYes, no: DESKTOP_TEXT.confirmNo }, token);
      if (answer === 'no') {
        start = verdict.path;
        continue;
      }
      if (answer === 'unavailable') {
        if (o.desktop) return viaStartPage();
        abort.abort();
        o.log(`halugraph: ${verdict.text}`);
        o.log(DESKTOP_TEXT.noProjectHere);
        return 1;
      }
      folder = verdict.path;
    } else {
      folder = verdict.kind === 'project' ? verdict.root : verdict.path;
    }
    break;
  }

  if (o.desktop) o.backgroundUpdate();
  const openBrowser = o.openBrowser ?? o.desktop;
  const outcome = await startFolder(folder, openBrowser);
  if (outcome.kind === 'started') return outcome.closed;
  if (outcome.kind === 'running') {
    o.log(outcome.message);
    if (openBrowser) o.open(outcome.url);
    return 3;
  }
  if (o.desktop) {
    const git = DESKTOP_DEPENDENCIES.find((d) => d.id === 'git')!;
    await show({
      title: fillText(DESKTOP_TEXT.errorTitle, { name: pp.basename(folder) || folder }),
      text: `${outcome.message}${outcome.hint ? `\n${outcome.hint}` : ''}\n\n${fillText(DESKTOP_TEXT.errorDetails, { log: logFile })}`,
      ...(outcome.gitMissing ? { link: { label: DESKTOP_TEXT.getGit, url: dependencyLink(git, osOf(o.platform)) } } : {}),
    });
  }
  return 1;
}
