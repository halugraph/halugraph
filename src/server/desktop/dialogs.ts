/**
 * Confirm and message dialogs of a desktop start (spec §14.5 Dialogs; installers), through the picker's backends and
 * runner (`picker.ts`), the values passed the same way — Windows PowerShell: the environment of a fixed
 * `-EncodedCommand` script; macOS: osascript's `argv`; Linux: plain arguments, never a shell:
 *
 * | platform | confirm | message |
 * |---|---|---|
 * | Windows | `halugraph.exe --confirm`, else PowerShell `MessageBox` YesNo | `halugraph.exe --message [--link]`, else PowerShell `MessageBox` (the link as text) |
 * | macOS | `display dialog … buttons {no, yes} default button 2 with icon caution` | `display dialog … buttons {"OK"}` (+ the link button) |
 * | Linux | `zenity --question`, else `kdialog --yesno` | `zenity --error` / `kdialog --error` (the link as text) |
 *
 * zenity gets `--no-markup` (a folder name is never Pango markup). `HALUGRAPH_DIALOGS=none` (tests) turns them off,
 * `HALUGRAPH_DIALOGS=<program>` runs that program with `halugraph.exe`'s modes. With no backend a confirm answers
 * `unavailable` (the flow then goes to the start page, §14.6) and a message `unavailable` (the log only).
 */
import {
  UNAVAILABLE_STDERR_RE,
  dialogsOverride,
  displayReachable,
  launcherExe,
  osascriptCommand,
  powerShellCommand,
  programCommand,
  runDialogProcess,
  type ActivationToken,
  type DialogCommand,
  type DialogContext,
  type DialogOutcome,
  type LimitTimer,
  type SpawnFn,
} from './picker';

/** A question with two buttons. */
export interface ConfirmTexts {
  title: string;
  text: string;
  yes: string;
  no: string;
}

/** A message, optionally with a link button (the caller opens the URL when it is chosen). */
export interface MessageTexts {
  title: string;
  text: string;
  link?: { label: string; url: string };
}

export type ConfirmAnswer = 'yes' | 'no' | 'unavailable';
export type MessageAnswer = 'ok' | 'link' | 'unavailable';

/** The confirm of Windows PowerShell 5.1: `$env:HLG_TITLE`, `$env:HLG_TEXT`; exit 0 Yes, 1 No, 2 failed. */
export const POWERSHELL_CONFIRM_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Windows.Forms',
  '  [System.Windows.Forms.Application]::EnableVisualStyles()',
  '  $owner = New-Object System.Windows.Forms.Form',
  '  $owner.TopMost = $true',
  '  $owner.ShowInTaskbar = $false',
  '  $r = [System.Windows.Forms.MessageBox]::Show($owner, $env:HLG_TEXT, $env:HLG_TITLE, [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)',
  '  $owner.Dispose()',
  '  if ($r -eq [System.Windows.Forms.DialogResult]::Yes) { exit 0 }',
  '  exit 1',
  '} catch {',
  "  [Console]::Error.WriteLine('halugraph: the dialog failed: ' + $_.Exception.Message)",
  '  exit 2',
  '}',
].join('\n');

/** The message of Windows PowerShell 5.1: `$env:HLG_TITLE`, `$env:HLG_TEXT` (the link written into it); exit 0, 2 failed. */
export const POWERSHELL_MESSAGE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Add-Type -AssemblyName System.Windows.Forms',
  '  [System.Windows.Forms.Application]::EnableVisualStyles()',
  '  $owner = New-Object System.Windows.Forms.Form',
  '  $owner.TopMost = $true',
  '  $owner.ShowInTaskbar = $false',
  '  [void][System.Windows.Forms.MessageBox]::Show($owner, $env:HLG_TEXT, $env:HLG_TITLE, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Error)',
  '  $owner.Dispose()',
  '  exit 0',
  '} catch {',
  "  [Console]::Error.WriteLine('halugraph: the dialog failed: ' + $_.Exception.Message)",
  '  exit 2',
  '}',
].join('\n');

const OSASCRIPT_CONFIRM = [
  'on run argv',
  'activate',
  'set r to display dialog (item 2 of argv) with title (item 1 of argv) buttons {(item 4 of argv), (item 3 of argv)} default button 2 with icon caution',
  'if button returned of r is (item 3 of argv) then return "yes"',
  'return "no"',
  'end run',
];

const OSASCRIPT_MESSAGE = [
  'on run argv',
  'activate',
  'if (count of argv) > 2 then',
  'set r to display dialog (item 2 of argv) with title (item 1 of argv) buttons {(item 3 of argv), "OK"} default button 2 with icon stop',
  'if button returned of r is (item 3 of argv) then return "link"',
  'else',
  'display dialog (item 2 of argv) with title (item 1 of argv) buttons {"OK"} default button 1 with icon stop',
  'end if',
  'return "ok"',
  'end run',
];

/** zenity's dialogs are this wide (pixels): the confirm texts are long. */
const ZENITY_WIDTH = '--width=520';

/** A message's text with its link on a line of its own (backends without a link button). */
export function messageText(text: string, link?: { label: string; url: string }): string {
  return link ? `${text}\n\n${link.label}: ${link.url}` : text;
}

