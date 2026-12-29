/**
 * VS Code-style quick pick: a top-anchored dialog with a search field and a keyboard-navigable
 * list. Used by the command palette and quick open (filtering is done by the caller).
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Box, Dialog, InputBase, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { formatKeybinding } from '../commands/registry';

export interface PickerItem {
  id: string;
  /** Full searchable text; `indices` refer to it. */
  text: string;
  /** Characters of `text` before this offset are rendered muted (e.g. "View: "). */
  mutedPrefix?: number;
  indices?: number[];
  detail?: string;
  keys?: string[];
  icon?: ReactNode;
}

export interface PickerProps {
  open: boolean;
  placeholder: string;
  query: string;
  onQueryChange(q: string): void;
  items: PickerItem[];
  /**
   * Called with the chosen item right AFTER the picker has closed and focus went back to where it
   * was — so an action that focuses something (e.g. opening an editor) keeps that focus.
   */
  onPick(item: PickerItem): void;
  onClose(): void;
  emptyText: string;
  label: string;
}

/** Render text with matched characters highlighted and an optional muted prefix. */
export function HighlightedText({ text, indices = [], mutedPrefix = 0 }: { text: string; indices?: number[]; mutedPrefix?: number }) {
  const hit = new Set(indices);
  const parts: ReactNode[] = [];
  let buf = '';
  let bufHit = false;
  let bufMuted = false;
  const flush = (key: number) => {
    if (!buf) return;
    parts.push(
      <Box
        key={key}
        component="span"
        sx={{ color: bufHit ? 'primary.light' : bufMuted ? 'text.secondary' : undefined, fontWeight: bufHit ? 700 : undefined }}
      >
        {buf}
      </Box>,
    );
    buf = '';
  };
  for (let i = 0; i < text.length; i++) {
    const h = hit.has(i);
    const m = i < mutedPrefix;
    if (buf && (h !== bufHit || m !== bufMuted)) flush(i);
    bufHit = h;
    bufMuted = m;
    buf += text[i];
  }
  flush(text.length);
  return <>{parts}</>;
}

export function Picker(props: PickerProps) {
  const { open, placeholder, query, onQueryChange, items, onPick, onClose, emptyText, label } = props;
  const pick = (item: PickerItem) => {
    onClose();
    // MUI restores the previous focus when the dialog closes; run the action after that.
    setTimeout(() => onPick(item), 0);
  };
  const [selected, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (i: number) => `${baseId}-opt-${i}`;
  // The list can shrink while open (store / registry updates): keep the selection inside it.
  const active = items.length === 0 ? -1 : Math.min(selected, items.length - 1);

  useEffect(() => setActive(0), [query, open]);
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onKeyDown = (e: KeyboardEvent) => {
    const n = items.length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(n ? (active + 1) % n : 0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(n ? (active - 1 + n) % n : 0);
    } else if (e.key === 'PageDown') {
      e.preventDefault();
      setActive(Math.max(0, Math.min(n - 1, active + 10)));
    } else if (e.key === 'PageUp') {
      e.preventDefault();
      setActive(Math.max(0, active - 10));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = active >= 0 ? items[active] : undefined;
      if (item) pick(item);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      aria-label={label}
      transitionDuration={{ enter: 90, exit: 60 }}
      slotProps={{
        paper: { className: 'hlg-picker', sx: { position: 'fixed', top: 56, m: 0, width: 640, maxWidth: 'calc(100vw - 32px)', overflow: 'hidden' } },
        backdrop: { sx: { backgroundColor: 'rgba(0,0,0,0.2)' } },
      }}
    >
      <Box sx={{ p: 0.75 }}>
        <InputBase
          autoFocus
          fullWidth
          placeholder={placeholder}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={onKeyDown}
          inputProps={{
            'aria-label': label,
            role: 'combobox',
            'aria-expanded': true,
            'aria-controls': listId,
            'aria-autocomplete': 'list',
            ...(active >= 0 ? { 'aria-activedescendant': optionId(active) } : {}),
          }}
          sx={(t) => ({
            px: 1,
            py: 0.25,
            fontSize: 13,
            borderRadius: 0.5,
            bgcolor: t.palette.hlg.input,
            border: `1px solid ${t.palette.primary.main}`,
          })}
        />
      </Box>
      <Box ref={listRef} id={listId} role="listbox" aria-label={label} sx={{ maxHeight: 420, overflowY: 'auto', pb: 0.5 }}>
        {items.length === 0 && (
          <Typography variant="body2" sx={{ px: 1.5, py: 1, color: 'text.secondary' }}>
            {emptyText}
          </Typography>
        )}
        {items.map((item, i) => (
          <Box
            key={item.id}
            id={optionId(i)}
            role="option"
            data-index={i}
            aria-selected={i === active}
            onMouseMove={() => setActive(i)}
            onClick={() => pick(item)}
            sx={(t) => ({
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              mx: 0.5,
              px: 1,
              height: 26,
              borderRadius: 0.5,
              cursor: 'pointer',
              fontSize: 13,
              bgcolor: i === active ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.35 : 0.15) : 'transparent',
            })}
          >
            {item.icon && <Box sx={{ display: 'flex', color: 'text.secondary', '& svg': { fontSize: 16 } }}>{item.icon}</Box>}
            <Box sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              <HighlightedText text={item.text} indices={item.indices} mutedPrefix={item.mutedPrefix} />
            </Box>
            {item.detail && (
              <Typography variant="caption" sx={{ color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                {item.detail}
              </Typography>
            )}
            <Box sx={{ flex: 1 }} />
            {item.keys?.map((k) => (
              <Box
                key={k}
                component="kbd"
                sx={(t) => ({
                  fontFamily: 'inherit',
                  fontSize: 11,
                  px: 0.625,
                  borderRadius: 0.5,
                  border: `1px solid ${t.palette.hlg.widgetBorder}`,
                  color: 'text.secondary',
                  whiteSpace: 'nowrap',
                })}
              >
                {formatKeybinding(k)}
              </Box>
            ))}
          </Box>
        ))}
      </Box>
    </Dialog>
  );
}
