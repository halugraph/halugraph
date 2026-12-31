/**
 * Agent launcher (M5, spec §11): which agent CLIs (`claude`, `codex`, *(OpenCode)* `opencode`) are on the SERVER's
 * PATH, their versions, and the command that starts one inside a terminal session.
 *
 *  - Detection (`findExecutable`) is a PATH lookup like the shell's: POSIX — the first executable regular
 *    file `<dir>/<name>` over the absolute PATH entries (relative / empty entries are skipped: the server's
 *    working directory is arbitrary); Windows — `where`-like: each PATH entry (split at `;` outside double
 *    quotes, quotes dropped, `%VAR%` expanded) tried with each PATHEXT extension in order (default
 *    `.COM;.EXE;.BAT;.CMD`), matched without regard to case and reported with the file's real spelling. The native
 *    installs are `claude.exe` / `codex.exe` / `opencode.exe` (Scoop, Chocolatey, a release zip); npm installs
 *    `codex.cmd` / `opencode.cmd` (+ an extensionless sh shim for Git Bash and a `.ps1`).
 *    An extensionless file is never a match on Windows (cmd / PowerShell cannot run it).
 *  - Version (`probeVersion`): `<cli> --version` with a short timeout (5 s), stdin closed, output capped at
 *    64 KB. A `.cmd` / `.bat` runs through `cmd.exe /d /s /c` (Node refuses to spawn batch files directly).
 *    On timeout the whole tree dies: POSIX — the process group (the probe runs detached); Windows —
 *    `taskkill /T /F`. The probe settles on `exit`, never waits for pipes a grandchild still holds; after
 *    an exit (POSIX) only the process group is killed — the reaped pid itself may already be reused.
 *  - Parsing (`parseAgentVersion`): Claude Code prints `2.1.285 (Claude Code)`. Codex prints
 *    `codex-cli X.Y.Z` (the current Rust CLI); a bare `0.1.…` is the obsolete 2025 TypeScript CLI (reads
 *    codex.md, not AGENTS.md; no sandbox) → `outdated: true`. *(OpenCode)* OpenCode prints a bare `X.Y.Z` (a line
 *    that is only a version, never a number inside other text); major 0 → `outdated: true` (the archived Go
 *    `opencode`, now Crush, or a pre-1.0 OpenCode; `OPENCODE_OUTDATED_HINT`). A broken npm install (no install
 *    script: pnpm, `--ignore-scripts` — a placeholder text file where the executable belongs) → `outdated: true`
 *    with `OPENCODE_REINSTALL_HINT` (`opencodeBrokenInstall`, `OPENCODE_BROKEN_PATTERNS`). A version below
 *    `OPENCODE_TESTED_VERSION`, the oldest of `OPENCODE_CHECKED_VERSIONS` (the opt-in suite passed with them; the
 *    workspace image's pin must be one), is current with `opencodeOlderHint` — the version never blocks. A preview
 *    build (`0.0.0-<channel>-<YYYYMMDDHHMM>`: npm's beta / next / dev, a build from source) is current with
 *    `opencodePreviewHint`, never 0.x.
 *  - *(OpenCode)* Per detection, for a found, current OpenCode: `OPENCODE_NO_CONFIG_HINT` while the project root
 *    (`projectRoot`) has neither `opencode.json` nor `opencode.jsonc` as a regular file; and the model check
 *    `opencodeModelSetUp` (pure; `OPENCODE_AUTH_CONTENT`, OpenCode's auth.json, a `"model"` / `"provider"` key in
 *    `OPENCODE_CONFIG_CONTENT`, the `OPENCODE_CONFIG` file, the global config or the project's, a provider's API
 *    key variable of `OPENCODE_PROVIDER_KEY_VARS`) — without a model `firstPrompt: false` and
 *    `OPENCODE_NO_MODEL_HINT` (local) / `OPENCODE_SIGN_IN_HINT` (hosted, `loginHints`): halugraph never sends the
 *    project to OpenCode Zen's free model by accident. Hints are joined: no-config → version → model.
 *  - `AgentDetector` caches the result for ~10 s and shares one probe between concurrent callers.
 *    `HALUGRAPH_AGENT_PATH` (tests: the e2e harness's fake CLIs) replaces PATH for the lookup only.
 *  - `agentLaunchCommand`: the line typed into the session's shell — `claude "Read AGENTS.md and strictly
 *    follow it."`, *(OpenCode)* `opencode --prompt "…"` (`PROMPT_ARGS`: OpenCode takes a bare argument as the
 *    folder to open), or plain `opencode` with `firstPrompt: false` — quoted for that shell (double quotes when
 *    the text is literal inside them there, else shared/shellCommands.ts). On Windows the program word avoids
 *    known traps: PowerShell + an npm `.cmd` install types `codex.cmd` / `opencode.cmd` (the `.ps1` shim next to
 *    it fails under the default execution policy); Git Bash + a `.cmd` types the plain name when npm's
 *    extensionless sh shim is next to it, else `cmd //c codex.cmd` (bash does not use PATHEXT, and bash starting
 *    a `.cmd` whose folder has a space fails: cmd.exe strips the quotes around the path — both measured on real
 *    Windows).
 *  - *(M7, spec §13.4)* Hosted mode: the Codex line gains `--sandbox danger-full-access` (`codexArgs` =
 *    `CODEX_HOSTED_SANDBOX_ARGS`; the container is the sandbox) unless `codex_sandbox: native`, and the detector's
 *    `loginHints` gives a found Codex the hint `codex login --device-auth` while `codexAuthFile(env)`
 *    (`$CODEX_HOME/auth.json`, else `~/.codex/auth.json`) is missing — a plain `codex login` cannot call back —
 *    and *(OpenCode)* a found OpenCode without a model `OPENCODE_SIGN_IN_HINT`. OpenCode's line is unchanged.
 *  - `agentLauncher()` — a `TerminalRoutePlugin` (routes.ts) adding `GET /api/agents/available[?refresh=1]`
 *    and `POST /api/agents/launch {agent, cols, rows}` behind the terminal guard (TCP only + token). Launch
 *    → `TerminalManager.createSession({kind: 'agent', agent, title, cols, rows, initialCommand})`, where
 *    `initialCommand` is computed for the shell the session really runs; 409 when the CLI is missing or
 *    outdated (re-checked without the cache first, so a CLI installed a moment ago counts). *(OpenCode)* The
 *    launch checks the model again (`AgentDetector.modelSetUp`): one set up since the cached detection gets
 *    `--prompt`, and a changed answer drops the cache so the launcher's next look shows the new card.
 *  - *(M7, zip; spec §11.6, §13.15 Agent files)* Hosted only (`agentFiles` / `dismissAgentFiles`, handed in by
 *    server.ts from `HostedStartOptions`): `GET /api/agents/available` adds `agentFiles` while the project holds an
 *    agent-files record (read with the detection's ~10 s cache, again on `?refresh=1`; a failure or a malformed answer
 *    → `{changed: [], count: 0, unknown: true}`), and `POST /api/agents/agent-files/dismiss {}` (Hide this note)
 *    removes it. A local server has neither function: no field, and the dismiss route does not exist (404).
 *  - *(halugraph AI, spec §11.6, §13.17 The launcher)* Hosted only (`halugraphAi`, from `HostedStartOptions.ai`:
 *    the workspace's `opencode.json` and launcher script, written by its supervisor): a found, current OpenCode gets
 *    `AgentCliInfo.halugraphAi: {model}` while both files are regular files (`lstat`: a symlink never counts), with the
 *    detection (same cache). OpenCode's model / sign-in hint is `modelHint`, apart from `hint` (no-config, version), so
 *    the card can hide it while halugraph AI is chosen; the card shows both otherwise (local mode reads as before).
 *    `POST /launch {agent: 'opencode', ai: 'halugraph'}` types `<launcher> --prompt "…"` (`halugraphAiLaunchCommand`;
 *    POSIX shells only — another default shell → 409 `HALUGRAPH_AI_SHELL_REFUSAL`), always with the first prompt: the
 *    launcher brings the model, so `modelSetUp` is not asked and nothing of the server's environment changes. Without
 *    the capability → 409 (`HALUGRAPH_AI_RESTART_REFUSAL` hosted, `HALUGRAPH_AI_LOCAL_REFUSAL` locally). The terminal
 *    is titled `HALUGRAPH_AI_TERMINAL_TITLE` and carries `ai: 'halugraph'`, as does the answer.
 *    Where the site lists its models (`HalugraphAiDeps.models`) the entry has `models` too, `aiModel` in the request chooses
 *    one (another → 409 `halugraphAiModelRefusal`; also with `auto`, which then has not started), the line gets
 *    `--halugraph-model=<model>`, also for the default, and terminal and answer say `aiModel`. The two files are the
 *    workspace's, written again at every project start: the launch reads what they offer now (`halugraphAiStart`).
 *    *(the local model)* `HalugraphAiDeps.local` → the entry's `local`; `aiModel` may name it. It starts only when it is named, both this
 *    server and the files know it, and never with `auto`; a request without `aiModel` always means Gemini. Starting it by hand keeps
 *    halugraph AI from starting by itself later, which would be Gemini.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Request, Router } from 'express';
import type { AgentFilesDismissResponse, AgentFilesInfo, AgentLaunchRequest, AgentLaunchResponse, AgentsAvailableResponse, AutoStartRequest, AutoStartResponse } from '../../shared/api';
import { AI_LOCAL_PROVIDER_ID, AI_PROVIDER_ID, HALUGRAPH_AI, isAiChoiceId, isAiLocalModel, isAiModel } from '../../shared/halugraphAi';
import { mayLaunch, OFFERED_AI_NAMES, type AgentOffer, type OfferedAi } from '../../shared/offeredAgents';
import { asAgentFilesInfo } from '../../shared/zipRules';
import { quoteCmd, quotePosix, quotePowerShell } from '../../shared/shellCommands';
import type { AgentCli, AgentCliInfo, TerminalInfo, TerminalShellKind } from '../../shared/types';
import { StoreError } from '../paths';
import { say } from '../siteWords';
import { AGENT_PROMPT } from '../platform';
import type { TerminalRoutePlugin } from './routes';
import { MAX_TERMINAL_SIZE, type CreateSessionOptions } from './sessions';
import type { ResolvedShell } from './shells';

/** The agent CLIs, in the order the launcher lists them. */
export const AGENT_CLIS: readonly AgentCli[] = ['claude', 'codex', 'opencode'];

