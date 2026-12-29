/**
 * The sheets over the graph (spec §7.3 *By touch*): the Inspector, the Library and Connect, by `useView().sheet`. Drawn by
 * the editor of the active graph; the phone's `workbench.showPanel` and touch.ts set the state.
 */
import { useCallback, useEffect, type MouseEvent } from 'react';
import { useStore as useZustand } from 'zustand';
import type { StoreApi } from 'zustand/vanilla';
import { Sheet } from '../../components/Sheet';
import { Inspector } from '../../panels/Inspector';
import { Library } from '../../panels/Library';
import { addNodeToGraph } from '../../panels/library/addNode';
import { onUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { useView, type Sheet as SheetId } from '../../state/view';
import { ConnectSheet } from './ConnectSheet';
import { nodeIndex } from './convert';
import type { EditorUiState } from './editorContext';

export function GraphSheets({ graph, ui }: { graph: string; ui: StoreApi<EditorUiState> }) {
  const wanted = useView((s) => s.sheet);
  const active = useStore((s) => s.activeGraph === graph);
  const connect = useZustand(ui, (s) => s.connect);
  const connectTitle = useStore((s) => {
    const node = connect ? nodeIndex(s.graphs[graph].doc).get(connect.node) : undefined;
    return node ? `Connect ${node.label?.trim() || node.id}` : null;
  });
  const selectedTitle = useStore((s) => (s.selection.graph === graph && s.selection.nodes.length === 1 ? `Edit ${s.selection.nodes[0]}` : `Graph ${graph}`));
  const shown = active ? wanted : null;
  const open = (id: SheetId) => shown === id && (id !== 'connect' || connectTitle !== null);

  const close = useCallback(() => {
    // text typed in a field that applies when it is left
    useStore.getState().flushPendingEdits();
    useView.getState().openSheet(null);
  }, []);

  // another graph or a definition was opened from the sheet: it must not be open when this graph comes back
  const showing = shown !== null;
  useEffect(() => {
    if (!showing) return;
    return () => {
      if (useView.getState().sheet !== null) useView.getState().openSheet(null);
    };
  }, [showing]);

  // the agent or an undo took the node away
  const gone = shown === 'connect' && connectTitle === null;
  useEffect(() => {
    if (gone) useView.getState().openSheet(null);
  }, [gone]);

  // a node was added: it is selected on the canvas now
  const library = shown === 'library';
  useEffect(() => (library ? onUiEvent('addNode', close) : undefined), [library, close]);
  /** A tap anywhere on a row adds it: there is no double-click here. */
  const addTapped = (e: MouseEvent) => {
    const row = e.target instanceof Element ? e.target.closest<HTMLElement>('[role="treeitem"][data-type]') : null;
    if (!row?.dataset.type) return;
    e.stopPropagation();
    addNodeToGraph(row.dataset.type, { graph });
  };

  return (
    <>
      <Sheet open={open('inspector')} label="Inspector" title={selectedTitle} onClose={close}>
        <Inspector />
      </Sheet>
      <Sheet open={open('library')} label="Library" title="Add a node" onClose={close}>
        <div style={{ height: '100%' }} onClickCapture={addTapped}>
          <Library />
        </div>
      </Sheet>
      <Sheet open={open('connect')} label="Connect" title={connectTitle ?? ''} onClose={close}>
        {connect && <ConnectSheet key={connect.node} graph={graph} ui={ui} nodeId={connect.node} initial={connect.port} />}
      </Sheet>
    </>
  );
}
