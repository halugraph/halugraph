/** xyflow `nodeTypes` of the graph canvas (keys = VgNodeKind). Stable module-level object. */
import type { NodeTypes } from '@xyflow/react';
import type { VgNodeKind } from '../convert';
import { CommentNode } from './CommentNode';
import { GraphInputNode, GraphOutputNode } from './IoNode';
import { FreeformNode, OutputNode, SubgraphNode, VgNode } from './VgNode';

export const NODE_TYPES: Record<VgNodeKind, NodeTypes[string]> = {
  vg: VgNode,
  vgOutput: OutputNode,
  vgSubgraph: SubgraphNode,
  vgComment: CommentNode,
  vgGraphInput: GraphInputNode,
  vgGraphOutput: GraphOutputNode,
  vgFreeform: FreeformNode,
};