export const AGENT_NAMES: Record<AgentCli, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };

/**
 * *(OpenCode, spec §11.6)* The OpenCode versions the opt-in suite (`HALUGRAPH_TEST_OPENCODE`, spec §6.5) passed
 * with (1.18.34 on Linux and Windows, 1.19.6 on Linux). A version is added only after a passing opt-in run with it; the workspace image's `OPENCODE_VERSION` must
 * be one of them (`src/cloud/wsd/workspaceImage.test.ts`).
 */
export const OPENCODE_CHECKED_VERSIONS: readonly string[] = ['1.18.34', '1.19.6'];

/**
 * Compare two versions `X.Y.Z[-pre][+build]` numerically (negative: `a` is older). A pre-release sorts before
 * its release; build metadata is ignored; a missing part counts as 0.
 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.replace(/^v/, '').split('+')[0].split(/-(.*)/s);
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre ?? '' };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === '') return 1;
  if (y.pre === '') return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** *(OpenCode)* The oldest checked version: an OpenCode below it gets `opencodeOlderHint` (the version never blocks). */
export const OPENCODE_TESTED_VERSION: string = [...OPENCODE_CHECKED_VERSIONS].sort(compareVersions)[0];

export const CLAUDE_INSTALL_HINT =
  'Install Claude Code (https://docs.anthropic.com/en/docs/claude-code/setup), e.g. `npm install -g @anthropic-ai/claude-code`. ' +
  'Still not found afterwards? Restart halugraph from a new terminal, so it sees the new PATH.';
export const CODEX_INSTALL_HINT =
  'Install Codex: `npm i -g @openai/codex@latest` (https://developers.openai.com/codex/cli). ' +
  'Still not found afterwards? Restart halugraph from a new terminal, so it sees the new PATH.';
export const CODEX_OUTDATED_HINT =
  'This is the obsolete 2025 Codex CLI (it reads codex.md, not AGENTS.md, and has no sandbox). Update it: `npm i -g @openai/codex@latest`.';

/** *(M7)* Hosted mode without Codex's own sandbox (`codex_sandbox: none`, spec §13.4): the container is the sandbox. */
export const CODEX_HOSTED_SANDBOX_ARGS: readonly string[] = ['--sandbox', 'danger-full-access'];
/** *(M7)* The Codex card's hint in hosted mode while Codex has no login (`codexAuthFile` missing). */
export const CODEX_DEVICE_AUTH_HINT =
  'Sign in to Codex first: run `codex login --device-auth` in a terminal tab (turn on device-code login in ChatGPT\'s settings first), or `codex login --with-api-key`. ' +
  'A plain `codex login` cannot work here: its sign-in page calls back to your own computer.';

/** The words of a launch line that go directly before the prompt (any other flags go before them). */
export const PROMPT_ARGS: Record<AgentCli, readonly string[]> = { claude: [], codex: [], opencode: ['--prompt'] };

/** *(OpenCode)* A missing `opencode`. */
export const OPENCODE_INSTALL_HINT =
  'Install OpenCode: `npm i -g opencode-ai@latest` (https://opencode.ai/docs/; npm must run its install script — not pnpm, not --ignore-scripts). ' +
  'Still not found afterwards? Restart halugraph from a new terminal, so it sees the new PATH.';
/** *(OpenCode)* `opencode --version` says 0.x: a pre-1.0 OpenCode, or the archived Go program of the same name. */
export const OPENCODE_OUTDATED_HINT =
  'This `opencode` is version 0.x: an OpenCode from before 1.0, or the archived Go program of the same name (now Crush). ' +
  'halugraph needs the current OpenCode: `npm i -g opencode-ai@latest` — if this one still comes first afterwards, uninstall it.';
/** *(OpenCode)* npm's package installed without its install script: a placeholder where the executable belongs. */
export const OPENCODE_REINSTALL_HINT =
  'This OpenCode was installed without its install script (pnpm or --ignore-scripts), so `opencode` cannot start. Install it again with npm: `npm i -g opencode-ai@latest`.';
/** *(OpenCode)* A version below the oldest checked one: it still starts (the version never blocks). */
export function opencodeOlderHint(version: string): string {
  return (
    `OpenCode ${version} is older than the versions halugraph was checked with (from ${OPENCODE_TESTED_VERSION}). ` +
    "OpenCode ignores settings it does not know, so if halugraph's tools are missing or it asks before every command, update it (`opencode upgrade` or `npm i -g opencode-ai@latest`)."
  );
}
/**
 * *(OpenCode)* A preview build (`0.0.0-<channel>-<timestamp>`: npm's `beta`, `next`, `dev`, or built from source): it
 * starts, but halugraph was checked with releases only.
 */
export function opencodePreviewHint(version: string): string {
  return (
    `OpenCode ${version} is a preview build (beta, next or dev), and halugraph was checked with releases (from ${OPENCODE_TESTED_VERSION}). ` +
    "OpenCode ignores settings it does not know, so if halugraph's tools are missing or it asks before every command, install the release: `npm i -g opencode-ai@latest`."
  );
}
/** *(OpenCode)* The project has no opencode.json / opencode.jsonc (made before OpenCode support). Both modes. */
export const OPENCODE_NO_CONFIG_HINT =
  'This project has no opencode.json yet (it was made before halugraph supported OpenCode): without it OpenCode gets no halugraph tools and runs every command without asking. ' +
  'Add it with `halugraph init .` in a terminal tab here — it adds the template files the project is missing and changes none.';
/** *(OpenCode)* Local mode, no model set up (`opencodeModelSetUp`): the launch line has no first prompt. */
export const OPENCODE_NO_MODEL_HINT =
  'No model is set up for OpenCode yet, so halugraph starts it without the first prompt — nothing goes to a model before you choose one. ' +
  `In OpenCode, type /connect and sign in to your provider (or run \`opencode auth login\` in a terminal tab first), then type: ${AGENT_PROMPT}`;
/** *(OpenCode)* Hosted mode, no model set up: how to sign in from a workspace (no browser callback). */
export const OPENCODE_SIGN_IN_HINT =
  'Sign in to a model provider first: run `opencode auth login` in a terminal tab and pick yours (GitHub Copilot, and ChatGPT with “ChatGPT Pro/Plus (headless)”, sign in with a code — ' +
  "for ChatGPT, turn on device-code login in ChatGPT's settings first; others take an API key). A browser sign-in cannot work here: its page calls back to your own computer. " +
  'Until then halugraph starts OpenCode without the first prompt.';

/**
 * *(OpenCode)* What a broken npm install (no install script: the placeholder `opencode.exe` is a text file)
 * shows when probed: the placeholder's text (Linux runs it through /bin/sh), a spawn error `ENOEXEC`, and on
 * Windows the loader's texts (measured through npm's `opencode.cmd` on real Windows: cmd.exe prints "This version
 * of …\opencode.exe is not compatible with the version of Windows you're running …" and exits 1; an English
 * Windows — another language falls back to "printed no version"), exit code 193 (`ERROR_BAD_EXE_FORMAT`), or a
 * spawn error `UNKNOWN` (measured: Node spawning the placeholder `opencode.exe` directly) / `EFTYPE` (libuv's name
 * for 193 in versions that map it).
 */
export const OPENCODE_BROKEN_PATTERNS = {
  text: /postinstall script was not run/i,
  errno: ['ENOEXEC'] as readonly string[],
  windowsText: /not a valid Win32 application|cannot execute the specified program|is not compatible with the version of Windows/i,
  windowsCode: 193,
  windowsErrno: ['UNKNOWN', 'EFTYPE'] as readonly string[],
} as const;

/** *(M7)* Where Codex keeps its login: `$CODEX_HOME/auth.json`, else `~/.codex/auth.json`; null without a home folder. */
export function codexAuthFile(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const codexHome = envValue(env, 'CODEX_HOME', platform);
  if (codexHome) return p.join(codexHome, 'auth.json');
  const home = platform === 'win32' ? envValue(env, 'USERPROFILE', platform) || envValue(env, 'HOME', platform) : env.HOME;
  return home ? p.join(home, '.codex', 'auth.json') : null;
}

