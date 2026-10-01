/**
 * The sketch pad's tool definitions (names, keys, icons) and its two bars: the vertical tool rail and
 * the brush bar (colours, widths, tool options, background, undo / redo, clear).
 */
import { useId, useRef, type Dispatch, type ReactNode } from 'react';
import { Box, Divider, IconButton, Slider, SvgIcon, ToggleButton, ToggleButtonGroup, Tooltip, Typography, type SvgIconProps } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import ArrowIcon from '@mui/icons-material/NorthEast';
import ColorizeIcon from '@mui/icons-material/Colorize';
import CropSquareIcon from '@mui/icons-material/CropSquare';
import DeleteIcon from '@mui/icons-material/DeleteOutlined';
import DeleteSweepIcon from '@mui/icons-material/DeleteSweepOutlined';
import EllipseIcon from '@mui/icons-material/RadioButtonUnchecked';
import FillIcon from '@mui/icons-material/FormatColorFill';
import MarkerIcon from '@mui/icons-material/BorderColor';
import OpacityIcon from '@mui/icons-material/Opacity';
import PenIcon from '@mui/icons-material/Create';
import RedoIcon from '@mui/icons-material/Redo';
import SelectIcon from '@mui/icons-material/NearMe';
import TextIcon from '@mui/icons-material/TextFields';
import UndoIcon from '@mui/icons-material/Undo';
import { formatKeybinding } from '../../commands/registry';
import { canRedoEditor, canUndoEditor, currentSketch, type EditorAction, type EditorState } from './editorState';
import { PALETTE, WIDTHS, type Tool } from './model';

/** Eraser (MUI has none). */
function EraserIcon(props: SvgIconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M15.14 3.3a2 2 0 0 1 2.83 0l3.54 3.54a2 2 0 0 1 0 2.83L12.3 18.88h7.2v2H8.6a2 2 0 0 1-1.42-.59l-4.24-4.24a2 2 0 0 1 0-2.83L15.14 3.3Zm-3.53 14.9 2.47-2.47-5.66-5.66-3.89 3.9 4.24 4.23h2.84Z" />
    </SvgIcon>
  );
}

/** A straight line (MUI's HorizontalRule is too thin to read as a tool). */
function LineIcon(props: SvgIconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M4.3 18.3 18.3 4.3l1.4 1.4-14 14z" />
    </SvgIcon>
  );
}

export interface ToolInfo {
  id: Tool;
  label: string;
  key: string;
  hint: string;
  icon: (props: SvgIconProps) => ReactNode;
}

/** Every tool, in rail order, with its one-letter key. */
export const TOOLS: readonly ToolInfo[] = [
  { id: 'select', label: 'Select', key: 'V', hint: 'Click or drag a box to select; drag to move; Delete removes; double-click text to edit', icon: (p) => <SelectIcon {...p} sx={{ transform: 'scaleX(-1)' }} /> },
  { id: 'pen', label: 'Pen', key: 'P', hint: 'Smooth ink; follows stylus pressure', icon: (p) => <PenIcon {...p} /> },
  { id: 'marker', label: 'Marker', key: 'M', hint: 'Wide and see-through, for highlighting', icon: (p) => <MarkerIcon {...p} /> },
  { id: 'eraser', label: 'Eraser', key: 'E', hint: 'Removes what you rub over', icon: (p) => <EraserIcon {...p} /> },
  { id: 'line', label: 'Line', key: 'L', hint: 'Shift snaps to 15°', icon: (p) => <LineIcon {...p} /> },
  { id: 'arrow', label: 'Arrow', key: 'A', hint: 'Shift snaps to 15°', icon: (p) => <ArrowIcon {...p} /> },
  { id: 'rect', label: 'Rectangle', key: 'R', hint: 'Shift for a square, Alt from the centre', icon: (p) => <CropSquareIcon {...p} /> },
  { id: 'ellipse', label: 'Ellipse', key: 'O', hint: 'Shift for a circle, Alt from the centre', icon: (p) => <EllipseIcon {...p} /> },
  { id: 'text', label: 'Text', key: 'T', hint: 'Click to type; Enter finishes, Shift+Enter adds a line', icon: (p) => <TextIcon {...p} /> },
];

