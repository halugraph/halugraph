/**
 * Problems panel logic (pure): filtering, grouping by file (project / graph / node type / other
 * file), human locations ("osc1 › in frequency"), where a click navigates to, and the "Ask agent to
 * fix" message.
 */
import type { AgentMessageRequest } from '../../../shared/api';
import type { Diagnostic, DiagnosticSource, GraphDoc, Severity } from '../../../shared/types';
import { problemCounts, type ProblemCounts } from '../../state/selectors';
import { say } from '../../brand';

export const SEVERITIES: readonly Severity[] = ['error', 'warning', 'info'];
export const SOURCES: readonly DiagnosticSource[] = ['validator', 'yaml', 'agent', 'server'];

export const SOURCE_LABEL: Record<DiagnosticSource, string> = {
  validator: 'validator',
  yaml: 'yaml',
  agent: 'agent',
  server: 'server',
};

export const SOURCE_DESCRIPTION: Record<DiagnosticSource, string> = {
  validator: say('Found by halugraph while you patch'),
  yaml: 'The file could not be read as YAML',
  agent: 'Reported by the agent',
  server: say('Reported by the halugraph server'),
};

export interface ProblemFilters {
  severities: Record<Severity, boolean>;
  sources: Record<DiagnosticSource, boolean>;
  /** Free text; every whitespace-separated term must match. */
  query: string;
}

export const DEFAULT_FILTERS: ProblemFilters = {
  severities: { error: true, warning: true, info: true },
  sources: { validator: true, yaml: true, agent: true, server: true },
  query: '',
};

export const FILTERS_STORAGE_KEY = 'halugraph.problems.filters.v1';

const SEVERITY_RANK: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

/** True when any filter hides something (for "Clear filters"). */
export function isFiltered(f: ProblemFilters): boolean {
  return f.query.trim() !== '' || SEVERITIES.some((s) => !f.severities[s]) || SOURCES.some((s) => !f.sources[s]);
}

// ---------------------------------------------------------------------------
// Ports & locations
// ---------------------------------------------------------------------------

/**
 * "in frequency" / "out signal" for a diagnostic's port: its name, else the name looked up in the
 * graph, else `#index`. `index === -1` means the agent named a port the server could not find: the
 * name is all there is ("?" without one).
 */
export function portLabel(d: Diagnostic, graph?: GraphDoc | null): string | null {
  const p = d.port;
  if (!p) return null;
  const side = p.side === 'output' ? 'out' : 'in';
  if (p.name) return `${side} ${p.name}`;
  if (p.index < 0) return `${side} ?`;
  const node = graph && d.node ? graph.nodes.find((n) => n.id === d.node) : undefined;
  const ports = node ? (p.side === 'output' ? node.outputs : node.inputs) : undefined;
  const name = ports?.[p.index]?.name;
  return name ? `${side} ${name}` : `${side} #${p.index}`;
}

function lineCol(d: Diagnostic): string {
  if (!d.line) return '';
  return d.column ? `Ln ${d.line}, Col ${d.column}` : `Ln ${d.line}`;
}

/**
 * Where a problem is. Inside its group (the header already names the graph / node type / file):
 * "node › port" or "Ln 3, Col 7". Standalone: "graph › node › port", "type · Ln 2", "file:12:3".
 */
export function problemLocation(d: Diagnostic, opts: { inGroup: boolean; graph?: GraphDoc | null }): string {
  const port = portLabel(d, opts.graph);
  if (d.graph !== undefined) {
    const parts = [...(opts.inGroup ? [] : [d.graph]), ...(d.node ? [d.node] : []), ...(port ? [port] : [])];
    const where = parts.join(' › ');
    const lc = lineCol(d);
    return [where, lc].filter(Boolean).join(' · ');
  }
  if (d.nodeType !== undefined) {
    const parts = [...(opts.inGroup ? [] : [d.nodeType]), ...(port ? [port] : []), ...(lineCol(d) ? [lineCol(d)] : [])];
    return parts.join(' · ');
  }
  if (d.file) {
    if (opts.inGroup) return lineCol(d);
    return `${d.file}${d.line ? `:${d.line}${d.column ? `:${d.column}` : ''}` : ''}`;
  }
  return opts.inGroup ? lineCol(d) : '';
}

