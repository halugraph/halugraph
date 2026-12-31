/**
 * Custom dockview tab renderers: `editor` (icon + title + dirty dot that turns into a close button
 * on hover, like VS Code) and `panel` (compact uppercase tool-window tabs).
 */
import { useEffect, useState, type MouseEvent } from 'react';
import { Box, Tooltip } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { useStore } from '../state/store';
import { panelIcon } from './panelIcons';
import { attoTitle, isExample, parseAttoTab } from '../state/attoNames';
import { parseEditorId, type EditorKind } from './panelIds';

const KIND_WORD: Record<EditorKind, string> = { graph: 'Graph', node: 'Node type', docs: 'Docs', atto: 'Program' };

/** `audio/env, function average`. */
function attoTooltip(name: string): string {
  const { file, fn } = parseAttoTab(name);
  return `${isExample(file) ? `${attoTitle(file)} (an example)` : file}${fn ? `, function ${fn}` : ''}`;
}

function useTitle(api: IDockviewPanelHeaderProps['api']): string {
  const [title, setTitle] = useState(api.title ?? '');
  useEffect(() => {
    setTitle(api.title ?? '');
    const d = api.onDidTitleChange((e) => setTitle(e.title));
    return () => d.dispose();
  }, [api]);
  return title;
}

function useDocFlags(id: string): { dirty: boolean; conflict: boolean } {
  const ed = parseEditorId(id);
  const dirty = useStore((s) => (ed?.kind === 'graph' ? !!s.graphs[ed.name]?.dirty : ed?.kind === 'node' ? !!s.nodeTypes[ed.name]?.dirty : false));
  const conflict = useStore((s) =>
    ed?.kind === 'graph' ? !!s.graphs[ed.name]?.conflict : ed?.kind === 'node' ? !!s.nodeTypes[ed.name]?.conflict : false,
  );
  return { dirty, conflict };
}

const closeOnMiddleClick = (api: IDockviewPanelHeaderProps['api']) => (e: MouseEvent) => {
  if (e.button === 1) {
    e.preventDefault();
    api.close();
  }
};

/** Editor tab: kind icon, title (full name in tooltip), dirty/conflict dot ↔ close button. */
export function EditorTab({ api }: IDockviewPanelHeaderProps) {
  const title = useTitle(api);
  const { dirty, conflict } = useDocFlags(api.id);
  const ed = parseEditorId(api.id);
  const Icon = panelIcon(api.id);
  const tooltip = ed ? `${KIND_WORD[ed.kind]}: ${ed.kind === 'atto' ? attoTooltip(ed.name) : ed.name}${dirty ? ' (unsaved)' : ''}${conflict ? ' — changed on disk' : ''}` : title;
  return (
    <Tooltip title={tooltip} placement="bottom-start" enterDelay={700}>
      <Box
        className="hlg-tab hlg-editor-tab"
        data-dirty={dirty || undefined}
        onMouseUp={closeOnMiddleClick(api)}
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          height: '100%',
          pl: 1.25,
          pr: 0.5,
          fontSize: 12.5,
          whiteSpace: 'nowrap',
          userSelect: 'none',
          // VS Code behaviour: close button on the active/hovered tab; a dirty dot turns into it on hover.
          '& .hlg-tab-close': { opacity: 0 },
          '.dv-active-tab & .hlg-tab-close': { opacity: dirty || conflict ? 0 : 1 },
          '&:hover .hlg-tab-close': { opacity: 1 },
          '&:hover .hlg-tab-dirty': { opacity: 0 },
        }}
      >
        <Icon sx={{ fontSize: 15, color: ed?.kind === 'graph' || ed?.kind === 'atto' ? 'primary.main' : ed?.kind === 'node' ? 'secondary.main' : 'text.secondary' }} />
        <span className="hlg-tab-title">{title}</span>
        <Box sx={{ position: 'relative', width: 18, height: 18, flexShrink: 0 }}>
          {(dirty || conflict) && (
            <Box
              className="hlg-tab-dirty"
              aria-label={conflict ? 'changed on disk' : 'unsaved changes'}
              sx={{
                position: 'absolute',
                inset: 0,
                m: 'auto',
                width: 8,
                height: 8,
                borderRadius: '50%',
                bgcolor: conflict ? 'warning.main' : 'text.primary',
                transition: 'opacity 0.1s',
              }}
            />
          )}
          <Box
            component="button"
            className="hlg-tab-close"
            aria-label={`Close ${title}`}
            onClick={(e: MouseEvent) => {
              e.stopPropagation();
              api.close();
            }}
            onPointerDown={(e: MouseEvent) => e.stopPropagation()}
            sx={{
              position: 'absolute',
              inset: 0,
              p: 0,
              border: 0,
              borderRadius: 1,
              bgcolor: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              display: 'grid',
              placeItems: 'center',
              transition: 'opacity 0.1s',
              '&:hover': { bgcolor: 'action.hover' },
            }}
          >
            <CloseIcon sx={{ fontSize: 14 }} />
          </Box>
        </Box>
      </Box>
    </Tooltip>
  );
}

/**
 * Tool-window tab (Explorer, Problems, …): compact uppercase label like VS Code panel tabs. No close
 * button (keeps tabs tight); close via middle-click or the tab context menu, reopen from View.
 */
export function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const title = useTitle(api);
  return (
    <Box
      className="hlg-tab hlg-panel-tab"
      title="Middle-click or right-click to close · reopen from the View menu"
      onMouseUp={closeOnMiddleClick(api)}
      sx={{
        display: 'flex',
        alignItems: 'center',
        height: '100%',
        px: 1.25,
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: '0.05em',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
        userSelect: 'none',
      }}
    >
      <span className="hlg-tab-title">{title}</span>
    </Box>
  );
}
