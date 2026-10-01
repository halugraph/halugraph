/**
 * Panel registry: dockview component ids → React components. Panels are wrapped in a frame
 * (surface color, error boundary). Editor components receive their doc name from panel params.
 *
 * To replace a panel, edit its file under panels/ or editors/ — the registry stays as is.
 */
import type { ComponentType, FunctionComponent, ReactNode } from 'react';
import { Box, Typography } from '@mui/material';
import type { IDockviewPanelHeaderProps, IDockviewPanelProps, IWatermarkPanelProps } from 'dockview-react';
import { ErrorBoundary } from '../components/ErrorBoundary';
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
import { formatKeybinding } from '../commands/registry';
import { TerminalPanel, TerminalTab } from '../terminal/TerminalPanel';
import { PANEL_IDS, PANEL_META, TERMINAL_COMPONENT, type PanelId } from './panelIds';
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
};

/** dockview `tabComponents` prop. */
export const tabComponents: Record<string, FunctionComponent<IDockviewPanelHeaderProps>> = {
  editor: EditorTab,
  panel: PanelTab,
  [TERMINAL_COMPONENT]: TerminalTab,
};

const hints: Array<[string, string]> = [
  ['Command palette', 'Ctrl+Shift+P'],
  ['Go to graph or node type', 'Ctrl+P'],
  ['New graph', 'Ctrl+N'],
  ['Save', 'Ctrl+S'],
  ['Compile', 'F5'],
  ['Keyboard shortcuts', 'Ctrl+/'],
];

/** Shown in an empty editor area (like VS Code's empty editor). */
export function Watermark(_props: IWatermarkPanelProps) {
  return (
    <Box
      sx={{
        height: '100%',
        display: 'grid',
        placeItems: 'center',
        bgcolor: 'hlg.editor',
        color: 'text.secondary',
        userSelect: 'none',
      }}
    >
      <Box sx={{ display: 'grid', gridTemplateColumns: 'auto auto', columnGap: 3, rowGap: 1, alignItems: 'center', opacity: 0.85 }}>
        {hints.map(([label, keys]) => (
          <Box key={label} sx={{ display: 'contents' }}>
            <Typography variant="body2" sx={{ textAlign: 'right' }}>
              {label}
            </Typography>
            <Typography variant="body2" component="kbd" sx={{ fontFamily: 'inherit', color: 'text.primary' }}>
              {formatKeybinding(keys)}
            </Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
