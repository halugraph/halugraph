/**
 * Default ports of a node type (inputs or outputs): name + description rows that can be added,
 * removed and reordered (buttons, Alt+↑/↓ in a row, or drag by the handle). Unknown port keys
 * (e.g. `default: 440`) are shown read-only and kept.
 */
import { useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { Box, Button, IconButton, TextField, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AddIcon from '@mui/icons-material/Add';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import DragIndicatorIcon from '@mui/icons-material/DragIndicator';
import type { Diagnostic, PortSpec, Side } from '../../../shared/types';
import { monoFont } from '../../theme';
import { validatePortName } from './model';

export interface PortsEditorProps {
  side: Side;
  ports: PortSpec[] | undefined;
  /** Diagnostics of the node type; those pointing at a port of this side are shown on its row. */
  diagnostics: Diagnostic[];
  onRename(index: number, name: string): void;
  onDescribe(index: number, description: string): void;
  onAdd(): void;
  onRemove(index: number): void;
  onMove(from: number, to: number): void;
}

function extraSummary(extra: Record<string, unknown> | undefined): string {
  if (!extra) return '';
  return Object.entries(extra)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

/** Editable list of default ports for one side. */
export function PortsEditor({ side, ports, diagnostics, onRename, onDescribe, onAdd, onRemove, onMove }: PortsEditorProps) {
  const list = ports ?? [];
  const noun = side === 'input' ? 'input' : 'output';
  const Noun = side === 'input' ? 'Input' : 'Output';
  const nameRefs = useRef<Array<HTMLInputElement | null>>([]);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);

  useEffect(() => {
    if (focusIndex === null) return;
    const el = nameRefs.current[focusIndex];
    if (el) {
      el.focus();
      el.select();
    }
    setFocusIndex(null);
  }, [focusIndex, list.length]);

  const move = (from: number, to: number) => {
    if (to < 0 || to >= list.length) return;
    onMove(from, to);
    setFocusIndex(to);
  };

  const rowKeys = (i: number) => (e: KeyboardEvent) => {
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      move(i, e.key === 'ArrowUp' ? i - 1 : i + 1);
    }
  };

  const portProblems = (i: number): string[] =>
    diagnostics.filter((d) => d.port && d.port.side === side && d.port.index === i).map((d) => d.message);

  const onDrop = (to: number) => (e: DragEvent) => {
    e.preventDefault();
    if (dragFrom !== null && dragFrom !== to) onMove(dragFrom, to);
    setDragFrom(null);
    setDragOver(null);
  };

  return (
    <Box data-ports={side} sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1 }}>
        <Typography variant="subtitle1" component="h3" sx={{ fontSize: 13.5 }}>
          {Noun}s
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {list.length === 0 ? 'none' : list.length === 1 ? '1 port' : `${list.length} ports`}
        </Typography>
      </Box>
      {list.length === 0 && (
        <Typography variant="body2" color="text.secondary" sx={{ fontStyle: 'italic', py: 0.5 }}>
          {side === 'input' ? 'No default inputs — new nodes of this type start without input ports.' : 'No default outputs.'}
        </Typography>
      )}
      <Box component="ol" aria-label={`${Noun}s`} sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        {list.map((p, i) => {
          const nameError = validatePortName(list, i);
          const problems = portProblems(i);
          const extra = extraSummary(p.extra);
          return (
            <Box
              component="li"
              key={i}
              data-port-row={i}
              onDragOver={(e: DragEvent) => {
                if (dragFrom === null) return;
                e.preventDefault();
                setDragOver(i);
              }}
              onDragLeave={() => setDragOver((cur) => (cur === i ? null : cur))}
              onDrop={onDrop(i)}
              sx={(t) => ({
                display: 'grid',
                gridTemplateColumns: '18px minmax(90px, 0.8fr) minmax(120px, 1.6fr) auto',
                alignItems: 'start',
                gap: 0.75,
                borderRadius: 1,
                outline: dragOver === i && dragFrom !== i ? `1px dashed ${t.palette.primary.main}` : 'none',
                bgcolor: dragFrom === i ? alpha(t.palette.primary.main, 0.08) : 'transparent',
                '&:hover .hlg-port-actions, &:focus-within .hlg-port-actions': { opacity: 1 },
              })}
            >
              <Box
                draggable
                aria-hidden
                onDragStart={(e: DragEvent) => {
                  e.dataTransfer.effectAllowed = 'move';
                  try {
                    e.dataTransfer.setData('text/plain', String(i));
                  } catch {
                    // some environments do not allow setData
                  }
                  setDragFrom(i);
                }}
                onDragEnd={() => {
                  setDragFrom(null);
                  setDragOver(null);
                }}
                sx={{ cursor: 'grab', color: 'text.disabled', display: 'grid', placeItems: 'center', height: 30, '&:hover': { color: 'text.secondary' } }}
              >
                <DragIndicatorIcon sx={{ fontSize: 16 }} />
              </Box>
              <TextField
                value={p.name}
                placeholder="(unnamed)"
                onChange={(e) => onRename(i, e.target.value)}
                onKeyDown={rowKeys(i)}
                error={!!nameError || problems.length > 0}
                helperText={nameError ?? problems[0] ?? (extra || undefined)}
                inputRef={(el: HTMLInputElement | null) => {
                  nameRefs.current[i] = el;
                }}
                slotProps={{
                  htmlInput: { 'aria-label': `${Noun} ${i + 1} name`, spellCheck: false },
                  formHelperText: { sx: { mx: 0.25, fontFamily: extra && !nameError && !problems.length ? monoFont : undefined } },
                }}
                sx={{ '& input': { fontFamily: monoFont, fontSize: 12.5 } }}
              />
              <TextField
                value={p.description ?? ''}
                placeholder="What flows through this port"
                onChange={(e) => onDescribe(i, e.target.value.replace(/\r?\n/g, ' '))}
                onKeyDown={(e: KeyboardEvent) => {
                  // Soft-wrapped, but one line in the file: Enter never adds a line break.
                  if (e.key === 'Enter') e.preventDefault();
                  rowKeys(i)(e);
                }}
                multiline
                maxRows={5}
                slotProps={{ htmlInput: { 'aria-label': `${Noun} ${i + 1} description` } }}
                // The multiline root adds its own vertical padding on top of the theme's input padding:
                // drop it so the row lines up with the one-line name field next to it.
                sx={{ '& .MuiInputBase-multiline': { py: 0 }, '& textarea': { fontSize: 12.5, lineHeight: 1.45 } }}
              />
              <Box className="hlg-port-actions" sx={{ display: 'flex', alignItems: 'center', height: 30, opacity: { xs: 1, md: 0.55 }, transition: 'opacity 0.1s' }}>
                <Tooltip title="Move up (Alt+↑)">
                  <span>
                    <IconButton aria-label={`Move ${noun} ${i + 1} up`} disabled={i === 0} onClick={() => move(i, i - 1)}>
                      <ArrowUpwardIcon sx={{ fontSize: 15 }} />
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title="Move down (Alt+↓)">
                  <span>
                    <IconButton aria-label={`Move ${noun} ${i + 1} down`} disabled={i === list.length - 1} onClick={() => move(i, i + 1)}>
                      <ArrowDownwardIcon sx={{ fontSize: 15 }} />
                    </IconButton>
                  </span>
                </Tooltip>
                <Tooltip title="Remove">
                  <IconButton
                    aria-label={`Remove ${noun} ${i + 1}`}
                    onClick={() => {
                      onRemove(i);
                      if (list.length > 1) setFocusIndex(Math.min(i, list.length - 2));
                    }}
                    sx={{ '&:hover': { color: 'error.main' } }}
                  >
                    <DeleteOutlined sx={{ fontSize: 16 }} />
                  </IconButton>
                </Tooltip>
              </Box>
            </Box>
          );
        })}
      </Box>
      <Box>
        <Button
          startIcon={<AddIcon />}
          onClick={() => {
            onAdd();
            setFocusIndex(list.length);
          }}
          sx={{ color: 'text.secondary', '&:hover': { color: 'text.primary' } }}
        >
          Add {noun}
        </Button>
      </Box>
    </Box>
  );
}
