/** xyflow `nodeTypes` of the graph canvas (keys = HlgNodeKind). Stable module-level object. */
import type { NodeTypes } from '@xyflow/react';
import type { HlgNodeKind } from '../convert';
import { CommentNode } from './CommentNode';
import { GraphInputNode, GraphOutputNode } from './IoNode';
import { FreeformNode, IdeaNode, OutputNode, SubgraphNode, HlgNode } from './HlgNode';

export const NODE_TYPES: Record<HlgNodeKind, NodeTypes[string]> = {
  hlg: HlgNode,
  hlgOutput: OutputNode,
  hlgSubgraph: SubgraphNode,
  hlgComment: CommentNode,
  hlgGraphInput: GraphInputNode,
  hlgGraphOutput: GraphOutputNode,
  hlgFreeform: FreeformNode,
  hlgIdea: IdeaNode,
};