const INSTALL_HINTS: Record<AgentCli, string> = { claude: CLAUDE_INSTALL_HINT, codex: CODEX_INSTALL_HINT, opencode: OPENCODE_INSTALL_HINT };

// ---------------------------------------------------------------------------
// *(halugraph AI, spec §11.6, §13.17 The launcher)* OpenCode with the workspace's halugraph AI
// ---------------------------------------------------------------------------

/**
 * *(halugraph AI)* What a hosted project server knows of the workspace's halugraph AI (`HostedStartOptions.ai`, from the
 * supervisor's spec — spec §13.17 The workspace's side): the model and the two files the supervisor wrote.
 */
export interface HalugraphAiDeps {
  /** The model (`AI_MODEL_RE`), e.g. "gemini-3.8-flash". */
  model: string;
  /**
   * Every model the two files offer, `model` first; only where the site lists its models (cloud.yaml `ai.models`). Without
   * it there is only `model`, and neither the detection nor a launch names a list.
   */
  models?: string[];
  /** *(the local model)* The files offer it too: its id (`local-…`) and what people see. Never in `models`, never the default. */
  local?: { model: string; name: string };
  /** The workspace's OpenCode config for halugraph AI (absolute; `/tmp/halugraph-ai/opencode.json`). */
  opencodeConfig: string;
  /** The launcher script (absolute; `/tmp/halugraph-ai/opencode`): exports the config, then execs `opencode`. */
  launcher: string;
}

/** *(halugraph AI)* The tab title of OpenCode started with halugraph AI. */
export const HALUGRAPH_AI_TERMINAL_TITLE = 'OpenCode · halugraph AI';
/** *(halugraph AI)* 409 on a hosted server without the capability (started before `ai:`, or the files are gone). */
export const HALUGRAPH_AI_RESTART_REFUSAL = {
  error: 'halugraph AI is not available in this workspace yet',
  hint: 'Restart the workspace (File → Restart workspace…) to get it.',
} as const;
/** *(halugraph AI)* 409 on a local server. */
export const HALUGRAPH_AI_LOCAL_REFUSAL = { error: 'halugraph AI exists on halugraph.com only' } as const;
/** *(halugraph AI)* 409 when the session's default shell is not POSIX (hosted terminals are bash). */
export const HALUGRAPH_AI_SHELL_REFUSAL = { error: 'halugraph AI starts from a bash terminal' } as const;
/** *(halugraph AI)* 409 for a model that this workspace's files do not have (they are written when a project starts); a local one by its name where that is known. */
export const halugraphAiModelRefusal = (model: string) => ({
  error: say`halugraph AI does not offer ${model} in this workspace`,
  hint: 'Restart the workspace (File → Restart workspace…) to get the current models.',
});

/** Is `file` a regular file — `lstat`: a symlink (to anything) is not one. Never throws. */
function isRegularFileNoFollow(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * *(halugraph AI)* Both of the workspace's files exist as regular files (`lstat`, never followed) and the model is
 * well-formed. `isRegularFile` is injected in tests.
 */
export function halugraphAiFilesReady(deps: HalugraphAiDeps, isRegularFile: (file: string) => boolean = isRegularFileNoFollow): boolean {
  return isAiModel(deps.model) && isRegularFile(deps.opencodeConfig) && isRegularFile(deps.launcher);
}

/**
 * *(halugraph AI, spec §13.17 The launcher)* The line typed to start OpenCode with halugraph AI: `<launcher> --prompt "<prompt>"`
 * (the launcher quoted like any argument), e.g. `/tmp/halugraph-ai/opencode --prompt "Read AGENTS.md and strictly
 * follow it."` — §11.6's "exactly two arguments" holds; only the program word differs. POSIX shells only (hosted
 * terminals are bash): null for PowerShell, cmd and Git Bash. `model`: only for a launcher that offers several; it is its
 * first argument, `--halugraph-model=<model>`.
 */
export function halugraphAiLaunchCommand(shell: TerminalShellKind, launcher: string, platform: NodeJS.Platform = process.platform, model?: string): string | null {
  if (shellFamily(shell, platform) !== 'posix') return null;
  return [launcher, ...(model !== undefined ? [`--halugraph-model=${model}`] : []), ...PROMPT_ARGS.opencode, AGENT_PROMPT].map((w) => quoteArgFor(shell, w, platform)).join(' ');
}

/** The model ids one provider of the workspace's `opencode.json` has (its text; null: not there); none when it does not say. */
function configModelIds(text: string | null, provider: string): string[] {
  try {
    const config = JSON.parse(text ?? '') as { provider?: Record<string, { models?: unknown } | undefined> } | null;
    const models: unknown = config?.provider?.[provider]?.models;
    return typeof models === 'object' && models !== null ? Object.keys(models) : [];
  } catch {
    return [];
  }
}

/** The Gemini models the workspace's `opencode.json` offers, or null when it does not say. */
export function halugraphAiConfigModels(text: string | null): string[] | null {
  const ids = configModelIds(text, AI_PROVIDER_ID);
  return ids.length > 0 && ids.every(isAiModel) ? ids : null;
}

/** *(the local model)* The local model that file offers, or null. */
export function halugraphAiConfigLocal(text: string | null): string | null {
  const ids = configModelIds(text, AI_LOCAL_PROVIDER_ID);
  return ids.length === 1 && isAiLocalModel(ids[0]) ? ids[0] : null;
}

/**
 * *(halugraph AI, spec §13.17 The launcher)* How the launcher starts `asked` (none: this project server's default): with `model` as its
 * argument, or as it is; or the model it has to refuse. `inFiles`: what the workspace's files offer now. Every project start writes
 * them again, so after a change of the site's models they may offer others than this project server knows, with another default: a
 * launcher with several models is always told which one. A single model on both sides starts whatever the site has now.
 *
 * *(the local model)* It is decided first and alone: `localInFiles` is the one in those files. Named, it starts by name or is refused, never
 * Gemini in its place; a request that names nothing or a Gemini model never gets it.
 */
export function halugraphAiStart(ai: Pick<HalugraphAiDeps, 'model' | 'models' | 'local'>, inFiles: readonly string[] | null, asked?: string, localInFiles: string | null = null): { model?: string } | { refused: string } {
  if (isAiLocalModel(asked)) return asked === ai.local?.model && asked === localInFiles ? { model: asked } : { refused: asked };
  const known = ai.models ?? [ai.model];
  const now = inFiles ?? known;
  const model = asked ?? ai.model;
  if (!known.includes(model)) return { refused: model };
  if (now.length > 1) return now.includes(model) ? { model } : { refused: model };
  return now[0] === model || (asked === undefined && !ai.models) ? {} : { refused: model };
}

// ---------------------------------------------------------------------------
// *(OpenCode)* a model set up? (spec §11.6) — pure: the environment and the file reader are injected
// ---------------------------------------------------------------------------

/** An absolute folder from the environment (an XDG variable or a home), else null — a relative one is ignored. */
function absoluteDir(value: string | undefined, platform: NodeJS.Platform): string | null {
  if (!value) return null;
  return (platform === 'win32' ? path.win32 : path.posix).isAbsolute(value) ? value : null;
}

/** The home folder OpenCode's XDG paths default to: `HOME`; Windows `USERPROFILE`, then `HOME`. */
function opencodeHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  if (platform === 'win32') return absoluteDir(envValue(env, 'USERPROFILE', platform), platform) ?? absoluteDir(envValue(env, 'HOME', platform), platform);
  return absoluteDir(env.HOME, platform);
}

/**
 * *(OpenCode)* Where OpenCode keeps its credentials: `$XDG_DATA_HOME/opencode/auth.json` (an absolute
 * `XDG_DATA_HOME` only), else `<home>/.local/share/opencode/auth.json`; null without a home folder.
 */
export function opencodeAuthFile(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const data = absoluteDir(envValue(env, 'XDG_DATA_HOME', platform), platform);
  if (data) return p.join(data, 'opencode', 'auth.json');
  const home = opencodeHome(env, platform);
  return home ? p.join(home, '.local', 'share', 'opencode', 'auth.json') : null;
}

/** OpenCode's global config folder: `$XDG_CONFIG_HOME/opencode` (absolute only), else `<home>/.config/opencode`. */
function opencodeConfigDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const config = absoluteDir(envValue(env, 'XDG_CONFIG_HOME', platform), platform);
  if (config) return p.join(config, 'opencode');
  const home = opencodeHome(env, platform);
  return home ? p.join(home, '.config', 'opencode') : null;
}

/** A `"model"` or `"provider"` key in an OpenCode config text (JSON or JSONC). */
const OPENCODE_MODEL_KEY = /"(?:model|provider)"\s*:/;

