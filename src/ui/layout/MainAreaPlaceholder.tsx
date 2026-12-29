/**
 * The main area's placeholder (spec §7.1): what the main area shows when no tab is open in it — VS Code's empty editor
 * area. dockview renders it as the watermark of an empty group (the main area kept by `mainArea.ts`) and of an empty
 * dock. The halugraph mark, faint, and a few commands with their key bindings from the command registry (only the
 * registered, visible and enabled ones; Compile only with a main graph). Each command is a button (click, Tab +
 * Enter / Space); before it runs, this group becomes where editors open (`preferEditorGroup`), so what it opens fills
 * this area. A graph or node type dragged from the Explorer opens here. Compact in a small area: container queries
 * shrink and then hide the mark, drop the key column when narrow and the last commands when short — nothing ever
 * overflows the area. Test id `main-area-placeholder`; each command carries `data-command="<command id>"`.
 */
import type { DragEvent } from 'react';
import { Box, ButtonBase } from '@mui/material';
import type { IWatermarkPanelProps } from 'dockview-react';
import { IS_MAC, commandKeys, formatKeybinding, getCommand, isCommandEnabled, parseKeybinding, runCommand, useCommands } from '../commands/registry';
import { Logo } from '../components/Logo';
import { GRAPH_MIME, NODE_TYPE_MIME, explorerMime } from '../state/dnd';
import { useStore } from '../state/store';
import { preferEditorGroup, workbench } from '../state/workbench';

/** A command the placeholder offers. */
export interface PlaceholderAction {
  /** Command id (`commands/builtin.ts`). */
  command: string;
  /** What the placeholder calls it (shorter than the command's title). */
  label: string;
  /** Shown only while the project has a main graph. */
  needsMain?: boolean;
}

/** The placeholder's commands, most useful first (the last ones go first when the area is short). */
export const PLACEHOLDER_ACTIONS: readonly PlaceholderAction[] = [
  { command: 'edit.commandPalette', label: 'Show all commands' },
  { command: 'file.quickOpen', label: 'Go to graph or node type' },
  { command: 'file.openMain', label: 'Open main graph' },
  { command: 'file.newGraph', label: 'New graph' },
  { command: 'run.compile', label: 'Compile', needsMain: true },
  { command: 'view.terminal', label: 'Toggle terminal' },
  { command: 'view.welcome', label: 'Welcome page' },
];

/** A command as shown: its first key binding (portable syntax), if it has one. */
export interface ShownAction extends PlaceholderAction {
  keys: string | null;
}

/** The commands to show: registered, visible and enabled, Compile only `hasMain`; each with its first key binding. */
export function placeholderActions(hasMain: boolean): ShownAction[] {
  const out: ShownAction[] = [];
  for (const a of PLACEHOLDER_ACTIONS) {
    const cmd = getCommand(a.command);
    if (!cmd || !isCommandEnabled(cmd) || (a.needsMain && !hasMain)) continue;
    out.push({ ...a, keys: commandKeys(cmd)[0] ?? null });
  }
  return out;
}

/** A binding in `aria-keyshortcuts` form ("Control+Shift+P"; Meta for ⌘ on macOS). */
export function ariaKeys(binding: string, isMac: boolean = IS_MAC): string | undefined {
  const b = parseKeybinding(binding);
  if (!b) return undefined;
  const key = b.key.length === 1 ? b.key.toUpperCase() : b.key.charAt(0).toUpperCase() + b.key.slice(1);
  return [b.mod && (isMac ? 'Meta' : 'Control'), b.shift && 'Shift', b.alt && 'Alt', key].filter(Boolean).join('+');
}

/** What an Explorer row being dragged would open here: a graph or a node type (folders and Library rows: nothing). */
function dropKind(types: readonly string[]): 'graph' | 'node' | null {
  if (types.includes(explorerMime('graph')) && types.includes(GRAPH_MIME)) return 'graph';
  if (types.includes(explorerMime('node')) && types.includes(NODE_TYPE_MIME)) return 'node';
  return null;
}

// Sizes (px) the container queries below are computed from.
const PAD = 16;
const ROW_H = 28;
const ROW_GAP = 2;
const GAP = 24;
const MARK_MAX = 160;
const MARK_MIN = 56;
const ROWS = PLACEHOLDER_ACTIONS.length;
const ROWS_H = ROWS * ROW_H + (ROWS - 1) * ROW_GAP;
/** The mark takes what the commands leave: it never pushes them out of the area. */
const MARK_SIZE = `min(${MARK_MAX}px, calc(100cqh - ${ROWS_H + GAP + 2 * PAD}px), calc(100cqw - ${4 * PAD}px))`;

