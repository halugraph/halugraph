/**
 * Welcome page helpers (pure): the examples gallery (graphs under `examples/`) and the tiny graph
 * thumbnails drawn on its cards.
 */
import { COMMENT_TYPE, OUTPUT_TYPE, getEdges, type GraphDoc, type NodeTypeDef } from '../../../shared';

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
