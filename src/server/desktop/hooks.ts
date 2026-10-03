/**
 * The functions of the other desktop modules that the CLI (`src/server/cli.ts`) and the desktop flow (`flow.ts`) call
 * (the signatures of this folder's README): the updater (`update.ts`), the dependency report (`deps.ts`) and the start
 * page (`startPage.ts`). One seam, so the CLI's tests inject fakes (`main(argv, io, { hooks })`) and the commands never
 * reach the network, a real updater or a browser there.
 */
import type { DependencyReport } from '../../shared/api';
import { dependencyReport, formatReport } from './deps';
import { startStartPage, type StartPage, type StartPageOptions } from './startPage';
import { maybeStartBackgroundUpdate, runUpdate } from './update';

export type { StartPage, StartPageOptions };

export interface DesktopHooks {
  /** `halugraph update [--on | --off | --auto]` in an installed copy; the exit code. */
  runUpdate(opts: { mode: 'now' | 'auto' | 'on' | 'off'; appDir: string; env?: NodeJS.ProcessEnv }, io: { out(line: string): void; err(line: string): void; now(): number }): Promise<number>;
  /** After a start of an installed copy: spawn `update --auto` when due. Never throws. */
  maybeStartBackgroundUpdate(appDir: string, env: NodeJS.ProcessEnv, now: number): Promise<boolean>;
  /** `halugraph check`'s report (§14.2). */
  dependencyReport(opts?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; now?: () => number }): Promise<DependencyReport>;
  formatReport(report: DependencyReport, info: { release: string; appDir: string; install: { base: string; autoUpdate: boolean } | null }): string;
  /** The start page (§14.6). */
  startStartPage(opts: StartPageOptions): Promise<StartPage>;
}

/** The real ones. */
export function defaultDesktopHooks(): DesktopHooks {
  return {
    runUpdate: (opts, io) => runUpdate(opts, io),
    maybeStartBackgroundUpdate: (appDir, env, now) => maybeStartBackgroundUpdate(appDir, env, now),
    dependencyReport: (opts) => dependencyReport(opts),
    formatReport: (report, info) => formatReport(report, info),
    startStartPage: (opts) => startStartPage(opts),
  };
}