/** Container queries: hide the mark when it would be tiny, the keys when narrow, the last rows when short. */
const COMPACT: Record<string, unknown> = {
  [`@container (max-height: ${ROWS_H + GAP + 2 * PAD + MARK_MIN - 1}px)`]: { '& .ph-mark': { display: 'none' } },
  [`@container (max-width: ${MARK_MIN + 4 * PAD - 1}px)`]: { '& .ph-mark': { display: 'none' } },
  '@container (max-width: 279px)': {
    '& .ph-row': { gridTemplateColumns: 'minmax(0, 1fr)' },
    '& .ph-label': { textAlign: 'center' },
    '& .ph-keys': { display: 'none' },
  },
  ...Object.fromEntries(
    Array.from({ length: ROWS - 1 }, (_, k) => {
      const i = k + 1; // row 0 always shows
      const need = 2 * PAD + (i + 1) * ROW_H + i * ROW_GAP;
      return [`@container (max-height: ${need - 1}px)`, { [`& .ph-row[data-row="${i}"]`]: { display: 'none' } }];
    }),
  ),
};

/** The placeholder of an empty main area (`groupId`: its dockview group; none for an empty dock). */
export function MainAreaPlaceholder({ groupId }: { groupId?: string }) {
  useCommands(); // re-render when commands are (un)registered
  const hasMain = useStore((s) => !!s.hlg?.main);
  const actions = placeholderActions(hasMain);
  const here = () => {
    if (groupId) preferEditorGroup(groupId);
  };
  const run = (command: string) => {
    here();
    void runCommand(command);
  };
  const onDragOver = (e: DragEvent) => {
    if (!dropKind(Array.from(e.dataTransfer.types))) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = 'copy';
    } catch {
      // read-only in some environments
    }
  };
  const onDrop = (e: DragEvent) => {
    const kind = dropKind(Array.from(e.dataTransfer.types));
    if (!kind) return;
    const name = e.dataTransfer.getData(kind === 'graph' ? GRAPH_MIME : NODE_TYPE_MIME);
    if (!name) return;
    e.preventDefault();
    here();
    if (kind === 'graph') workbench.openGraph(name);
    else workbench.openNodeType(name);
  };
  return (
    <Box
      data-testid="main-area-placeholder"
      role="group"
      aria-label="Nothing open"
      onPointerDownCapture={here}
      onFocusCapture={here}
      onDragOver={onDragOver}
      onDrop={onDrop}
      sx={(t) => ({
        height: '100%',
        width: '100%',
        boxSizing: 'border-box',
        overflow: 'hidden',
        containerType: 'size',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: `${GAP}px`,
        p: `${PAD}px`,
        bgcolor: 'hlg.editor',
        color: 'text.secondary',
        userSelect: 'none',
        '& .ph-mark': {
          width: MARK_SIZE,
          aspectRatio: '1',
          flexShrink: 0,
          lineHeight: 0,
          opacity: t.palette.mode === 'dark' ? 0.16 : 0.13,
          filter: 'grayscale(1)',
          '& svg, & img': { width: '100%', height: '100%' },
        },
        ...COMPACT,
      })}
    >
      <Box className="ph-mark" aria-hidden="true">
        <Logo size={MARK_MAX} />
      </Box>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: `${ROW_GAP}px`, width: 'min(100%, 400px)', flexShrink: 0 }}>
        {actions.map((a, i) => (
          <ButtonBase
            key={a.command}
            className="ph-row"
            data-row={i}
            data-command={a.command}
            aria-label={a.label}
            aria-keyshortcuts={a.keys ? ariaKeys(a.keys) : undefined}
            onClick={() => run(a.command)}
            sx={(t) => ({
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
              columnGap: 1.5,
              alignItems: 'center',
              height: ROW_H,
              px: 1,
              borderRadius: 1,
              fontSize: 13,
              color: 'text.secondary',
              '&:hover': { bgcolor: 'action.hover', color: 'text.primary' },
              '&.Mui-focusVisible': { outline: `1px solid ${t.palette.primary.main}`, outlineOffset: -1, color: 'text.primary' },
            })}
          >
            <Box component="span" className="ph-label" sx={{ textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {a.label}
            </Box>
            <Box component="span" className="ph-keys" sx={{ display: 'flex', minWidth: 0 }}>
              {a.keys && (
                <Box
                  component="kbd"
                  sx={(t) => ({
                    fontFamily: 'inherit',
                    fontSize: 11,
                    lineHeight: 1.6,
                    px: 0.75,
                    borderRadius: 0.75,
                    border: `1px solid ${t.palette.hlg.widgetBorder}`,
                    bgcolor: 'hlg.sidebar',
                    color: 'text.secondary',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  })}
                >
                  {formatKeybinding(a.keys)}
                </Box>
              )}
            </Box>
          </ButtonBase>
        ))}
      </Box>
    </Box>
  );
}

/** dockview `watermarkComponent`: the placeholder in an empty group (and an empty dock). */
export function MainAreaWatermark({ group }: IWatermarkPanelProps) {
  return <MainAreaPlaceholder groupId={group?.id} />;
}