/** Graph / node type / project for a project-relative file path (null for other files). */
export function entityFromFile(file: string): { kind: 'graph' | 'nodeType'; name: string } | { kind: 'project' } | null {
  const f = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (f === '.hlg') return { kind: 'project' };
  const m = /^(graphs|nodes)\/(.+)\.ya?ml$/i.exec(f);
  if (!m) return null;
  return { kind: m[1].toLowerCase() === 'graphs' ? 'graph' : 'nodeType', name: m[2] };
}

export type ProblemTarget =
  | { kind: 'node'; graph: string; node: string }
  | { kind: 'graph'; graph: string }
  | { kind: 'nodeType'; name: string }
  | { kind: 'project' };

export interface KnownDocs {
  graphs: { has(name: string): boolean };
  nodeTypes: { has(name: string): boolean };
}

/** Where clicking a problem goes (null: nowhere, e.g. a generated source file). */
export function problemTarget(d: Diagnostic, known: KnownDocs): ProblemTarget | null {
  if (d.graph !== undefined) {
    if (!known.graphs.has(d.graph)) return null;
    return d.node ? { kind: 'node', graph: d.graph, node: d.node } : { kind: 'graph', graph: d.graph };
  }
  if (d.nodeType !== undefined) return known.nodeTypes.has(d.nodeType) ? { kind: 'nodeType', name: d.nodeType } : null;
  if (d.file) {
    const e = entityFromFile(d.file);
    if (!e) return null;
    if (e.kind === 'project') return e;
    if (e.kind === 'graph') return known.graphs.has(e.name) ? { kind: 'graph', graph: e.name } : null;
    return known.nodeTypes.has(e.name) ? { kind: 'nodeType', name: e.name } : null;
  }
  if (d.code === 'missing-main') return { kind: 'project' };
  return null;
}

// ---------------------------------------------------------------------------
// Filtering & grouping
// ---------------------------------------------------------------------------

function haystack(d: Diagnostic): string {
  return [d.message, d.code, d.source, d.graph, d.node, d.nodeType, d.file, d.port?.name, d.compileId]
    .filter((x): x is string => typeof x === 'string' && x !== '')
    .join('\n')
    .toLowerCase();
}

/** Problems passing the severity / source toggles and the search text. */
export function filterProblems(list: Diagnostic[], f: ProblemFilters): Diagnostic[] {
  const terms = f.query.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((d) => {
    if (!f.severities[d.severity]) return false;
    if (f.sources[d.source] === false) return false;
    if (terms.length === 0) return true;
    const h = haystack(d);
    return terms.every((t) => h.includes(t));
  });
}

export type GroupKind = 'project' | 'graph' | 'nodeType' | 'file';

export interface ProblemGroup {
  key: string;
  kind: GroupKind;
  /** Graph / node type name, the file path, or "Project". */
  name: string;
  /** Project-relative file of the group, when known. */
  file?: string;
  problems: Diagnostic[];
  counts: ProblemCounts;
}

export interface GroupOptions {
  /** Main graph (its group comes first among graphs). */
  main?: string;
  /** Known file paths of loaded docs (else graphs/<name>.yml, nodes/<name>.yaml). */
  files?: { graphs: Record<string, string | undefined>; nodeTypes: Record<string, string | undefined> };
}

const KIND_ORDER: Record<GroupKind, number> = { project: 0, graph: 1, nodeType: 2, file: 3 };