/**
 * *(OpenCode, spec §11.6)* The API key variables that count as a model set up: each is a provider's variable in the
 * catalogue OpenCode 1.18.34 loads (models.dev: anthropic, openai, openrouter, google — `GEMINI_API_KEY` and
 * `GOOGLE_GENERATIVE_AI_API_KEY` —, groq, xai, deepseek, mistral, togetherai, fireworks-ai, cerebras, deepinfra).
 * OpenCode loads a provider whose variable is set before its own OpenCode Zen, so its default model is that
 * provider's (provider.ts `defaultModel`: the first provider loaded). Never a `*_API_KEY` wildcard:
 * other tools' keys (`TAVILY_API_KEY`, `LANGSMITH_API_KEY`, …) are no provider, and OpenCode would then take Zen's
 * free model. A key not listed only means the artist types the first prompt once; OpenCode Zen's own
 * `OPENCODE_API_KEY` is left out on purpose.
 */
export const OPENCODE_PROVIDER_KEY_VARS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'XAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'MISTRAL_API_KEY',
  'TOGETHER_API_KEY',
  'FIREWORKS_API_KEY',
  'CEREBRAS_API_KEY',
  'DEEPINFRA_API_KEY',
];
/** The global config file names OpenCode reads, in its order. */
const OPENCODE_GLOBAL_CONFIGS = ['config.json', 'opencode.json', 'opencode.jsonc'];
/** The project's own config file names. */
export const OPENCODE_PROJECT_CONFIGS: readonly string[] = ['opencode.json', 'opencode.jsonc'];

/** Text files the model check reads are read up to this size. */
const TEXT_CAP = 1024 * 1024;

/** A regular file's text (its first MiB), or null: missing, a folder, unreadable. Never throws. */
export function readTextFile(file: string): string | null {
  let fd: number | undefined;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(st.size, TEXT_CAP));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

/**
 * *(OpenCode, spec §11.6)* Is a model set up for OpenCode? True when any of these holds: `OPENCODE_AUTH_CONTENT` is
 * non-empty; OpenCode's auth.json (`opencodeAuthFile`) is a regular file with an entry (non-empty, and not an
 * empty `{}` — what `opencode auth logout` of the last provider leaves); the text of `OPENCODE_CONFIG_CONTENT`, of
 * the file `OPENCODE_CONFIG`, of the user's global config (`<config>/opencode/{config.json,opencode.json,
 * opencode.jsonc}`) or of the project's `opencode.json` / `opencode.jsonc` (with `projectRoot`) has a `"model"` or
 * `"provider"` key; or one of `OPENCODE_PROVIDER_KEY_VARS` has a value (any letter case on Windows, where it is one
 * variable) — never any other `*_API_KEY`. `readText` returns a file's text or null (a throw counts as null). Without
 * one OpenCode would quietly use OpenCode Zen's free model, so the launcher holds the first prompt back.
 */
export function opencodeModelSetUp(
  env: NodeJS.ProcessEnv,
  readText: (file: string) => string | null,
  platform: NodeJS.Platform = process.platform,
  projectRoot?: string,
): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const read = (file: string): string | null => {
    try {
      return readText(file);
    } catch {
      return null;
    }
  };
  const filled = (v: string | undefined) => v !== undefined && v.trim() !== '';
  if (filled(envValue(env, 'OPENCODE_AUTH_CONTENT', platform))) return true;
  if (OPENCODE_PROVIDER_KEY_VARS.some((name) => filled(envValue(env, name, platform)))) return true;
  const authFile = opencodeAuthFile(env, platform);
  const auth = authFile ? read(authFile) : null;
  if (auth !== null && auth.trim() !== '' && !/^\{\s*\}$/.test(auth.trim())) return true;
  const texts: (string | null | undefined)[] = [envValue(env, 'OPENCODE_CONFIG_CONTENT', platform)];
  const configFile = envValue(env, 'OPENCODE_CONFIG', platform);
  if (configFile) {
    // a relative path is OpenCode's own working folder: the project root, where the launcher starts it
    const file = p.isAbsolute(configFile) ? configFile : projectRoot ? p.join(projectRoot, configFile) : null;
    if (file) texts.push(read(file));
  }
  const globalDir = opencodeConfigDir(env, platform);
  if (globalDir) for (const name of OPENCODE_GLOBAL_CONFIGS) texts.push(read(p.join(globalDir, name)));
  if (projectRoot) for (const name of OPENCODE_PROJECT_CONFIGS) texts.push(read(p.join(projectRoot, name)));
  return texts.some((t) => typeof t === 'string' && OPENCODE_MODEL_KEY.test(t));
}

