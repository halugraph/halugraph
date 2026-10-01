/**
 * The `instructions` texts of agent events (spec §6.2): complete, imperative prose that names the exact
 * client commands and project-relative paths, so an agent can act on an event without re-reading the
 * manual. Every text ends by telling the agent what to do next (normally: `wait` again).
 *
 * Pure string builders — no I/O. Commands are written relative to the project root (the agent's cwd).
 *
 * (M5) The texts that say HOW to wait are agent-aware (`agentFamily`, from the name the agent gave to
 * `hello` — AGENTS.md §1 has Claude Code say `--name "Claude Code"`, §12 has Codex say `--name Codex`):
 * Claude Code waits with its Bash tool timeout at 600000 ms; Codex waits with `wait --timeout 280` and keeps
 * polling a command Codex reports as still running (AGENTS.md §12) — a 10-minute tool call is not how Codex
 * works. An agent with another (or no) name gets both rules, each named for its agent (hello), or is told
 * to wait the same way as before (timeout events).
 */
import type { CompileEvent, Diagnostic, MessageEvent, AnswerEvent, ProjectInfo, Severity } from '../shared/types';
import { compilePaths } from './compiles';

/** How the agent invokes the client (relative to the project root). */
export const CLIENT = 'tools/cmd/halugraph-client';
/** Default maximum number of diagnostics listed in a compile instruction. */
export const MAX_LISTED_DIAGNOSTICS = 30;

/** Optional context shared by the builders. */
export interface InstructionContext {
  /** Absolute project root (for "restart with: halugraph <root>"). */
  root?: string;
  /** Base URL of the UI, e.g. `http://127.0.0.1:4747/` (makes preview URLs absolute when no previewBaseUrl). */
  url?: string;
  /** ProjectInfo.previewBaseUrl — previews have their own origin, e.g. `http://127.0.0.1:4748/preview/`. */
  previewBaseUrl?: string;
  /** *(M3)* Attachments of the compiled graph's closure by role (compile instructions mention them when there are any). */
  attachments?: { reference: number; embed: number };
}

/** Which agent the hello name names (see the module header); `unknown` for anything else, or both. */
export type AgentFamily = 'claude' | 'codex' | 'unknown';

export function agentFamily(name?: string): AgentFamily {
  const n = name ?? '';
  const claude = /\bclaude\b/i.test(n);
  const codex = /\bcodex\b/i.test(n);
  if (claude === codex) return 'unknown';
  return claude ? 'claude' : 'codex';
}

/** Claude Code's way to wait (AGENTS.md §2). */
const CLAUDE_WAIT = `${CLIENT} wait   (Bash tool timeout 600000 ms)`;
/** Codex's way to wait (AGENTS.md §12). */
const CODEX_WAIT = `${CLIENT} wait --timeout 280`;
const CODEX_POLL = `when it comes back as "Process running with session ID N", keep polling that session until it exits — never start a second wait (AGENTS.md §12)`;

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/** Quote `value` for a POSIX shell when it contains anything beyond a safe set of characters. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_\-./:@%+=,]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function absoluteUrl(pathOrUrl: string, base?: string): string {
  if (!base) return pathOrUrl;
  try {
    return new URL(pathOrUrl, base).href;
  } catch {
    return pathOrUrl;
  }
}

/** One diagnostic as a single line: `error [code] graph › node (input port) (file:line): message`. */
export function formatDiagnostic(d: Diagnostic): string {
  const where: string[] = [];
  if (d.graph) where.push(`graph ${d.graph}`);
  if (d.node) where.push(`node ${d.node}`);
  if (d.port) {
    const port = d.port.name ? d.port.name : `#${d.port.index}`;
    where.push(`${d.port.side} ${port}`);
  }
  if (d.nodeType) where.push(`node type ${d.nodeType}`);
  if (d.file) where.push(d.line !== undefined ? `${d.file}:${d.line}` : d.file);
  const location = where.length ? ` ${where.join(' › ')}` : '';
  return `${d.severity} [${d.code}]${location}: ${oneLine(d.message)}`;
}

/**
 * Diagnostics as bullet lines, errors first, at most `max` of them followed by `…and N more` when the
 * list is longer. Empty input → [].
 */