function groupOf(d: Diagnostic): { kind: GroupKind; name: string } {
  if (d.graph !== undefined) return { kind: 'graph', name: d.graph };
  if (d.nodeType !== undefined) return { kind: 'nodeType', name: d.nodeType };
  if (d.file) {
    const e = entityFromFile(d.file);
    if (e?.kind === 'graph' || e?.kind === 'nodeType') return e;
    if (e?.kind === 'project') return { kind: 'project', name: 'Project' };
    return { kind: 'file', name: d.file.replace(/\\/g, '/') };
  }
  return { kind: 'project', name: 'Project' };
}

/** Group problems by file; errors first inside a group, otherwise in the given order. */
export function groupProblems(list: Diagnostic[], opts: GroupOptions): ProblemGroup[] {
  const map = new Map<string, { kind: GroupKind; name: string; items: Array<{ d: Diagnostic; i: number }> }>();
  list.forEach((d, i) => {
    const g = groupOf(d);
    const key = g.kind === 'project' ? 'project' : `${g.kind}:${g.name}`;
    let entry = map.get(key);
    if (!entry) map.set(key, (entry = { ...g, items: [] }));
    entry.items.push({ d, i });
  });
  const groups: ProblemGroup[] = [...map.entries()].map(([key, g]) => {
    const problems = g.items.sort((a, b) => SEVERITY_RANK[a.d.severity] - SEVERITY_RANK[b.d.severity] || a.i - b.i).map((x) => x.d);
    let file: string | undefined;
    if (g.kind === 'graph') file = opts.files?.graphs[g.name] ?? `graphs/${g.name}.yml`;
    else if (g.kind === 'nodeType') file = opts.files?.nodeTypes[g.name] ?? `nodes/${g.name}.yaml`;
    else if (g.kind === 'file') file = g.name;
    else file = '.hlg';
    return { key, kind: g.kind, name: g.name, file, problems, counts: problemCounts(problems) };
  });
  return groups.sort((a, b) => {
    if (a.kind !== b.kind) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (a.kind === 'graph' && opts.main) {
      if (a.name === opts.main) return -1;
      if (b.name === opts.main) return 1;
    }
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** Agent / server entries can be dismissed; validator / yaml ones go away when fixed. */
export function isDismissible(d: Diagnostic): boolean {
  return d.source === 'agent' || d.source === 'server';
}

// ---------------------------------------------------------------------------
// "Ask agent to fix"
// ---------------------------------------------------------------------------

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function fullLocation(d: Diagnostic): string {
  const port = d.port ? `${d.port.side === 'output' ? 'output' : 'input'} \`${d.port.name || (d.port.index >= 0 ? `#${d.port.index}` : '?')}\`` : '';
  if (d.graph !== undefined) {
    return [`graph \`${d.graph}\``, ...(d.node ? [`node \`${d.node}\``] : []), ...(port ? [port] : [])].join(' › ');
  }
  if (d.nodeType !== undefined) return [`node type \`${d.nodeType}\``, ...(port ? [port] : [])].join(' › ');
  if (d.file) return `\`${d.file}${d.line ? `:${d.line}` : ''}\``;
  return 'project';
}

/** The message "Ask agent to fix" sends: a numbered list of problems with their locations. */
export function fixRequestMessage(list: Diagnostic[], max = 40): string {
  const c = problemCounts(list);
  const tally = [
    ...(c.errors ? [plural(c.errors, 'error')] : []),
    ...(c.warnings ? [plural(c.warnings, 'warning')] : []),
    ...(c.infos ? [plural(c.infos, 'info')] : []),
  ].join(', ');
  const head =
    list.length === 1
      ? say`Please fix this problem from the halugraph Problems panel (${tally}):`
      : say`Please fix these ${list.length} problems from the halugraph Problems panel (${tally}):`;
  const lines = list.slice(0, max).map((d, i) => {
    const meta = [d.code, d.source, ...(d.compileId ? [`compile ${d.compileId}`] : [])].join(', ');
    return `${i + 1}. [${d.severity}] ${fullLocation(d)}: ${oneLine(d.message)} (${meta})`;
  });
  if (list.length > max) lines.push(`…and ${list.length - max} more`);
  return [
    head,
    '',
    ...lines,
    '',
    say('Edit the graph / node type files where needed (halugraph reloads them). Tell me what you changed, and ask me when a fix needs a decision.'),
  ].join('\n');
}

/** Message context when all problems concern one graph (with its nodes) or one node type. */
export function fixRequestContext(list: Diagnostic[]): AgentMessageRequest['context'] | undefined {
  if (list.length === 0) return undefined;
  const graphs = new Set(list.map((d) => d.graph));
  if (graphs.size === 1 && list[0].graph !== undefined) {
    const nodes = [...new Set(list.map((d) => d.node).filter((n): n is string => !!n))];
    return nodes.length ? { graph: list[0].graph, nodes } : { graph: list[0].graph };
  }
  const types = new Set(list.map((d) => d.nodeType));
  if (types.size === 1 && list[0].nodeType !== undefined && list.every((d) => d.graph === undefined)) return { nodeType: list[0].nodeType };
  return undefined;
}

// ---------------------------------------------------------------------------
// Persistence (per browser, severities + sources only)
// ---------------------------------------------------------------------------

function isRecordOfBooleans(v: unknown): v is Record<string, boolean> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'boolean');
}

/** The remembered toggles (defaults for anything missing or malformed). */
export function loadFilters(): ProblemFilters {
  try {
    const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
    if (!raw) return DEFAULT_FILTERS;
    const v: unknown = JSON.parse(raw);
    if (typeof v !== 'object' || v === null) return DEFAULT_FILTERS;
    const { severities, sources } = v as { severities?: unknown; sources?: unknown };
    const sev = isRecordOfBooleans(severities) ? severities : {};
    const src = isRecordOfBooleans(sources) ? sources : {};
    return {
      severities: { error: sev.error ?? true, warning: sev.warning ?? true, info: sev.info ?? true },
      sources: { validator: src.validator ?? true, yaml: src.yaml ?? true, agent: src.agent ?? true, server: src.server ?? true },
      query: '',
    };
  } catch {
    return DEFAULT_FILTERS;
  }
}

/** Remember the toggles (not the search text). */
export function saveFilters(f: ProblemFilters): void {
  try {
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify({ severities: f.severities, sources: f.sources }));
  } catch {
    // storage unavailable
  }
}