/** The confirm dialogs to try, in order (empty: none here). */
export function confirmCommands(ctx: DialogContext, t: ConfirmTexts): DialogCommand[] {
  const exeArgs = ['--confirm', '--title', t.title, '--text', t.text, '--yes', t.yes, '--no', t.no];
  const override = dialogsOverride(ctx.env);
  if (override === 'none') return [];
  if (override) return [programCommand(override.program, exeArgs)];
  if (ctx.platform === 'win32') {
    const exe = launcherExe(ctx.env, ctx.platform);
    return [...(exe ? [{ backend: 'halugraph.exe' as const, command: exe, args: exeArgs }] : []), powerShellCommand(POWERSHELL_CONFIRM_SCRIPT, { HLG_TITLE: t.title, HLG_TEXT: t.text })];
  }
  if (ctx.platform === 'darwin') return [osascriptCommand(OSASCRIPT_CONFIRM, [t.title, t.text, t.yes, t.no])];
  if (!displayReachable(ctx.env, ctx.exists)) return [];
  return [
    { backend: 'zenity', command: 'zenity', args: ['--question', `--title=${t.title}`, `--text=${t.text}`, '--no-markup', `--ok-label=${t.yes}`, `--cancel-label=${t.no}`, ZENITY_WIDTH] },
    { backend: 'kdialog', command: 'kdialog', args: ['--title', t.title, '--yesno', t.text, '--yes-label', t.yes, '--no-label', t.no] },
  ];
}

/** The message dialogs to try, in order (empty: none here). */
export function messageCommands(ctx: DialogContext, t: MessageTexts): DialogCommand[] {
  const exeArgs = ['--message', '--title', t.title, '--text', t.text, ...(t.link ? ['--link', t.link.label] : [])];
  const override = dialogsOverride(ctx.env);
  if (override === 'none') return [];
  if (override) return [programCommand(override.program, exeArgs)];
  const asText = messageText(t.text, t.link);
  if (ctx.platform === 'win32') {
    const exe = launcherExe(ctx.env, ctx.platform);
    return [...(exe ? [{ backend: 'halugraph.exe' as const, command: exe, args: exeArgs }] : []), powerShellCommand(POWERSHELL_MESSAGE_SCRIPT, { HLG_TITLE: t.title, HLG_TEXT: asText })];
  }
  if (ctx.platform === 'darwin') return [osascriptCommand(OSASCRIPT_MESSAGE, [t.title, t.text, ...(t.link ? [t.link.label] : [])])];
  if (!displayReachable(ctx.env, ctx.exists)) return [];
  return [
    { backend: 'zenity', command: 'zenity', args: ['--error', `--title=${t.title}`, `--text=${asText}`, '--no-markup', ZENITY_WIDTH] },
    { backend: 'kdialog', command: 'kdialog', args: ['--title', t.title, '--error', asText] },
  ];
}

const failed = (o: DialogOutcome): boolean => Boolean(o.spawnError) || o.timedOut;
const noDisplay = (o: DialogOutcome): boolean => UNAVAILABLE_STDERR_RE.test(o.stderr);

/** A confirm process's answer by its backend's rules (exit codes; osascript prints yes / no). */
export function confirmAnswer(backend: DialogCommand['backend'], o: DialogOutcome): ConfirmAnswer {
  if (failed(o) || noDisplay(o)) return 'unavailable';
  if (backend === 'osascript') {
    if (o.code === 0 && (o.firstLine === 'yes' || o.firstLine === 'no')) return o.firstLine;
    if (o.code === 1 && /-128/.test(o.stderr)) return 'no';
    return 'unavailable';
  }
  if (o.code === 0) return 'yes';
  if (o.code === 1) return 'no';
  return 'unavailable';
}

/** A message process's answer: 0 OK, 3 the link (`halugraph.exe`, a program), a closed window OK; osascript prints ok / link. */
export function messageAnswer(backend: DialogCommand['backend'], o: DialogOutcome, hasLink: boolean): MessageAnswer {
  if (failed(o) || noDisplay(o)) return 'unavailable';
  if (backend === 'osascript') {
    if (o.code === 0 && o.firstLine === 'link' && hasLink) return 'link';
    if (o.code === 0 || (o.code === 1 && /-128/.test(o.stderr))) return 'ok';
    return 'unavailable';
  }
  if (o.code === 0) return 'ok';
  if (o.code === 3 && hasLink && (backend === 'halugraph.exe' || backend === 'program')) return 'link';
  if (o.code === 1 && (backend === 'zenity' || backend === 'kdialog')) return 'ok';
  return 'unavailable';
}

export interface DialogRunOptions {
  /** The commands to try (default: the builders). */
  commands?: DialogCommand[];
  token?: ActivationToken;
  /** How long a dialog may stay open before it counts as unavailable (default `PICKER_LIMIT_MS`). */
  limit?: LimitTimer;
  spawn?: SpawnFn;
}

/** Ask a question: the first backend that answers decides; `unavailable` when none could. Waits for the answer. */
export async function confirmDialog(ctx: DialogContext, t: ConfirmTexts, opts: DialogRunOptions = {}): Promise<ConfirmAnswer> {
  for (const cmd of opts.commands ?? confirmCommands(ctx, t)) {
    const out = await runDialogProcess(cmd, { env: ctx.env, untilFirstLine: false, limit: opts.limit, token: opts.token, spawn: opts.spawn });
    const answer = confirmAnswer(cmd.backend, out);
    if (answer !== 'unavailable') return answer;
  }
  return 'unavailable';
}

/** Show a message and wait until it is closed; `link` when its link button was chosen; `unavailable` when none could show it. */
export async function messageDialog(ctx: DialogContext, t: MessageTexts, opts: DialogRunOptions = {}): Promise<MessageAnswer> {
  for (const cmd of opts.commands ?? messageCommands(ctx, t)) {
    const out = await runDialogProcess(cmd, { env: ctx.env, untilFirstLine: false, limit: opts.limit, token: opts.token, spawn: opts.spawn });
    const answer = messageAnswer(cmd.backend, out, Boolean(t.link));
    if (answer !== 'unavailable') return answer;
  }
  return 'unavailable';
}
