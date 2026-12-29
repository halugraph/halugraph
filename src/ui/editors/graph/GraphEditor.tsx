/**
 * Graph editor for `graph:<name>` tabs (spec §7.3): toolbar, conflict banner, the canvas (or the
 * YAML source view) and the not-found state. Focuses its canvas when its tab becomes active.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Typography } from '@mui/material';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import { ReactFlowProvider } from '@xyflow/react';
import { compileGraph } from '../../commands/builtin';
import { editorId } from '../../layout/panelIds';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { useView } from '../../state/view';
import { getDockApi, onEditorOpened, opensQuietly, workbench } from '../../state/workbench';
import { mayTakeFocus } from '../nodetype/useFocusOnActivate';
import { monoFont } from '../../theme';
import { registerGraphEditor } from './commands';
import { createEditorUiStore } from './editorContext';
import { GraphCanvas, type GraphCanvasHandle } from './GraphCanvas';
import { SourceView } from './SourceView';
import { GraphToolbar } from './Toolbar';

/** Session memory: which graphs show their YAML source. */
const sourceOpenGraphs = new Set<string>();

function NotFound({ name }: { name: string }) {
  return (
    <Box sx={{ height: '100%', display: 'grid', placeItems: 'center', p: 3, bgcolor: 'hlg.editor' }}>
      <Box sx={{ textAlign: 'center', maxWidth: 420 }}>
        <AccountTreeOutlined sx={{ fontSize: 40, color: 'text.disabled', mb: 1 }} />
        <Typography variant="h6" sx={{ mb: 0.5 }}>
          Graph not found
        </Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary', mb: 2 }}>
          <Box component="span" sx={{ fontFamily: monoFont }}>
            {name || '(no name)'}
          </Box>{' '}
          does not exist — it may have been deleted or renamed outside this tab. If its file comes back, it shows here again.
        </Typography>
        <Button variant="outlined" onClick={() => workbench.closeEditor('graph', name)}>
          Close
        </Button>
      </Box>
    </Box>
  );
}

function ConflictBanner({ name }: { name: string }) {
  const conflict = useStore((s) => s.graphs[name]?.conflict ?? false);
  const onDisk = useStore((s) => s.graphs[name]?.onDisk ?? true);
  if (!conflict) return null;
  const resolve = (choice: 'reload' | 'keep') => {
    useStore
      .getState()
      .resolveConflict('graph', name, choice)
      .catch((e: unknown) => notify(e instanceof Error ? e.message : String(e), 'error', { title: 'Could not reload the graph' }));
  };
  return (
    <Alert
      severity="warning"
      sx={{ borderRadius: 0, py: 0, flex: 'none', alignItems: 'center', '@media (pointer: coarse)': { flexWrap: 'wrap', '& .MuiButton-root': { minHeight: 44 } } }}
      action={
        <>
          <Button color="inherit" size="small" onClick={() => resolve('reload')}>
            {onDisk ? 'Reload' : 'Discard mine'}
          </Button>
          <Button color="inherit" size="small" onClick={() => resolve('keep')}>
            Keep mine
          </Button>
        </>
      }
    >
      {onDisk ? 'This graph changed on disk while you have unsaved edits.' : 'This graph was deleted on disk while you have unsaved edits.'}
    </Alert>
  );
}