export function formatDiagnosticList(diagnostics: Diagnostic[], max = MAX_LISTED_DIAGNOSTICS): string[] {
  const sorted = [...diagnostics].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const lines = sorted.slice(0, max).map((d) => `   - ${formatDiagnostic(d)}`);
  if (sorted.length > max) lines.push(`   - …and ${sorted.length - max} more`);
  return lines;
}

function countBySeverity(diagnostics: Diagnostic[]): string {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const d of diagnostics) counts[d.severity]++;
  const parts = [plural(counts.error, 'error'), plural(counts.warning, 'warning')];
  if (counts.info) parts.push(`${counts.info} info`);
  return parts.join(', ');
}

/** The attachment paragraph of step 2 (spec §12; the full procedure is process/compile.md). None without attachments. */
function attachmentLines(counts: InstructionContext['attachments'], paths: CompileEvent['paths']): string[] {
  const reference = counts?.reference ?? 0;
  const embed = counts?.embed ?? 0;
  if (reference <= 0 && embed <= 0) return [];
  const kinds = [reference > 0 ? plural(reference, 'reference attachment') : '', embed > 0 ? plural(embed, 'embedded attachment') : ''].filter(Boolean).join(' and ');
  const lines = [`   The nodes carry ${kinds}; their files are in ${paths.input}/assets/ (an attachment's "file" is relative to ${paths.input}/).`];
  if (reference > 0) {
    lines.push(`   Open every reference image, sketch and PDF with your file viewer and treat it as part of that node's action (say in the plan how you read it); never copy a reference into the app.`);
  }
  if (embed > 0) {
    lines.push(`   Copy every embedded file to ${paths.app}/public/assets/<nodeId>/<file name> and read its URL in the node's module with ctx.attachment('<name>') — process/compile.md says how.`);
  }
  return lines;
}

/** Instructions of a `compile` event. */
export function compileInstructions(
  e: Pick<CompileEvent, 'compileId' | 'graph' | 'paths' | 'diagnostics' | 'previous' | 'seededFrom' | 'previewUrl'>,
  ctx: InstructionContext = {},
): string {
  const { compileId: id, graph, paths } = e;
  const previewBase = ctx.previewBaseUrl || ctx.url;
  const preview = absoluteUrl(e.previewUrl, previewBase);
  const latest = absoluteUrl(`/preview/latest/`, previewBase);
  const lines: string[] = [
    `The user asked you to compile graph "${graph}" (compile ${id}). Follow process/compile.md step by step; the essentials:`,
    `1. Start now: ${CLIENT} compile start ${id}`,
    `   then: ${CLIENT} status agent "Compiling ${graph}" --state busy`,
    `2. Read the snapshot (read-only, do not edit it): ${CLIENT} graph ${graph} --resolved --compile ${id}`,
    `   The raw files are in ${paths.input}/ (.hlg, graphs/, nodes/). Do not edit graphs/ or nodes/ during a compile.`,
    ...attachmentLines(ctx.attachments, paths),
  ];
  if (e.diagnostics.length === 0) {
    lines.push(`3. The validator found no problems in the snapshot. Still review it per process/review.md.`);
  } else {
    lines.push(
      `3. The validator found ${countBySeverity(e.diagnostics)} in the snapshot (the full list is this event's "diagnostics" field):`,
      ...formatDiagnosticList(e.diagnostics),
      `   Review the graph per process/review.md. Fatal problems: ask the user (${CLIENT} ask "…") or fail the compile.`,
    );
  }
  lines.push(
    `   Report every problem you find with: ${CLIENT} error "<what is wrong>" --compile ${id} --graph <graph> --node <nodeId>`,
    `4. Write your interpretation and plan to ${paths.plan}.`,
  );
  if (e.seededFrom) {
    const prev = compilePaths(e.seededFrom);
    lines.push(
      `5. The app is pre-seeded: halugraph already copied the app of compile ${e.seededFrom} into ${paths.app}/ (sources, config, node_modules and caches — not dist/ or logs). Do not copy the template over it. Update it in place (process/compile.md Steps 6–7): diff ${prev.input}/ against ${paths.input}/, KEEP the modules of unchanged nodes where they are, rewrite the changed ones, delete the modules and wiring files of nodes and graphs that no longer exist (Step 7's stale-module command), and re-copy the template files only when the template's HLG_RUNTIME_VERSION differs from the app's. Write ${paths.plan} fresh.`,
    );
  } else if (e.previous) {
    const prev = compilePaths(e.previous);
    lines.push(
      `5. Incremental reuse: the previous successful compile is ${e.previous}. Diff ${prev.input}/ against ${paths.input}/ and copy the modules of unchanged nodes from ${prev.app}/src/nodes/ instead of regenerating them.`,
    );
  } else {
    lines.push(`5. There is no previous successful compile: generate every node module.`);
  }
  lines.push(
    e.seededFrom
      ? `6. Update the Vite app in ${paths.app}/ (already seeded — no template copy): one module per node, src/nodes/<graph>/<nodeId> (file names, language and checks exactly as process/compile.md describes).`
      : `6. Generate the Vite app in ${paths.app}/ from process/templates/vite-app: one module per node, src/nodes/<graph>/<nodeId> (file names, language and checks exactly as process/compile.md describes).`,
    `   Report progress as you go: ${CLIENT} compile progress ${id} "Generating modules" --progress 0.5`,
    `7. Type-check it first (Vite does not): node agents/compiles/node_modules/typescript/bin/tsc --noEmit -p ${paths.app} — fix every error until it prints nothing.`,
    `   Then build it with the shared toolchain in agents/compiles/ into ${paths.build}/ (vite build --base ./), writing the output to ${paths.log}. Fix type and build errors.`,
    `8. Check that ${paths.build}/index.html exists, then finish: ${CLIENT} compile done ${id} --summary "<one line: what you built>"`,
    `   If you cannot produce a working build: ${CLIENT} compile done ${id} --failed --summary "<why>"`,
    `9. The build will be served at ${preview} (and as the latest build at ${latest}); halugraph copies it to ${paths.latest}/ itself.`,
    `10. Update agents/memory.md, run ${CLIENT} status agent "Ready" --state idle, then call ${CLIENT} wait again.`,
    `If ${CLIENT} events shows a cancel event for ${id}, stop immediately and do not call compile done.`,
  );
  return lines.join('\n');
}

