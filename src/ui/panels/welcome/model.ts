/**
 * Welcome page helpers (pure): the examples gallery (graphs under `examples/`) and the tiny graph
 * thumbnails drawn on its cards. *(installers)* The **Missing on this computer** card (spec §7.5, §14.2:
 * `missingRows`, `missingDetail`, `missingLinks`), the footer of an installed copy (`installFooter`) and the
 * "update ready" toast (`updateReadyText`, spec §14.7) — every word from `DESKTOP_TEXT` / the report's rows.
 */
import { COMMENT_TYPE, OUTPUT_TYPE, getEdges, type GraphDoc, type NodeTypeDef } from '../../../shared';
import type { DependencyReport, DependencyRow } from '../../../shared/api';
import { DESKTOP_TEXT, fillText } from '../../../shared/desktop';
import type { InstallInfo } from '../../../shared/types';
import { safeHttpUrl } from '../../state/safeUrl';

/** "examples/hello-button" → "Hello button". */
export function humanizeName(name: string): string {
  const last = name.split('/').pop() ?? '';
  const words = last.replace(/[-_]+/g, ' ').trim().replace(/\s+/g, ' ');
  return words ? words[0].toUpperCase() + words.slice(1) : '';
}

/** Nodes that do something (comments don't count). */
export function nodeCount(graph: GraphDoc): number {
  return graph.nodes.filter((n) => n.type !== COMMENT_TYPE).length;
}

export interface ExampleInfo {
  name: string;
  title: string;
  description: string;
  nodeCount: number;
  /** Has an `output` node (a runnable app, not a subgraph library). */
  isApp: boolean;
}