// ---------------------------------------------------------------------------------------------
// Attachment problems (M3, spec §12)

/** Validator codes about one attachment of a node — their rows get an "Open attachment" button. */
export const ATTACHMENT_CODES: readonly string[] = ['missing-attachment', 'attachment-role-mismatch', 'duplicate-attachment-name', 'invalid-attachment-path'];

/**
 * The attachment a problem is about, for the viewer (`openAttachment`): by `Diagnostic.attachment` (its
 * name), else by `file`, else by the validator id's `attachment<index>` suffix. null for other codes and
 * when the node no longer has it.
 */
export function problemAttachment(d: Diagnostic, docs: Record<string, GraphDoc>): { graph: string; nodeId: string; name: string } | null {
  if (!ATTACHMENT_CODES.includes(d.code ?? '') || !d.graph || !d.node || !Object.hasOwn(docs, d.graph)) return null;
  const node = docs[d.graph].nodes.find((n) => n.id === d.node);
  const list = node?.attachments ?? [];
  if (!node || list.length === 0) return null;
  const wanted = d.attachment?.toLowerCase();
  const suffix = /:attachment(\d+)(?::\d+)?$/.exec(d.id);
  const found =
    (wanted !== undefined ? list.find((a) => a.name.toLowerCase() === wanted) : undefined) ??
    (d.file ? list.find((a) => a.file === d.file) : undefined) ??
    (suffix ? list[Number(suffix[1])] : undefined);
  return found ? { graph: d.graph, nodeId: node.id, name: found.name } : null;
}