/** Instructions of a `message` event (the user's text is quoted). */
export function messageInstructions(
  e: Pick<MessageEvent, 'text' | 'context'>,
  ctx: InstructionContext & { files?: { graph?: string; nodeType?: string } } = {},
): string {
  const context: string[] = [];
  if (e.context?.graph) context.push(`graph "${e.context.graph}"${ctx.files?.graph ? ` (${ctx.files.graph})` : ''}`);
  if (e.context?.nodes?.length) context.push(`nodes ${e.context.nodes.join(', ')}`);
  if (e.context?.nodeType) context.push(`node type "${e.context.nodeType}"${ctx.files?.nodeType ? ` (${ctx.files.nodeType})` : ''}`);
  const lines = [
    `The user sent you a message in the Agent panel${context.length ? ` about ${context.join('; ')}` : ''}:`,
    '',
    ...e.text.split(/\r?\n/).map((l) => `> ${l}`),
    '',
    `Do what it asks (AGENTS.md §5):`,
    `1. ${CLIENT} status agent "<what you are doing>" --state busy`,
    `2. If it asks you to change graphs or node types, edit their YAML files (graphs/<name>.yml, nodes/<name>.yaml) directly — the UI reloads them. Keep connections symmetric on both ends, then check with ${CLIENT} validate.`,
    `3. If something is unclear, ask: ${CLIENT} ask "<question>" (add --choice <label> for buttons).`,
    `4. Reply briefly with ${CLIENT} notify "<answer>", or with ${CLIENT} dialog --title "<title>" --markdown "<details>" for longer answers.`,
    `5. ${CLIENT} status agent "Ready" --state idle, then call ${CLIENT} wait again.`,
  ];
  return lines.join('\n');
}