/** Graphs under `examples/`: apps first, then subgraph libraries, by name. */
export function listExamples(graphs: Record<string, GraphDoc>): ExampleInfo[] {
  return Object.entries(graphs)
    .filter(([name]) => name.startsWith('examples/'))
    .map(([name, g]) => ({
      name,
      title: humanizeName(name),
      description: g.description.trim(),
      nodeCount: nodeCount(g),
      isApp: g.nodes.some((n) => n.type === OUTPUT_TYPE),
    }))
    .sort((a, b) => Number(b.isApp) - Number(a.isApp) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export interface ThumbNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  color: string | null;
  kind: 'output' | 'io' | 'node';
}

export interface ThumbWire {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const NODE_W = 170;
const NODE_H = 70;
const PAD = 6;

/** Node boxes and wires of a graph scaled into `box` (comments left out). */
export function thumbnail(graph: GraphDoc, nodeTypes: Record<string, NodeTypeDef>, box: { width: number; height: number }): { nodes: ThumbNode[]; wires: ThumbWire[] } {
  const nodes = graph.nodes.filter((n) => n.type !== COMMENT_TYPE);
  if (nodes.length === 0) return { nodes: [], wires: [] };
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  const raw = nodes.map((n, i) => {
    const p = n.position && Number.isFinite(n.position.x) && Number.isFinite(n.position.y) ? n.position : { x: (i % cols) * 260, y: Math.floor(i / cols) * 140 };
    return { n, x: p.x, y: p.y };
  });
  const minX = Math.min(...raw.map((r) => r.x));
  const minY = Math.min(...raw.map((r) => r.y));
  const maxX = Math.max(...raw.map((r) => r.x + NODE_W));
  const maxY = Math.max(...raw.map((r) => r.y + NODE_H));
  const scale = Math.min((box.width - PAD * 2) / Math.max(1, maxX - minX), (box.height - PAD * 2) / Math.max(1, maxY - minY));
  const offX = (box.width - (maxX - minX) * scale) / 2;
  const offY = (box.height - (maxY - minY) * scale) / 2;
  const out: ThumbNode[] = raw.map(({ n, x, y }) => ({
    id: n.id,
    x: offX + (x - minX) * scale,
    y: offY + (y - minY) * scale,
    w: NODE_W * scale,
    h: NODE_H * scale,
    color: nodeTypes[n.type]?.color ?? null,
    kind: n.type === OUTPUT_TYPE ? 'output' : n.type === 'graph-input' || n.type === 'graph-output' ? 'io' : 'node',
  }));
  const byId = new Map(out.map((t) => [t.id, t]));
  const wires: ThumbWire[] = [];
  let edges: ReturnType<typeof getEdges> = [];
  try {
    edges = getEdges(graph);
  } catch {
    edges = [];
  }
  for (const e of edges) {
    const s = byId.get(e.source.node);
    const t = byId.get(e.target.node);
    if (!s || !t) continue;
    wires.push({ x1: s.x + s.w, y1: s.y + s.h / 2, x2: t.x, y2: t.y + t.h / 2 });
  }
  return { nodes: out, wires };
}

// ---------------------------------------------------------------------------
// *(installers)* the Missing on this computer card, the footer, the update toast
// ---------------------------------------------------------------------------

const isRow = (r: unknown): r is DependencyRow => {
  if (typeof r !== 'object' || r === null) return false;
  const o = r as Record<string, unknown>;
  return typeof o.id === 'string' && typeof o.label === 'string' && typeof o.status === 'string' && typeof o.why === 'string' && typeof o.required === 'boolean' && Array.isArray(o.links);
};

/**
 * The rows the Welcome card lists (spec §7.5, §14.2): every required row and the agent row that is not ok, in the
 * report's order. Empty (no card) for no report, a malformed one (an older server) or nothing missing.
 */
export function missingRows(report: DependencyReport | null | undefined): DependencyRow[] {
  const rows: unknown = typeof report === 'object' && report !== null ? (report as { rows?: unknown }).rows : undefined;
  if (!Array.isArray(rows)) return [];
  return rows.filter(isRow).filter((r) => (r.required || r.id === 'agent') && r.status !== 'ok');
}

/** The line under a row's label: its problem (Git Bash), `<found> is too old`, or why halugraph needs it. */
export function missingDetail(row: DependencyRow): string {
  if (row.problem) return row.problem;
  if (row.status === 'old' && row.found) return `${row.found} is too old`;
  return row.why;
}

/**
 * A row's links as the card shows them: `Get Node.js` (the row's own label), for the agent row `Get Claude Code`,
 * `Get Codex`, `Get OpenCode` (`getLink`). Only absolute https URLs: every link opens an official page (spec §14.2).
 */
export function missingLinks(row: DependencyRow): { label: string; href: string }[] {
  const out: { label: string; href: string }[] = [];
  for (const l of row.links) {
    if (typeof l?.url !== 'string' || typeof l.label !== 'string' || !/^https:\/\//i.test(l.url) || safeHttpUrl(l.url) === null) continue;
    out.push({ label: row.id === 'agent' ? fillText(DESKTOP_TEXT.getLink, { name: l.label }) : l.label, href: l.url });
  }
  return out;
}

/** Failed checks in a row from which the footer names the error (spec §14.7). */
export const FOOTER_FAILURES = 3;

/**
 * Welcome's footer for an installed copy (spec §14.7): `footerAuto` / `footerOff` with the release this server runs,
 * plus ` · footerFailed` after `FOOTER_FAILURES` failed checks in a row. null when not installed.
 */
export function installFooter(install: InstallInfo | undefined): string | null {
  if (!install) return null;
  const base = fillText(install.autoUpdate ? DESKTOP_TEXT.footerAuto : DESKTOP_TEXT.footerOff, { R: install.release });
  if (install.lastResult !== 'failed' || (install.failures ?? 0) < FOOTER_FAILURES) return base;
  const failed = install.lastError ? fillText(DESKTOP_TEXT.footerFailed, { error: install.lastError }) : DESKTOP_TEXT.footerFailed.replace(/ \(<error>\)$/, '');
  return `${base} · ${failed}`;
}

/** The info toast of an installed copy whose `current` moved on (`updateReady` naming it), else null (spec §14.7). */
export function updateReadyText(install: InstallInfo | undefined): string | null {
  if (!install || install.current === install.release) return null;
  return fillText(DESKTOP_TEXT.updateReady, { R: install.current });
}