/** Groups in the rail (a divider between them). */
const RAIL_GROUPS: readonly (readonly Tool[])[] = [['select'], ['pen', 'marker', 'eraser'], ['line', 'arrow', 'rect', 'ellipse'], ['text']];

/** Tooltip body: label, key cap, and the hint. */
function Tip({ label, keys, hint }: { label: string; keys?: string; hint?: string }) {
  return (
    <Box sx={{ py: 0.25 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography component="span" sx={{ fontSize: 12, fontWeight: 600 }}>
          {label}
        </Typography>
        {keys && (
          <Box component="kbd" sx={{ fontFamily: 'inherit', fontSize: 11, px: 0.6, borderRadius: 0.5, border: '1px solid', borderColor: 'rgba(255,255,255,0.35)', lineHeight: 1.5 }}>
            {keys}
          </Box>
        )}
      </Box>
      {hint && <Typography sx={{ fontSize: 11.5, opacity: 0.85, mt: 0.25, maxWidth: 220 }}>{hint}</Typography>}
    </Box>
  );
}

/** Vertical tool rail. */
export function ToolRail({ tool, dispatch }: { tool: Tool; dispatch: Dispatch<EditorAction> }) {
  const theme = useTheme();
  return (
    <Box
      role="toolbar"
      aria-label="Drawing tools"
      aria-orientation="vertical"
      sx={{ width: 52, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.5, py: 1, bgcolor: 'hlg.sidebar', borderRight: 1, borderColor: 'divider', overflowY: 'auto' }}
    >
      {RAIL_GROUPS.map((group, gi) => (
        <Box key={gi} sx={{ display: 'contents' }}>
          {gi > 0 && <Divider flexItem sx={{ mx: 1, my: 0.5 }} />}
          {group.map((id) => {
            const info = TOOLS.find((t) => t.id === id)!;
            const active = tool === id;
            return (
              <Tooltip key={id} placement="right" title={<Tip label={info.label} keys={info.key} hint={info.hint} />} describeChild>
                <IconButton
                  aria-label={info.label}
                  aria-pressed={active}
                  aria-keyshortcuts={info.key}
                  data-tool={id}
                  onClick={() => dispatch({ type: 'tool', tool: id })}
                  sx={{
                    width: 38,
                    height: 38,
                    borderRadius: 2,
                    color: active ? theme.palette.primary.contrastText : 'text.secondary',
                    bgcolor: active ? 'primary.main' : 'transparent',
                    boxShadow: active ? `0 2px 8px ${theme.palette.mode === 'dark' ? 'rgba(0,0,0,0.5)' : 'rgba(0,95,184,0.35)'}` : 'none',
                    transition: 'background-color 120ms, transform 120ms',
                    '&:hover': { bgcolor: active ? 'primary.main' : 'hlg.hover', transform: 'translateY(-1px)' },
                    '&:active': { transform: 'scale(0.94)' },
                  }}
                >
                  {info.icon({ sx: { fontSize: 20 } })}
                </IconButton>
              </Tooltip>
            );
          })}
        </Box>
      ))}
    </Box>
  );
}

const swatchSx = (color: string, active: boolean, ring: string) => ({
  width: 22,
  height: 22,
  minWidth: 22,
  p: 0,
  borderRadius: '50%',
  bgcolor: color,
  border: '1px solid rgba(140,140,140,0.75)',
  boxShadow: active ? `0 0 0 2px ${ring}, 0 0 0 4px ${color}` : 'none',
  transform: active ? 'scale(1.05)' : 'none',
  transition: 'transform 100ms, box-shadow 100ms',
  '&:hover': { bgcolor: color, transform: 'scale(1.15)' },
});

/** Colour swatches: the palette (keys 1–8), the last custom colour, and a picker. */
function Colors({ state, dispatch }: { state: EditorState; dispatch: Dispatch<EditorAction> }) {
  const theme = useTheme();
  const ring = theme.palette.background.paper;
  const pickerRef = useRef<HTMLInputElement>(null);
  const pickerId = useId();
  const custom = state.customColor;
  const current = state.color.toLowerCase();
  return (
    <Box role="group" aria-label="Colour" sx={{ display: 'flex', alignItems: 'center', gap: 0.75, px: 0.5 }}>
      {PALETTE.map((c, i) => (
        <Tooltip key={c.value} title={<Tip label={c.name} keys={String(i + 1)} />} describeChild>
          <IconButton aria-label={c.name} aria-pressed={current === c.value.toLowerCase()} data-color={c.value} onClick={() => dispatch({ type: 'color', color: c.value })} sx={swatchSx(c.value, current === c.value.toLowerCase(), ring)} />
        </Tooltip>
      ))}
      {custom && !PALETTE.some((c) => c.value.toLowerCase() === custom.toLowerCase()) && (
        <Tooltip title={<Tip label={`Custom ${custom}`} />} describeChild>
          <IconButton aria-label={`Custom colour ${custom}`} aria-pressed={current === custom.toLowerCase()} onClick={() => dispatch({ type: 'color', color: custom })} sx={swatchSx(custom, current === custom.toLowerCase(), ring)} />
        </Tooltip>
      )}
      <Tooltip title={<Tip label="Pick any colour" />} describeChild>
        <IconButton
          aria-label="Pick any colour"
          onClick={() => pickerRef.current?.click()}
          sx={{
            ...swatchSx('transparent', false, ring),
            background: 'conic-gradient(#e5484d, #ffc53d, #30a46c, #0090ff, #8e4ec6, #e5484d)',
            '&:hover': { background: 'conic-gradient(#e5484d, #ffc53d, #30a46c, #0090ff, #8e4ec6, #e5484d)', transform: 'scale(1.15)' },
          }}
        >
          <ColorizeIcon sx={{ fontSize: 13, color: '#fff', filter: 'drop-shadow(0 0 1px rgba(0,0,0,0.8))' }} />
        </IconButton>
      </Tooltip>
      <input
        ref={pickerRef}
        id={pickerId}
        type="color"
        tabIndex={-1}
        aria-hidden
        value={/^#[0-9a-f]{6}$/i.test(state.color) ? state.color : '#000000'}
        onChange={(e) => dispatch({ type: 'color', color: e.target.value, custom: true })}
        style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
      />
    </Box>
  );
}

/** Line widths as dots of their real (relative) size. */
function Widths({ state, dispatch }: { state: EditorState; dispatch: Dispatch<EditorAction> }) {
  const marker = state.tool === 'marker';
  const colorOk = state.color.toLowerCase() !== '#ffffff' ? state.color : '#9e9e9e';
  return (
    <ToggleButtonGroup
      size="small"
      exclusive
      value={state.widthIndex}
      aria-label="Line width"
      onChange={(_e, v: number | null) => v !== null && dispatch({ type: 'width', index: v })}
      sx={{ '& .MuiToggleButton-root': { width: 30, height: 28, p: 0, border: 'none', borderRadius: '6px !important' } }}
    >
      {WIDTHS.map((w, i) => {
        const dot = 4 + i * 4;
        return (
          <ToggleButton key={w.label} value={i} aria-label={`${w.label} line`}>
            <Tooltip title={<Tip label={w.label} keys="[ ]" />} describeChild>
              <Box sx={{ width: 22, height: 22, display: 'grid', placeItems: 'center' }}>
                <Box sx={{ width: dot, height: dot, borderRadius: marker ? '3px' : '50%', bgcolor: colorOk, opacity: marker ? 0.6 : 1, boxShadow: '0 0 0 1px rgba(128,128,128,0.6)' }} />
              </Box>
            </Tooltip>
          </ToggleButton>
        );
      })}
    </ToggleButtonGroup>
  );
}

function ToolOptions({ state, dispatch }: { state: EditorState; dispatch: Dispatch<EditorAction> }) {
  if (state.tool === 'eraser') {
    return (
      <ToggleButtonGroup
        size="small"
        exclusive
        value={state.eraserMode}
        aria-label="Eraser"
        onChange={(_e, v: 'stroke' | 'partial' | null) => v && dispatch({ type: 'eraserMode', mode: v })}
        sx={{ '& .MuiToggleButton-root': { height: 28, px: 1.25, fontSize: 12, textTransform: 'none' } }}
      >
        <ToggleButton value="stroke">Whole strokes</ToggleButton>
        <ToggleButton value="partial">Rub out</ToggleButton>
      </ToggleButtonGroup>
    );
  }
  if (state.tool === 'rect' || state.tool === 'ellipse') {
    return (
      <Tooltip title={<Tip label="Soft fill" hint="Tint the inside of rectangles and ellipses" />} describeChild>
        <ToggleButton size="small" value="fill" selected={state.fill} aria-label="Soft fill" onChange={() => dispatch({ type: 'fill', fill: !state.fill })} sx={{ height: 28, px: 1, gap: 0.5, fontSize: 12, textTransform: 'none' }}>
          <FillIcon sx={{ fontSize: 16 }} /> Fill
        </ToggleButton>
      </Tooltip>
    );
  }
  if (state.tool === 'select' && state.selection.length > 0) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
        <Typography sx={{ fontSize: 12, color: 'text.secondary', whiteSpace: 'nowrap' }}>{state.selection.length} selected</Typography>
        <Tooltip title={<Tip label="Delete" keys="Del" />} describeChild>
          <IconButton size="small" aria-label="Delete selected" onClick={() => dispatch({ type: 'deleteSelection' })}>
            <DeleteIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Tooltip>
      </Box>
    );
  }
  return null;
}

export interface BrushBarProps {
  state: EditorState;
  dispatch: Dispatch<EditorAction>;
  /** The background button + menu (owned by the pad). */
  backgroundControl: ReactNode;
  onClear: () => void;
  onOpacity: (value: number, committed: boolean) => void;
}

/** The horizontal bar above the paper. */
export function BrushBar({ state, dispatch, backgroundControl, onClear, onOpacity }: BrushBarProps) {
  const sketch = currentSketch(state);
  const showBrush = state.tool !== 'select' && state.tool !== 'eraser';
  const undoKeys = formatKeybinding('Ctrl+Z');
  const redoKeys = formatKeybinding('Ctrl+Shift+Z');
  return (
    <Box
      role="toolbar"
      aria-label="Brush"
      sx={{ display: 'flex', alignItems: 'center', gap: 1.25, px: 1.5, minHeight: 44, flexShrink: 0, bgcolor: 'hlg.sidebar', borderBottom: 1, borderColor: 'divider', overflowX: 'auto', position: 'relative' }}
    >
      {showBrush && <Colors state={state} dispatch={dispatch} />}
      {showBrush && <Divider orientation="vertical" flexItem sx={{ my: 1 }} />}
      {state.tool !== 'select' && <Widths state={state} dispatch={dispatch} />}
      <ToolOptions state={state} dispatch={dispatch} />
      <Box sx={{ flex: 1 }} />
      {backgroundControl}
      {sketch.background && (
        <Tooltip title={<Tip label="Background opacity" />} describeChild>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: 130 }}>
            <OpacityIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
            <Slider
              size="small"
              aria-label="Background opacity"
              min={5}
              max={100}
              value={Math.round(sketch.background.opacity * 100)}
              onChange={(_e, v) => onOpacity((v as number) / 100, false)}
              onChangeCommitted={(_e, v) => onOpacity((v as number) / 100, true)}
            />
          </Box>
        </Tooltip>
      )}
      <Divider orientation="vertical" flexItem sx={{ my: 1 }} />
      <Tooltip title={<Tip label="Undo" keys={undoKeys} />} describeChild>
        <span>
          <IconButton size="small" aria-label="Undo" disabled={!canUndoEditor(state) && !state.text} onClick={() => dispatch({ type: 'undo' })}>
            <UndoIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={<Tip label="Redo" keys={redoKeys} />} describeChild>
        <span>
          <IconButton size="small" aria-label="Redo" disabled={!canRedoEditor(state)} onClick={() => dispatch({ type: 'redo' })}>
            <RedoIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={<Tip label="Clear" hint="Remove every stroke (the background stays)" />} describeChild>
        <span>
          <IconButton size="small" aria-label="Clear" disabled={sketch.strokes.length === 0} onClick={onClear}>
            <DeleteSweepIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </Tooltip>
    </Box>
  );
}

/** Keys of the pad (shown in tooltips and handled by the pad's own key handler). */
export const TOOL_BY_KEY: ReadonlyMap<string, Tool> = new Map(TOOLS.map((t) => [t.key.toLowerCase(), t.id]));

