/**
 * Panel registry: dockview component ids → React components. Panels are wrapped in a frame
 * (surface color, error boundary). Editor components receive their doc name from panel params.
 *
 * To replace a panel, edit its file under panels/ or editors/ — the registry stays as is.
 */
import type { ComponentType, FunctionComponent, ReactNode } from 'react';
import { Box } from '@mui/material';
import type { IDockviewPanelHeaderProps, IDockviewPanelProps } from 'dockview-react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { AttoEditor } from '../editors/atto/AttoEditor';
import { GraphEditor } from '../editors/graph/GraphEditor';
import { NodeTypeEditor } from '../editors/nodetype/NodeTypeEditor';
import { AgentPanel } from '../panels/AgentPanel';
import { CompilesPanel } from '../panels/CompilesPanel';
import { DocsPanel } from '../panels/DocsPanel';
import { Explorer } from '../panels/Explorer';
import { HistoryPanel } from '../panels/HistoryPanel';
import { Inspector } from '../panels/Inspector';
import { Library } from '../panels/Library';
import { PreviewPanel } from '../panels/PreviewPanel';
import { Problems } from '../panels/Problems';
import { WelcomePanel } from '../panels/WelcomePanel';
import { TerminalPanel, TerminalTab } from '../terminal/TerminalPanel';
import { MAIN_KEEPER_COMPONENT } from './mainArea';
import { PANEL_IDS, PANEL_META, TERMINAL_COMPONENT, type PanelId } from './panelIds';
import { MORE_PANEL } from './phone/model';
import { MorePanel } from './phone/MorePanel';
import { EditorTab, PanelTab } from './tabs';

/** React component of each tool panel. */
export const PANEL_COMPONENTS: Record<PanelId, ComponentType> = {
  explorer: Explorer,
  library: Library,
  inspector: Inspector,
  preview: PreviewPanel,
  problems: Problems,
  agent: AgentPanel,
  compiles: CompilesPanel,
  history: HistoryPanel,
  welcome: WelcomePanel,
};

function PanelFrame({ id, surface, label, children }: { id: string; surface: 'editor' | 'sidebar'; label: string; children: ReactNode }) {
  return (
    <Box
      className="hlg-panel"
      data-panel={id}
      sx={{
        height: '100%',
        width: '100%',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        bgcolor: surface === 'editor' ? 'hlg.editor' : 'hlg.sidebar',
        color: 'text.primary',
        '& > *': { flex: 1, minHeight: 0 },
      }}
    >
      <ErrorBoundary label={label}>{children}</ErrorBoundary>
    </Box>
  );
}

function panelComponent(id: PanelId): FunctionComponent<IDockviewPanelProps> {
  const Component = PANEL_COMPONENTS[id];
  const surface = PANEL_META[id].zone === 'center' ? 'editor' : 'sidebar';
  const Wrapped = () => (
    <PanelFrame id={id} surface={surface} label={PANEL_META[id].title}>
      <Component />
    </PanelFrame>
  );
  Wrapped.displayName = `Panel(${id})`;
  return Wrapped;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** dockview `components` prop. */
export const dockComponents: Record<string, FunctionComponent<IDockviewPanelProps>> = {
  ...Object.fromEntries(PANEL_IDS.map((id) => [id, panelComponent(id)])),
  graph: ({ params, api }) => (
    <PanelFrame id={api.id} surface="editor" label="Graph editor">
      <GraphEditor name={str(params?.name)} />
    </PanelFrame>
  ),
  node: ({ params, api }) => (
    <PanelFrame id={api.id} surface="editor" label="Node type editor">
      <NodeTypeEditor name={str(params?.name)} />
    </PanelFrame>
  ),
  // *(atto view, spec §15)* a program, or one function of it
  atto: ({ params, api }) => (
    <PanelFrame id={api.id} surface="editor" label="Program">
      <AttoEditor name={str(params?.name)} />
    </PanelFrame>
  ),
  docs: ({ params, api }) => (
    <PanelFrame id={api.id} surface="editor" label="Documentation">
      <DocsPanel page={str(params?.page) || undefined} />
    </PanelFrame>
  ),
  // *(M5)* terminal tabs `terminal:<id>` (params.id = the session) and the `terminal` placeholder
  [TERMINAL_COMPONENT]: ({ params, api }) => (
    <PanelFrame id={api.id} surface="sidebar" label="Terminal">
      <TerminalPanel sessionId={str(params?.id) || null} />
    </PanelFrame>
  ),
  // *(mobile first)* the More screen of the phone form
  [MORE_PANEL]: () => (
    <PanelFrame id={MORE_PANEL} surface="sidebar" label="More">
      <MorePanel />
    </PanelFrame>
  ),
  // the keeper that holds the main area's group for one dockview call (`mainArea.ts`): never on screen
  [MAIN_KEEPER_COMPONENT]: () => null,
};

/** dockview `tabComponents` prop. */
export const tabComponents: Record<string, FunctionComponent<IDockviewPanelHeaderProps>> = {
  editor: EditorTab,
  panel: PanelTab,
  [TERMINAL_COMPONENT]: TerminalTab,
};