/** *(OpenCode)* Does the project root have an opencode.json / opencode.jsonc that is a regular file? */
function hasOpenCodeConfig(projectRoot: string): boolean {
  return OPENCODE_PROJECT_CONFIGS.some((name) => {
    try {
      return fs.statSync(path.join(projectRoot, name)).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Environment variable: a PATH used only to FIND the agent CLIs (the shells keep the real PATH). The e2e
 * harness sets it to its folder of fake CLIs, so a test can make `claude` missing although a real one is
 * installed further down PATH. Unset in normal use.
 */
export const AGENT_PATH_VAR = 'HALUGRAPH_AGENT_PATH';

/** Default time `<cli> --version` may take. */
export const VERSION_TIMEOUT_MS = 5000;
/** How long a detection result is reused. */
export const DETECT_TTL_MS = 10_000;
const OUTPUT_CAP = 64 * 1024;
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

// ---------------------------------------------------------------------------
// PATH lookup
// ---------------------------------------------------------------------------

/** An environment variable by name — case-insensitively on Windows (`Path`, `PATH`). */
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return env[name];
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) if (key.toLowerCase() === lower) return env[key];
  return undefined;
}

/**
 * Split a Windows PATH at the `;` outside double quotes, dropping the quotes (like cmd.exe / `where`: a
 * quoted entry may contain `;`; an unbalanced quote runs to the end).
 */
function splitWindowsPath(raw: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of raw) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ';' && !quoted) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

/** The PATH entries to search, in order (see the module header). */
export function pathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  const raw = envValue(env, 'PATH', platform) ?? '';
  const out: string[] = [];
  for (let entry of platform === 'win32' ? splitWindowsPath(raw) : raw.split(':')) {
    if (platform === 'win32') {
      entry = entry.trim();
      entry = entry.replace(/%([^%;]+)%/g, (m, name: string) => envValue(env, name, platform) ?? m);
      if (!path.win32.isAbsolute(entry)) continue; // `C:x` is relative to that drive's current folder
    } else if (!entry.startsWith('/')) {
      continue;
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

/** PATHEXT as a list of lower-case extensions with their dot (Windows). */
export function pathExtensions(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'win32'): string[] {
  const raw = envValue(env, 'PATHEXT', platform);
  const list = (raw && raw.trim() ? raw : DEFAULT_PATHEXT)
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== '')
    .map((e) => (e.startsWith('.') ? e : `.${e}`));
  return [...new Set(list)];
}

/** Join a PATH entry and a file name with the entry's own separator style. */
function joinEntry(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.endsWith('/') || dir.endsWith('\\') ? `${dir}${name}` : `${dir}${sep}${name}`;
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    await fsp.access(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * The absolute path `name` resolves to on the PATH of `env`, or null. `platform` selects the rules
 * (Windows rules also run on POSIX, for tests).
 */
export async function findExecutable(name: string, opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  if (!name || /[\\/]/.test(name)) return null;
  const dirs = pathEntries(env, platform);
  if (platform !== 'win32') {
    for (const dir of dirs) {
      const file = joinEntry(dir, name);
      if (await isExecutableFile(file, platform)) return file;
    }
    return null;
  }
  const exts = pathExtensions(env, platform);
  for (const dir of dirs) {
    const entries = await listDir(dir);
    if (entries.length === 0) continue;
    const byLower = new Map<string, string>();
    for (const e of entries) if (!byLower.has(e.toLowerCase())) byLower.set(e.toLowerCase(), e);
    for (const ext of exts) {
      const real = byLower.get(`${name.toLowerCase()}${ext}`);
      if (!real) continue;
      const file = joinEntry(dir, real);
      if (await isExecutableFile(file, platform)) return file;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// --version
// ---------------------------------------------------------------------------

export interface VersionOutput {
  /** stdout + stderr (capped). */
  output: string;
  code: number | null;
  timedOut: boolean;
  /** Spawning failed (ENOENT, EACCES, …). */
  error?: string;
  /** The error's code when spawning failed (`ENOENT`, `ENOEXEC`, `EFTYPE`, …). */
  errno?: string;
}

/** Remove ANSI escape sequences (colours, OSC titles) from CLI output. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g, '');
}

function isBatchFile(file: string): boolean {
  return /\.(cmd|bat)$/i.test(file);
}

/**
 * Kill a probe's tree. `exited`: the child already exited and was reaped — its pid may belong to another
 * process by now, so only its process group (a pgid stays reserved while members live) is signalled.
 */
function killTree(pid: number | undefined, exited = false): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    if (exited) return; // the group is empty: nothing left behind
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

/**
 * Run `<file> --version` (see the module header). Never rejects; never leaves a process behind after
 * a timeout.
 */
export function probeVersion(file: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<VersionOutput> {
  const timeoutMs = opts.timeoutMs ?? VERSION_TIMEOUT_MS;
  const env = { ...(opts.env ?? process.env), NO_COLOR: '1', CI: '1' };
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      if (process.platform === 'win32' && isBatchFile(file)) {
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoteCmd(file)} --version"`], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } else {
        child = spawn(file, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
      }
    } catch (err) {
      const errno = (err as NodeJS.ErrnoException).code;
      resolve({ output: '', code: null, timedOut: false, error: (err as Error).message, ...(errno ? { errno } : {}) });
      return;
    }
    let output = '';
    let settled = false;
    const onData = (d: Buffer) => {
      if (output.length < OUTPUT_CAP) output += d.toString('utf8').slice(0, OUTPUT_CAP - output.length);
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    const finish = (result: Omit<VersionOutput, 'output'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // a grandchild may still hold the pipes: stop listening, never wait for them
      child.stdout!.destroy();
      child.stderr!.destroy();
      resolve({ output, ...result });
    };
    const timer = setTimeout(() => {
      killTree(child.pid);
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.once('error', (err: NodeJS.ErrnoException) => finish({ code: null, timedOut: false, error: err.message, ...(err.code ? { errno: err.code } : {}) }));
    child.once('exit', (code) => {
      // give the pipes a moment to deliver what was written right before exiting
      setTimeout(() => finish({ code, timedOut: false }), 50);
      // an exited CLI must not leave children behind either (POSIX: its process group)
      if (process.platform !== 'win32') killTree(child.pid, true);
    });
  });
}

/** A semantic version (captured without its `v`). */
const SEMVER = String.raw`v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)`;
/**
 * The shapes in which Claude Code's `--version` presents its version, most specific first: `X.Y.Z (Claude
 * Code)`, `Claude Code X.Y.Z`, or a line that is just a version — never any number inside an error message
 * (`Node.js v16.20.2 …`).
 */
const CLAUDE_VERSION_SHAPES = [
  new RegExp(String.raw`(?<![\w.])${SEMVER}\s*\(Claude Code\)`, 'i'),
  new RegExp(String.raw`\bclaude[- ]code\s+${SEMVER}(?![\w.])`, 'i'),
  new RegExp(String.raw`^${SEMVER}$`),
];

/** *(OpenCode)* OpenCode prints the bare version: a line that is only `v?X.Y.Z…`. */
const OPENCODE_VERSION_LINE = new RegExp(String.raw`^${SEMVER}$`);
/**
 * *(OpenCode)* A preview build: `0.0.0-<channel>-<YYYYMMDDHHMM>` (OpenCode's packages/script/src/index.ts — the npm
 * dist-tags `beta`, `next`, `dev`, and any build from source, whose channel is its git branch, `/` included). The
 * channel starts with a letter, so a Go pseudo-version (`v0.0.0-<14 digits>-<commit>`) is never one.
 */
const OPENCODE_PREVIEW_LINE = /^v?(0\.0\.0-[A-Za-z]\S*-\d{12})$/;

/**
 * The version (and for Codex / OpenCode, whether it is outdated) in `<cli> --version` output. *(OpenCode)* only a
 * line that is just a version counts; major 0 is outdated (a pre-1.0 OpenCode, or the archived Go `opencode`) — except
 * a preview build (`OPENCODE_PREVIEW_LINE`: `preview: true`, current).
 */
export function parseAgentVersion(agent: AgentCli, output: string): { version?: string; outdated?: boolean; preview?: boolean } {
  const lines = stripAnsi(output)
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  if (agent === 'opencode') {
    for (const line of lines) {
      const preview = OPENCODE_PREVIEW_LINE.exec(line);
      if (preview) return { version: preview[1], outdated: false, preview: true };
      const m = OPENCODE_VERSION_LINE.exec(line);
      if (m) return { version: m[1], outdated: /^0\./.test(m[1]) };
    }
    return {};
  }
  if (agent === 'codex') {
    for (const line of lines) {
      const m = /^codex(?:-cli)?\s+v?(\d+\.\d+\.\d+\S*)/i.exec(line);
      if (m) return { version: m[1], outdated: false };
    }
    for (const line of lines) {
      const m = /^v?(\d+\.\d+\.\d+\S*)$/.exec(line);
      if (m) return { version: m[1], outdated: /^0\.1\./.test(m[1]) };
    }
    return {};
  }
  for (const shape of CLAUDE_VERSION_SHAPES) {
    for (const line of lines) {
      const m = shape.exec(line);
      if (m) return { version: m[1] };
    }
  }
  return {};
}

/** *(OpenCode)* Does a `--version` probe show the broken npm install (`OPENCODE_BROKEN_PATTERNS`)? */
export function opencodeBrokenInstall(out: VersionOutput, platform: NodeJS.Platform = process.platform): boolean {
  const text = `${stripAnsi(out.output)}\n${out.error ?? ''}`;
  const P = OPENCODE_BROKEN_PATTERNS;
  if (P.text.test(text) || (out.errno !== undefined && P.errno.includes(out.errno))) return true;
  if (platform !== 'win32') return false;
  return P.windowsText.test(text) || out.code === P.windowsCode || (out.errno !== undefined && P.windowsErrno.includes(out.errno));
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  /** Replaces `probeVersion` (tests). */
  probe?: (file: string, opts: { timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<VersionOutput>;
  /**
   * *(M7)* Hosted mode's sign-in hints: a found, current Codex without a login gets `CODEX_DEVICE_AUTH_HINT`;
   * *(OpenCode)* a found, current OpenCode without a model gets `OPENCODE_SIGN_IN_HINT` (else `OPENCODE_NO_MODEL_HINT`).
   */
  loginHints?: boolean;
  /**
   * *(OpenCode)* The project root: a found, current OpenCode gets `OPENCODE_NO_CONFIG_HINT` while it has neither
   * `opencode.json` nor `opencode.jsonc` as a regular file, and its config counts for the model check.
   */
  projectRoot?: string;
  /** *(OpenCode)* Reads a text file for the model check (default `readTextFile`; tests). */
  readText?: (file: string) => string | null;
  /**
   * *(halugraph AI)* Hosted only: the workspace's halugraph AI files — a found, current OpenCode gets
   * `halugraphAi: {model, models?, local?}` while both are regular files (`halugraphAiFilesReady`).
   */
  halugraphAi?: HalugraphAiDeps;
  /** *(halugraph AI)* The regular-file check of those files (default `lstat`; tests). */
  isRegularFile?: (file: string) => boolean;
  /** *(brands)* The CLIs `AgentDetector` looks for (default: all); no other program is run. */
  agents?: readonly AgentCli[];
}

/**
 * Find one agent CLI and read its version. A found, current CLI's hints are joined in this order: *(OpenCode)*
 * no opencode.json → the version (older than checked, or unreadable); *(halugraph AI)* the no-model (local) /
 * sign-in (hosted) hint is `modelHint`, apart from them; Codex: the version → its device-auth hint (hosted). Missing
 * and outdated CLIs get only their own hint. *(halugraph AI)* A found, current OpenCode gets `halugraphAi` while the
 * workspace's files are there (`DetectOptions.halugraphAi`).
 */
export async function detectAgent(agent: AgentCli, opts: DetectOptions = {}): Promise<AgentCliInfo> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const agentPath = env[AGENT_PATH_VAR];
  const searchEnv = agentPath === undefined ? env : { PATH: agentPath, PATHEXT: envValue(env, 'PATHEXT', platform) };
  const file = await findExecutable(agent, { env: searchEnv, platform: opts.platform });
  if (!file) return { id: agent, found: false, hint: INSTALL_HINTS[agent] };
  const out = await (opts.probe ?? probeVersion)(file, { timeoutMs: opts.timeoutMs ?? VERSION_TIMEOUT_MS, env });
  const parsed = parseAgentVersion(agent, out.output);
  const info: AgentCliInfo = { id: agent, found: true, path: file };
  if (parsed.version) info.version = parsed.version;
  if (parsed.outdated) {
    info.outdated = true;
    info.hint = agent === 'opencode' ? OPENCODE_OUTDATED_HINT : CODEX_OUTDATED_HINT;
    return info;
  }
  if (!parsed.version && agent === 'opencode' && opencodeBrokenInstall(out, platform)) {
    info.outdated = true;
    info.hint = OPENCODE_REINSTALL_HINT;
    return info;
  }
  let versionHint: string | undefined;
  if (!parsed.version) {
    const why = out.timedOut ? `\`${agent} --version\` did not answer within ${Math.round((opts.timeoutMs ?? VERSION_TIMEOUT_MS) / 1000)} s` : out.error ? `\`${agent} --version\` failed: ${out.error}` : `\`${agent} --version\` printed no version`;
    versionHint = `${why}. It may still work — try it in a terminal.`;
  } else if (agent === 'opencode' && parsed.preview) {
    versionHint = opencodePreviewHint(parsed.version);
  } else if (agent === 'opencode' && compareVersions(parsed.version, OPENCODE_TESTED_VERSION) < 0) {
    versionHint = opencodeOlderHint(parsed.version);
  }
  const hints: string[] = [];
  if (agent === 'opencode') {
    if (opts.projectRoot !== undefined && !hasOpenCodeConfig(opts.projectRoot)) hints.push(OPENCODE_NO_CONFIG_HINT);
    if (versionHint) hints.push(versionHint);
    if (!opencodeModelSetUp(env, opts.readText ?? readTextFile, platform, opts.projectRoot)) {
      info.firstPrompt = false;
      // *(halugraph AI)* apart from `hint`: the card hides it while halugraph AI is chosen
      info.modelHint = opts.loginHints ? OPENCODE_SIGN_IN_HINT : OPENCODE_NO_MODEL_HINT;
    }
    if (opts.halugraphAi && halugraphAiFilesReady(opts.halugraphAi, opts.isRegularFile)) {
      const { model, models, local: known, opencodeConfig } = opts.halugraphAi;
      // another project's start may have written the files without it
      const local = known && halugraphAiConfigLocal((opts.readText ?? readTextFile)(opencodeConfig)) === known.model ? known : undefined;
      info.halugraphAi = { model, ...(models ? { models: [...models] } : {}), ...(local ? { local: { ...local } } : {}) };
    }
  } else {
    if (versionHint) hints.push(versionHint);
    if (agent === 'codex' && opts.loginHints) {
      const auth = codexAuthFile(env, platform);
      if (!auth || !fs.existsSync(auth)) hints.push(CODEX_DEVICE_AUTH_HINT);
    }
  }
  if (hints.length > 0) info.hint = hints.join(' ');
  return info;
}

/** Detection of every agent CLI, cached (see the module header). */
export class AgentDetector {
  private cached: { at: number; agents: AgentCliInfo[] } | null = null;
  private inflight: Promise<AgentCliInfo[]> | null = null;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: DetectOptions & { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? DETECT_TTL_MS;
    this.now = opts.now ?? (() => performance.now());
  }

  /** Every agent CLI (cached for `ttlMs`; `refresh` forces a new look). */
  async available(refresh = false): Promise<AgentCliInfo[]> {
    if (!refresh && this.cached && this.now() - this.cached.at < this.ttlMs) return this.cached.agents;
    if (this.inflight) return this.inflight;
    const run = Promise.all((this.opts.agents ?? AGENT_CLIS).map((a) => detectAgent(a, this.opts)));
    this.inflight = run;
    try {
      const agents = await run;
      this.cached = { at: this.now(), agents };
      return agents;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  /** One agent CLI (one of `opts.agents`). */
  async get(agent: AgentCli, refresh = false): Promise<AgentCliInfo> {
    return (await this.available(refresh)).find((a) => a.id === agent)!;
  }

  /** Drop the cached result: the next look probes again. */
  invalidate(): void {
    this.cached = null;
  }

  /** *(OpenCode)* `opencodeModelSetUp` now, with this detector's environment and project root (the launch re-checks). */
  modelSetUp(): boolean {
    return opencodeModelSetUp(this.opts.env ?? process.env, this.opts.readText ?? readTextFile, this.opts.platform ?? process.platform, this.opts.projectRoot);
  }

  /** *(halugraph AI)* The workspace's halugraph AI files when both exist now (the launch checks again), else null. */
  halugraphAi(): HalugraphAiDeps | null {
    const deps = this.opts.halugraphAi;
    return deps && halugraphAiFilesReady(deps, this.opts.isRegularFile) ? deps : null;
  }

  /** *(halugraph AI)* The models those files offer now (`halugraphAiConfigModels`, `halugraphAiConfigLocal`). */
  halugraphAiInFiles(): { models: string[] | null; local: string | null } {
    const file = this.opts.halugraphAi?.opencodeConfig;
    const text = file === undefined ? null : (this.opts.readText ?? readTextFile)(file);
    return { models: halugraphAiConfigModels(text), local: halugraphAiConfigLocal(text) };
  }
}

// ---------------------------------------------------------------------------
// the launch command
// ---------------------------------------------------------------------------

type ShellFamily = 'posix' | 'gitbash' | 'cmd' | 'powershell';

/** The quoting family of a session shell (`default` → POSIX, or PowerShell on a Windows server). */
export function shellFamily(shell: TerminalShellKind, platform: NodeJS.Platform = process.platform): ShellFamily {
  switch (shell) {
    case 'gitbash':
      return 'gitbash';
    case 'cmd':
      return 'cmd';
    case 'powershell':
    case 'pwsh':
      return 'powershell';
    case 'default':
      return platform === 'win32' ? 'powershell' : 'posix';
    default:
      return 'posix';
  }
}

/**
 * Quote one argument for a shell: double quotes when the text is literal inside them in that shell
 * (what a person would type), else the shell's own quoting from shared/shellCommands.ts.
 */
export function quoteArgFor(shell: TerminalShellKind, value: string, platform: NodeJS.Platform = process.platform): string {
  const family = shellFamily(shell, platform);
  const plain = /^[A-Za-z0-9_\-./:@+=,]+$/.test(value);
  if (plain) return value;
  switch (family) {
    case 'cmd':
      return quoteCmd(value);
    case 'powershell':
      return /^[^"$`“”„\u0000-\u001f]*$/.test(value) ? `"${value}"` : quotePowerShell(value);
    default:
      return /^[^"$`\\!\u0000-\u001f]*$/.test(value) ? `"${value}"` : quotePosix(value);
  }
}

/**
 * The program to type for an agent CLI found at `file` (see the module header): the plain name, or
 * `<name>.cmd` / `cmd //c <name>.cmd` where the plain name would fail on Windows.
 */
export function programWord(agent: AgentCli, shell: TerminalShellKind, file: string | undefined, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync): string {
  if (platform !== 'win32' || !file) return agent;
  const m = /\.(cmd|bat)$/i.exec(file);
  if (!m) return agent;
  const family = shellFamily(shell, platform);
  const withExt = `${agent}.${m[1].toLowerCase()}`;
  if (family === 'powershell') return withExt;
  // Git Bash: the sh shim npm writes next to the .cmd; else the .cmd through cmd.exe — bash starting a .cmd
  // itself breaks when its folder has a space (cmd.exe strips the quotes of the path; measured on Windows)
  if (family === 'gitbash') return exists(file.slice(0, -m[0].length)) ? agent : `cmd //c ${withExt}`;
  return agent;
}

/**
 * The line typed into the session's shell to start the agent (no line ending): the program, `args`, then
 * `PROMPT_ARGS[agent]` and the prompt — *(OpenCode)* `opencode --prompt "…"`. `firstPrompt` false leaves the
 * prompt (and its flag) out: OpenCode without a model set up starts plain.
 */
export function agentLaunchCommand(
  agent: AgentCli,
  shell: TerminalShellKind,
  file?: string,
  platform: NodeJS.Platform = process.platform,
  exists?: (p: string) => boolean,
  args: readonly string[] = [],
  firstPrompt = true,
): string {
  const words = [...args, ...(firstPrompt ? [...PROMPT_ARGS[agent], AGENT_PROMPT] : [])];
  return [programWord(agent, shell, file, platform, exists), ...words.map((a) => quoteArgFor(shell, a, platform))].join(' ');
}

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

/** *(auto start, spec §13.17)* What decides, next to the launches of this run, whether halugraph AI may start by itself. */
export interface AutoStartDeps {
  /** An agent is connected, or was heard in this run (`AgentBridge.presence`). */
  agentSeen(): boolean;
  /** The user's choice for this clone (`Git.autoStartAllowed`); a failure counts as no. */
  allowed(): Promise<boolean>;
  setAllowed(allowed: boolean): Promise<void>;
  /** It started (the server then looks whether something already waits for it). */
  started?(): void;
  /** The choice could not be written: said once until it is. It holds in this run, and later requests try again. */
  notWritten?(err: unknown): void;
}

/** *(auto start)* Another git command may hold the lock of the configuration for a moment. */
const CHOICE_RETRY_MS = 250;

/** *(auto start)* The refusal; the page never shows it. */
export const AUTO_START_REFUSAL = { error: 'halugraph AI does not start by itself here now', code: 'auto-start-refused' } as const;

export interface AgentRoutesDeps {
  detector: AgentDetector;
  /** The terminal manager's session factory (`TerminalManager.createSession`). */
  createSession: (opts: CreateSessionOptions) => Promise<TerminalInfo> | TerminalInfo;
  platform?: NodeJS.Platform;
  /** *(M7)* Extra arguments of the Codex line (hosted mode: `CODEX_HOSTED_SANDBOX_ARGS`). */
  codexArgs?: readonly string[];
  /**
   * *(M7, zip; spec §11.6)* Hosted only: the project's agent-files record (null: none). `GET /available` adds it as
   * `agentFiles` (read at most once per `DETECT_TTL_MS`, again on `?refresh=1`; a failure → the `unknown` variant).
   */
  agentFiles?: () => Promise<AgentFilesInfo | null>;
  /** *(M7, zip)* Hosted only: removes the record — `POST /agent-files/dismiss {}` exists only with it (else 404). */
  dismissAgentFiles?: () => Promise<void>;
  /** The clock of the record's cache (default `performance.now`; tests). */
  now?: () => number;
  /**
   * *(halugraph AI)* A hosted project server: a halugraph AI launch without the capability says to restart the
   * workspace (`HALUGRAPH_AI_RESTART_REFUSAL`); else that it exists on halugraph.com only. The capability itself is
   * the detector's (`AgentDetector.halugraphAi()`).
   */
  hosted?: boolean;
  /**
   * *(halugraph AI)* The kind of shell a session without one runs (`TerminalManager.defaultShellKind`; null: none): a
   * halugraph AI launch is refused before a session starts when it is not POSIX. Absent: checked in the session only.
   */
  defaultShell?: () => TerminalShellKind | null;
  /** *(auto start, spec §13.17)* Hosted only: halugraph AI may start by itself (`AutoStartDeps`). Absent: never. */
  autoStart?: AutoStartDeps;
  /** *(brands, spec §13.18)* The AIs the site offers: listed in `GET /available`, and a launch of another is refused. Absent: all. */
  offer?: readonly OfferedAi[];
}

/**
 * *(brands, spec §13.18)* Why the site's launcher does not start this, or null. 409 and not 403, which the page takes for an old
 * terminal token and tries again.
 */
export function offerRefusal(offer: AgentOffer, agent: AgentCli, ai?: 'halugraph'): { error: string; hint: string } | null {
  if (offer === null || mayLaunch(offer, agent, ai)) return null;
  const what = ai === 'halugraph' ? 'This AI' : agent === 'opencode' && offer.includes('site') ? 'OpenCode with your own AI' : AGENT_NAMES[agent];
  const names = offer.map((a) => (a === 'site' ? say(HALUGRAPH_AI) : OFFERED_AI_NAMES[a]));
  return { error: `${what} is not offered on this site`, hint: names.length > 0 ? `Choose one of: ${names.join(', ')}.` : 'This site has no AI agent at the moment.' };
}

/** *(M7, zip)* The record exists but cannot be read (spec §11.6: a neutral note, never silence). */
const UNKNOWN_AGENT_FILES: AgentFilesInfo = { changed: [], count: 0, unknown: true };

/** A launch accepts exactly the sizes a session accepts (sessions.ts: 1…MAX_TERMINAL_SIZE for both). */
export const MAX_TERMINAL_COLS = MAX_TERMINAL_SIZE;
export const MAX_TERMINAL_ROWS = MAX_TERMINAL_SIZE;

function isAgentCli(v: unknown): v is AgentCli {
  return typeof v === 'string' && (AGENT_CLIS as readonly string[]).includes(v);
}

function sizeField(body: Record<string, unknown>, field: 'cols' | 'rows', max: number): number {
  const v = body[field];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    throw new StoreError(400, `"${field}" must be a whole number between 1 and ${max}`, `Send the terminal size in characters, e.g. {"cols": 80, "rows": 24}.`);
  }
  return v;
}

/** The hint of a bad launch body: `Send {"agent": "claude" | "codex" | "opencode", …}`. */
const LAUNCH_BODY_HINT = `Send {"agent": ${AGENT_CLIS.map((a) => JSON.stringify(a)).join(' | ')}, "cols": 80, "rows": 24}.`;

/** *(halugraph AI)* The hint of a bad `ai`. */
const AI_BODY_HINT = 'Send {"agent": "opencode", "ai": "halugraph", "cols": 80, "rows": 24} for OpenCode with halugraph AI, or leave "ai" out.';

/** *(halugraph AI)* The hint of a bad `aiModel`. */
const aiModelBodyHint = (local: boolean) => `Send one of the models of GET /api/agents/available ("halugraphAi": {"models": […]${local ? ', "local": {"model": …}' : ''}}) together with "ai": "halugraph", or leave "aiModel" out for the default.`;

/** Validate a POST /api/agents/launch body. *(halugraph AI)* `ai: 'halugraph'` only with `agent: 'opencode'`, `aiModel` only with `ai`; `local`: this workspace has a local model, so its texts name one. */
export function parseLaunchRequest(body: unknown, local: () => boolean = () => false): AgentLaunchRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new StoreError(400, 'the request body must be a JSON object', LAUNCH_BODY_HINT);
  }
  const b = body as Record<string, unknown>;
  if (!isAgentCli(b.agent)) throw new StoreError(400, `"agent" must be one of ${AGENT_CLIS.join(', ')}`, LAUNCH_BODY_HINT);
  const request: AgentLaunchRequest = { agent: b.agent, cols: sizeField(b, 'cols', MAX_TERMINAL_COLS), rows: sizeField(b, 'rows', MAX_TERMINAL_ROWS) };
  if (b.ai !== undefined) {
    if (b.ai !== 'halugraph') throw new StoreError(400, '"ai" must be "halugraph" (or left out)', AI_BODY_HINT);
    if (b.agent !== 'opencode') throw new StoreError(400, '"ai" is for OpenCode only', AI_BODY_HINT);
    request.ai = 'halugraph';
  }
  if (b.aiModel !== undefined) {
    if (request.ai !== 'halugraph') throw new StoreError(400, say('"aiModel" is for halugraph AI only'), aiModelBodyHint(local()));
    if (!isAiChoiceId(b.aiModel)) throw new StoreError(400, local() ? '"aiModel" must be the name of a Gemini model or of the local one' : '"aiModel" must be a Gemini model name', aiModelBodyHint(local()));
    request.aiModel = b.aiModel;
  }
  if (b.auto !== undefined) {
    if (b.auto !== true || request.ai !== 'halugraph') throw new StoreError(400, '"auto" must be true, together with "ai": "halugraph" (or left out)', AI_BODY_HINT);
    request.auto = true;
  }
  return request;
}

/** *(brands)* Every hint of the detection is a sentence of ours (a version at most stands in it). */
const said = (hint: string | undefined) => hint && say(hint);
const inSiteWords = (a: AgentCliInfo): AgentCliInfo => ({ ...a, ...(a.hint ? { hint: said(a.hint) } : {}), ...(a.modelHint ? { modelHint: said(a.modelHint) } : {}) });

function wantsRefresh(req: Request): boolean {
  const v = req.query.refresh;
  return v === '1' || v === 'true' || v === '';
}

/**
 * `GET <router>/available[?refresh=1]` and `POST <router>/launch` on `router` (mounted at `/api/agents`,
 * behind the terminal guard — see `agentLauncher`).
 */
export function registerAgentRoutes(router: Router, deps: AgentRoutesDeps): Router {
  // *(M7, zip)* the agent-files record, cached like the detection (hosted only: `deps.agentFiles`)
  const now = deps.now ?? (() => performance.now());
  let filesCache: { at: number; value: AgentFilesInfo | null } | null = null;
  const agentFiles = async (refresh: boolean): Promise<AgentFilesInfo | null> => {
    if (!deps.agentFiles) return null;
    if (!refresh && filesCache && now() - filesCache.at < DETECT_TTL_MS) return filesCache.value;
    let value: AgentFilesInfo | null;
    try {
      const got = await deps.agentFiles();
      value = got === null ? null : (asAgentFilesInfo(got) ?? { ...UNKNOWN_AGENT_FILES, changed: [] });
    } catch {
      value = { ...UNKNOWN_AGENT_FILES, changed: [] };
    }
    filesCache = { at: now(), value };
    return value;
  };
  // *(auto start)* once a launch was asked for in this run, by hand or by itself, nothing starts by itself any more
  let launched = false;
  let claimed = false;
  const auto = deps.autoStart;
  const autoAllowed = async (files: () => Promise<AgentFilesInfo | null>): Promise<boolean> =>
    auto !== undefined && !auto.agentSeen() && (await files()) === null && (await choice()) && !auto.agentSeen();
  /** A choice that could not be written yet; it counts before what the clone says. */
  let unwritten: { allowed: boolean } | null = null;
  let complained = false;
  const writeChoice = async (): Promise<unknown> => {
    const mine = unwritten;
    if (!auto || !mine) return null;
    try {
      await auto.setAllowed(mine.allowed);
    } catch (err) {
      return err ?? new Error('unknown');
    }
    if (unwritten === mine) unwritten = null;
    complained = false;
    return null;
  };
  const setAutoAllowed = async (allowed: boolean): Promise<void> => {
    if (!auto) return;
    unwritten = { allowed };
    if ((await writeChoice()) === null) return;
    await new Promise((r) => setTimeout(r, CHOICE_RETRY_MS));
    const err = await writeChoice();
    if (err === null || complained) return;
    complained = true;
    auto.notWritten?.(err);
  };
  const choice = async (): Promise<boolean> => {
    await writeChoice();
    return unwritten ? unwritten.allowed : auto!.allowed().catch(() => false);
  };
  if (auto) {
    router.post('/auto-start', async (req, res, next) => {
      try {
        const allowed = (req.body as Partial<AutoStartRequest> | undefined)?.allowed;
        if (typeof allowed !== 'boolean') throw new StoreError(400, '"allowed" must be true or false', 'Send {"allowed": false}.');
        await setAutoAllowed(allowed);
        res.set('Cache-Control', 'no-store').json({ allowed } satisfies AutoStartResponse);
      } catch (err) {
        next(err);
      }
    });
  }
  router.get('/available', async (req, res, next) => {
    try {
      const refresh = wantsRefresh(req);
      const [agents, files] = await Promise.all([deps.detector.available(refresh), agentFiles(refresh)]);
      const mayAuto = auto !== undefined && !launched && !claimed && mayLaunch(deps.offer ?? null, 'opencode', 'halugraph') && deps.detector.halugraphAi() !== null && (await autoAllowed(async () => files)) && !launched && !claimed;
      const body: AgentsAvailableResponse = { agents: agents.map(inSiteWords), ...(files ? { agentFiles: files } : {}), ...(deps.offer ? { offered: [...deps.offer] } : {}), ...(mayAuto ? { autoStart: true as const } : {}) };
      res.set('Cache-Control', 'no-store').json(body);
    } catch (err) {
      next(err);
    }
  });
  if (deps.dismissAgentFiles) {
    const dismiss = deps.dismissAgentFiles;
    router.post('/agent-files/dismiss', async (req, res, next) => {
      try {
        const body: unknown = req.body ?? {};
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new StoreError(400, 'the request body must be a JSON object', 'Send {}.');
        await dismiss();
        filesCache = null;
        res.set('Cache-Control', 'no-store').json({ ok: true } satisfies AgentFilesDismissResponse);
      } catch (err) {
        next(err);
      }
    });
  }
  router.post('/launch', async (req, res, next) => {
    let mine = false;
    const refused = () => new StoreError(409, say(AUTO_START_REFUSAL.error), undefined, AUTO_START_REFUSAL.code);
    try {
      const request = parseLaunchRequest(req.body, () => deps.detector.halugraphAi()?.local !== undefined);
      const isLocal = isAiLocalModel(request.aiModel);
      if (request.auto) {
        // (the local model) only a person starts it
        if (isLocal) throw refused();
        // taken before anything is awaited: of two pages that ask at once, one gets it
        if (launched || claimed) throw refused();
        claimed = mine = true;
        if (!(await autoAllowed(() => agentFiles(true)))) throw refused();
      }
      const notOffered = offerRefusal(deps.offer ?? null, request.agent, request.ai);
      if (notOffered) throw new StoreError(409, notOffered.error, notOffered.hint);
      // *(halugraph AI)* the capability is checked now (the files may have gone since the cached detection)
      const ai = request.ai === 'halugraph' ? deps.detector.halugraphAi() : null;
      if (request.ai === 'halugraph' && !ai) {
        const refusal: { error: string; hint?: string } = deps.hosted ? HALUGRAPH_AI_RESTART_REFUSAL : HALUGRAPH_AI_LOCAL_REFUSAL;
        throw new StoreError(409, say(refusal.error), refusal.hint);
      }
      const now = deps.detector.halugraphAiInFiles();
      const start = ai ? halugraphAiStart(ai, now.models, request.aiModel, now.local) : {};
      if ('refused' in start) {
        const refusal = halugraphAiModelRefusal(start.refused === ai?.local?.model ? ai.local.name : start.refused);
        throw new StoreError(409, refusal.error, refusal.hint);
      }
      let info = await deps.detector.get(request.agent);
      if (!info.found || info.outdated) info = await deps.detector.get(request.agent, true);
      const name = AGENT_NAMES[request.agent];
      if (!info.found) throw new StoreError(409, say`${name} (\`${request.agent}\`) was not found on the PATH of the halugraph server`, said(info.hint));
      if (info.outdated) {
        // (OpenCode) a broken install has no version: it is not old, it cannot start
        throw new StoreError(409, info.version ? `${name} ${info.version} at ${info.path} is outdated` : `${name} at ${info.path} cannot be used`, said(info.hint));
      }
      const platform = deps.platform ?? process.platform;
      if (ai) {
        // *(halugraph AI)* the launcher brings the model: always the first prompt, the model check is not
        // asked and nothing of this server's environment changes; POSIX shells only
        // (no shell at all: the session's own 400 says so)
        const shell = deps.defaultShell?.() ?? null;
        if (shell !== null && shellFamily(shell, platform) !== 'posix') throw new StoreError(409, say(HALUGRAPH_AI_SHELL_REFUSAL.error));
        // told only where there is a list, or where the page asked for one
        const aiModel = request.aiModel ?? (ai.models ? ai.model : undefined);
        // a click that came while this was being checked wins
        if (request.auto && launched) throw refused();
        // an automatic start counts once it has its terminal (`claimed` keeps others away until then)
        if (!request.auto) launched = true;
        const terminal = await deps.createSession({
          kind: 'agent',
          agent: 'opencode',
          // its data goes elsewhere, and it stays there: the tab says so
          title: say(mayLaunch(deps.offer ?? null, 'opencode') ? HALUGRAPH_AI_TERMINAL_TITLE : HALUGRAPH_AI) + (isLocal && ai.local ? `, ${ai.local.name}` : ''),
          cols: request.cols,
          rows: request.rows,
          ai: 'halugraph',
          ...(aiModel !== undefined ? { aiModel } : {}),
          ...(request.auto ? { auto: true as const } : {}),
          // a shell that turns out not to be POSIX gets nothing typed (fail closed)
          initialCommand: (s: ResolvedShell) => halugraphAiLaunchCommand(s.kind, ai.launcher, platform, start.model) ?? '',
        });
        launched = true;
        if (request.auto) auto?.started?.();
        // what starts by itself is Gemini: not where somebody chose the local model
        else await setAutoAllowed(!isLocal);
        const body: AgentLaunchResponse = { terminal, ai: 'halugraph', ...(aiModel !== undefined ? { aiModel } : {}) };
        res.json(body);
        return;
      }
      // *(OpenCode)* the model is checked again now (set up or removed since the cached detection); a changed
      // answer drops the cached list, so the launcher's next look shows the new card
      let firstPrompt = true;
      if (request.agent === 'opencode') {
        firstPrompt = deps.detector.modelSetUp();
        if (firstPrompt !== (info.firstPrompt !== false)) deps.detector.invalidate();
      }
      launched = true;
      const terminal = await deps.createSession({
        kind: 'agent',
        agent: request.agent,
        title: name,
        cols: request.cols,
        rows: request.rows,
        // typed into the shell the session really runs (resolved by the terminal manager)
        initialCommand: (shell: ResolvedShell) => agentLaunchCommand(request.agent, shell.kind, info.path, platform, undefined, request.agent === 'codex' ? (deps.codexArgs ?? []) : [], firstPrompt),
      });
      await setAutoAllowed(false);
      const body: AgentLaunchResponse = { terminal, ...(firstPrompt ? {} : { firstPrompt: false as const }) };
      res.json(body);
    } catch (err) {
      if (mine) claimed = false;
      next(err);
    }
  });
  return router;
}

/**
 * The agent launcher as a terminal route plugin (routes.ts `TerminalRoutePlugin`): pass
 * `terminalPlugins: [agentLauncher()]` to the server. One detector (and its cache) per plugin. `loginHints`:
 * hosted mode's sign-in hints (`DetectOptions.loginHints`); `projectRoot`: *(OpenCode)* the project's
 * opencode.json check and its model setting (server.ts passes both modes' root); *(halugraph AI)* `hosted`: the
 * refusal texts of a halugraph AI launch, `halugraphAi`: the workspace's files (`HostedStartOptions.ai`).
 */
export function agentLauncher(
  opts: {
    detector?: AgentDetector;
    platform?: NodeJS.Platform;
    codexArgs?: readonly string[];
    loginHints?: boolean;
    projectRoot?: string;
    /** *(M7, zip)* Hosted only: the agent-files record and Hide this note (`AgentRoutesDeps`). */
    agentFiles?: () => Promise<AgentFilesInfo | null>;
    dismissAgentFiles?: () => Promise<void>;
    /** *(halugraph AI)* A hosted project server (`AgentRoutesDeps.hosted`). */
    hosted?: boolean;
    /** *(halugraph AI)* Hosted only: the workspace's halugraph AI files (`DetectOptions.halugraphAi`). */
    halugraphAi?: HalugraphAiDeps;
    /** *(brands)* Hosted only: the AIs the site offers (`AgentRoutesDeps.offer`); only their programs are looked for. */
    offer?: readonly OfferedAi[];
    /** *(auto start)* Hosted only (`AgentRoutesDeps.autoStart`). */
    autoStart?: AutoStartDeps;
  } = {},
): TerminalRoutePlugin {
  const { offer } = opts;
  const clis = offer ? AGENT_CLIS.filter((a) => offer.includes(a) || (a === 'opencode' && offer.includes('site'))) : undefined;
  const detector = opts.detector ?? new AgentDetector({ loginHints: opts.loginHints, projectRoot: opts.projectRoot, ...(opts.halugraphAi ? { halugraphAi: opts.halugraphAi } : {}), ...(clis ? { agents: clis } : {}) });
  return (agents, access) => {
    const manager = access.manager as Partial<Pick<typeof access.manager, 'defaultShellKind'>> & Pick<typeof access.manager, 'createSession'>;
    registerAgentRoutes(agents, {
      detector,
      platform: opts.platform,
      codexArgs: opts.codexArgs,
      createSession: (o) => manager.createSession(o),
      ...(opts.agentFiles ? { agentFiles: opts.agentFiles } : {}),
      ...(opts.dismissAgentFiles ? { dismissAgentFiles: opts.dismissAgentFiles } : {}),
      ...(opts.hosted ? { hosted: true } : {}),
      ...(offer ? { offer } : {}),
      ...(opts.autoStart ? { autoStart: opts.autoStart } : {}),
      ...(typeof manager.defaultShellKind === 'function' ? { defaultShell: () => manager.defaultShellKind!() } : {}),
    });
  };
}
