/**
 * Store selectors for node components. Every hook returns a stable value (an existing object or a
 * primitive), so a node re-renders only when its own data changed — not on every drag frame of
 * another node.
 */
import { useMemo, useRef } from 'react';
import { isBuiltInType, type Diagnostic, type GraphNode, type NodeTypeDef } from '../../../../shared';
import { customFlagsKey } from '../../../state/customPorts';
import { deepEqual } from '../../../state/equal';
import { graphIsMap, mapLinkExists, typeDefIn } from '../../../state/mapRules';
import { useStore } from '../../../state/store';
import { subgraphStatus, type SubgraphStatus } from '../actions';
import { connectedHandlesKey, nodeIndex } from '../convert';
import { nodeProblems } from '../problems';

/** True when two nodes differ at most in `position` (a move: node bodies do not show it). */
export function sameExceptPosition(a: GraphNode, b: GraphNode): boolean {
  if (a === b) return true;
  // graph ops copy the port arrays of the nodes they touch, so compare those by value
  const { position: _a, ...restA } = a;
  const { position: _b, ...restB } = b;
  return deepEqual(restA, restB);
}

/**
 * The GraphNode (O(1) via a per-doc index). A node that only MOVED keeps the previous object, so a drag
 * frame does not re-render node bodies (the xyflow wrapper places them); read positions from the store.
 */
export function useGraphNode(graph: string, id: string): GraphNode | undefined {
  const last = useRef<GraphNode | undefined>(undefined);
  return useStore((s) => {
    const doc = s.graphs[graph]?.doc;
    const node = doc ? nodeIndex(doc).get(id) : undefined;
    const prev = last.current;
    if (prev && node && prev.id === node.id && sameExceptPosition(prev, node)) return prev;
    last.current = node;
    return node;
  });
}

/** The definition of a node type in `graph` (undefined for unknown types). */
export function useNodeTypeDef(graph: string, type: string): NodeTypeDef | undefined {
  return useStore((s) => typeDefIn(s, s.graphs[graph]?.doc, type));
}

/** *(maps)* True when the graph is a map. */
export function useIsMap(graph: string): boolean {
  return useStore((s) => graphIsMap(s, graph));
}

/** *(maps)* The links of `became` that lead nowhere. */
export function useMissingLinks(links: readonly string[]): ReadonlySet<string> {
  const key = useStore((s) => links.map((l) => (mapLinkExists(s, l) ? '1' : '0')).join(''));
  return useMemo(() => new Set(links.filter((_, i) => key[i] === '0')), [links, key]);
}

/** True when the type exists in the project (built-in types always do, spec §3.2). */
export function useTypeKnown(graph: string, type: string): boolean {
  return useStore((s) => Object.prototype.hasOwnProperty.call(s.nodeTypes, type) || isBuiltInType(s.graphs[graph]?.doc, type));
}

/** Problems of the node (validation ∪ agent/server diagnostics). */
export function useNodeProblems(graph: string, id: string): Diagnostic[] {
  return useStore((s) => nodeProblems(s.validation, s.server, graph, id));
}

/** Handles of the node that have wires (`in:0`, `out:1`, …). */
export function useConnectedHandles(graph: string, id: string): ReadonlySet<string> {
  const key = useStore((s) => {
    const doc = s.graphs[graph]?.doc;
    return doc ? connectedHandlesKey(doc, id) : '';
  });
  return useMemo(() => new Set(key ? key.split(',') : []), [key]);
}

/** Target status of a subgraph node. */
export function useSubgraphStatus(graph: string, node: GraphNode | undefined): SubgraphStatus {
  return useStore((s) => (node ? subgraphStatus(s.graphs, graph, node) : 'none'));
}

/** Description of a port: its own, else the type definition's port of the same name. */
export function portDescription(def: NodeTypeDef | undefined, side: 'input' | 'output', name: string, own?: string): string | undefined {
  if (own?.trim()) return own.trim();
  const specs = side === 'input' ? def?.inputs : def?.outputs;
  const d = specs?.find((p) => p.name === name)?.description;
  return d?.trim() ? d.trim() : undefined;
}

/** Which ports of the node are custom (spec §7.3), per side; stable while the answer does not change. */
export interface CustomPorts {
  inputs: readonly boolean[];
  outputs: readonly boolean[];
}

const NO_CUSTOM: CustomPorts = { inputs: [], outputs: [] };

/** Custom-port flags of a node (derived from its type's defaults / a subgraph target's interface). */
export function useCustomPorts(graph: string, id: string): CustomPorts {
  const key = useStore((s) => customFlagsKey(s, graph, id));
  return useMemo(() => {
    if (!key) return NO_CUSTOM;
    const [i = '', o = ''] = key.split('|');
    return { inputs: [...i].map((c) => c === '1'), outputs: [...o].map((c) => c === '1') };
  }, [key]);
}
