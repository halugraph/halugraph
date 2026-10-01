import { describe, expect, it } from 'vitest';
import * as dnd from './dnd';
import * as canvas from '../editors/graph/GraphCanvas';
import * as addNode from '../panels/library/addNode';
import * as explorer from '../panels/explorer/ExplorerSection';

describe('dnd MIME types (one definition shared by Library, Explorer and the canvas)', () => {
  it('has the spec §7.5 strings', () => {
    expect(dnd.NODE_TYPE_MIME).toBe('application/x-halugraph-node-type');
    expect(dnd.GRAPH_MIME).toBe('application/x-halugraph-graph');
    expect(dnd.explorerMime('graph')).toBe('application/x-halugraph-explorer-graph');
    expect(dnd.explorerMime('node')).toBe('application/x-halugraph-explorer-node');
  });

  it('is the very same binding everywhere (no re-definitions that can drift)', () => {
    expect(canvas.NODE_TYPE_MIME).toBe(dnd.NODE_TYPE_MIME);
    expect(canvas.GRAPH_MIME).toBe(dnd.GRAPH_MIME);
    expect(addNode.NODE_TYPE_MIME).toBe(dnd.NODE_TYPE_MIME);
    expect(explorer.GRAPH_MIME).toBe(dnd.GRAPH_MIME);
    expect(explorer.explorerMime).toBe(dnd.explorerMime);
  });

  it('dataTransfer types are lower-case (browsers lower-case them in dragover)', () => {
    for (const t of [dnd.NODE_TYPE_MIME, dnd.GRAPH_MIME, dnd.explorerMime('graph'), dnd.explorerMime('node')]) {
      expect(t).toBe(t.toLowerCase());
    }
  });
});