function Editor({ name }: { name: string }) {
  // the phone's own bars have its name, Compile and the actions (TouchBar); the YAML view has no way back there
  const phone = useView((s) => s.form === 'phone');
  const [ui] = useState(createEditorUiStore);
  const canvas = useRef<GraphCanvasHandle>(null);
  const [sourceWanted, setSourceOpen] = useState(() => sourceOpenGraphs.has(name));
  const sourceOpen = sourceWanted && !phone;

  const toggleSource = useCallback(() => {
    setSourceOpen((open) => {
      if (open) sourceOpenGraphs.delete(name);
      else sourceOpenGraphs.add(name);
      return !open;
    });
  }, [name]);

  // closing the Source view hands the keyboard back to the canvas (the mount is handled below)
  const lastSourceOpen = useRef(sourceOpen);
  useEffect(() => {
    const closed = lastSourceOpen.current && !sourceOpen;
    lastSourceOpen.current = sourceOpen;
    if (closed) requestAnimationFrame(() => canvas.current?.focus());
  }, [sourceOpen]);

  // Commands (palette) act on the editor of the active graph.
  useEffect(
    () =>
      registerGraphEditor({
        graph: name,
        fitView: () => canvas.current?.fitView(),
        quickAdd: () => canvas.current?.quickAdd(),
        tidy: () => canvas.current?.tidy(),
        toggleSource,
        copy: () => canvas.current?.copy(),
        paste: () => canvas.current?.paste(),
      }),
    [name, toggleSource],
  );

  // Focus the canvas when this tab opens or becomes active (quick open, Explorer Enter, reveal, clicking
  // the tab…) — also when code opens it again while it is already active: dockview then re-renders the
  // tab and the focus falls to <body> without an activation event, so canvas keys (Ctrl+Z) did nothing.
  // Never from a dialog / menu, or from a text field elsewhere (the Explorer's inline rename).
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame = 0;
    const focus = () => {
      if (opensQuietly(name)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (mayTakeFocus(body.current, { keepTextFields: true })) canvas.current?.focus();
      });
    };
    const offOpened = onEditorOpened(editorId('graph', name), focus);
    const panel = getDockApi()?.getPanel(editorId('graph', name));
    if (!panel) {
      focus();
      return () => {
        cancelAnimationFrame(frame);
        offOpened();
      };
    }
    if (panel.api.isActive) focus();
    const sub = panel.api.onDidActiveChange((e) => {
      if (e.isActive) focus();
    });
    return () => {
      cancelAnimationFrame(frame);
      sub.dispose();
      offOpened();
    };
  }, [name]);

  // "Compile this graph": asks before overwriting docs in conflict, saves, then compiles THIS graph
  // (F5 keeps compiling the main graph).
  const compile = () => void compileGraph(name);

  return (
    <>
      {!phone && (
        <GraphToolbar
          graph={name}
          sourceOpen={sourceOpen}
          onToggleSource={toggleSource}
          onFit={() => canvas.current?.fitView()}
          onAddNode={() => canvas.current?.quickAdd()}
          onTidy={() => canvas.current?.tidy()}
          onCompile={compile}
          onFocusCanvas={() => canvas.current?.focus()}
        />
      )}
      <ConflictBanner name={name} />
      <Box ref={body} sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <Box sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', visibility: sourceOpen ? 'hidden' : 'visible' }} aria-hidden={sourceOpen}>
          <ReactFlowProvider>
            <GraphCanvas ref={canvas} graph={name} ui={ui} />
          </ReactFlowProvider>
        </Box>
        {sourceOpen && (
          <Box sx={{ position: 'absolute', inset: 0, bgcolor: 'hlg.editor' }}>
            <SourceView graph={name} />
          </Box>
        )}
      </Box>
    </>
  );
}

/** Editor of a `graph:<name>` tab (root carries `data-tour="graph:<name>"`). */
export function GraphEditor({ name }: { name: string }) {
  const ready = useStore((s) => s.ready);
  const exists = useStore((s) => Object.prototype.hasOwnProperty.call(s.graphs, name));
  return (
    <Box data-tour={`graph:${name}`} sx={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden', bgcolor: 'hlg.editor' }}>
      {!ready ? (
        <Box sx={{ height: '100%', display: 'grid', placeItems: 'center' }}>
          <CircularProgress size={22} aria-label="Loading graph" />
        </Box>
      ) : exists ? (
        <Editor key={name} name={name} />
      ) : (
        <NotFound name={name} />
      )}
    </Box>
  );
}