/** Instructions of an `answer` event (a dialog answered after the agent's blocking call returned). */
export function answerInstructions(e: Pick<AnswerEvent, 'dialogId' | 'title' | 'action' | 'text'>): string {
  const text = e.text !== undefined && e.text !== '' ? ` and wrote: "${e.text}"` : '';
  return [
    `The user answered your dialog "${e.title}" (id ${e.dialogId}) after your ask / dialog call had stopped waiting: they chose "${e.action}"${text}.`,
    `Continue the task that needed this answer (look up what the question was for in your notes / agents/memory.md).`,
    `When that task is done: ${CLIENT} status agent "Ready" --state idle, then call ${CLIENT} wait again.`,
  ].join('\n');
}

/** Instructions of a `cancel` event. */
export function cancelInstructions(compileId: string): string {
  return [
    `The user cancelled compile ${compileId}. Stop working on it now. Do not call compile done for it — it is already marked cancelled. Leave its folders as they are.`,
    `Then: ${CLIENT} status agent "Ready" --state idle, and call ${CLIENT} wait again.`,
    `If you had already stopped (you saw this cancel via events) or were not working on ${compileId}, just call ${CLIENT} wait again.`,
  ].join('\n');
}

/** Instructions of a `timeout` event, for the agent that introduced itself as `agentName` (see the module header). */
export function timeoutInstructions(agentName?: string): string {
  const tail = 'Do not change your status and do not log anything.';
  switch (agentFamily(agentName)) {
    case 'claude':
      return `Nothing happened. Call ${CLIENT} wait again right now (Bash tool timeout 600000 ms). ${tail}`;
    case 'codex':
      return `Nothing happened. Call ${CODEX_WAIT} again right now; ${CODEX_POLL}. ${tail}`;
    default:
      return `Nothing happened. Call ${CLIENT} wait again right now, the same way as before (the same tool timeout and --timeout). ${tail}`;
  }
}

/** Instructions of a `shutdown` event. */
export function shutdownInstructions(ctx: InstructionContext = {}): string {
  const restart = ctx.root ? `halugraph ${shellQuote(ctx.root)}` : 'halugraph <project folder>';
  return [
    `halugraph is shutting down (the user stopped the server). Stop your event loop: do not call wait again.`,
    `Tell the user in the terminal that halugraph stopped, and that when they restart it (${restart}) they should ask you to "Read AGENTS.md and strictly follow it." again.`,
  ].join('\n');
}

/** How to wait, as step 2 of the hello loop (see the module header). */
function helloWaitLines(family: AgentFamily): string[] {
  switch (family) {
    case 'claude':
      return [`2. ${CLAUDE_WAIT}`];
    case 'codex':
      return [`2. ${CODEX_WAIT}   (Codex: ${CODEX_POLL})`];
    default:
      return [
        `2. ${CLIENT} wait — Claude Code: with the Bash tool timeout 600000 ms. Codex: ${CODEX_WAIT} instead, and ${CODEX_POLL}.`,
        `   Other tools: wait --timeout a little below your tool's own command limit.`,
      ];
  }
}

/**
 * The `instructions` of the hello response: the loop (waiting the way `agentName`'s agent waits — see the
 * module header), plus anything already pending.
 */
export function helloInstructions(p: { project: ProjectInfo; pendingEvents: number; openDialogs?: number; agentName?: string }): string {
  const { project } = p;
  const lines = [
    `Connected to halugraph ${project.version} for project "${project.hlg.name}" (${project.root}); the user's UI is at ${project.url}.`,
    `You are this project's compiler. Run the loop from AGENTS.md §2 and never leave it unless a shutdown event arrives:`,
    `1. ${CLIENT} status agent "Ready" --state idle`,
    ...helloWaitLines(agentFamily(p.agentName)),
    `3. Handle the event by following its "instructions" field, then go back to 2.`,
  ];
  if (p.pendingEvents > 0) {
    lines.push(`There ${p.pendingEvents === 1 ? 'is 1 event' : `are ${p.pendingEvents} events`} waiting for you — call wait now to get the oldest.`);
  } else {
    lines.push(`There are no events waiting yet.`);
  }
  if (p.openDialogs && p.openDialogs > 0) {
    lines.push(
      `${p.openDialogs === 1 ? 'There is 1 open dialog' : `There are ${p.openDialogs} open dialogs`} from an earlier session; their answers will arrive via wait as answer events (${CLIENT} dialog-cancel <id> withdraws one you no longer need).`,
    );
  }
  return lines.join('\n');
}
