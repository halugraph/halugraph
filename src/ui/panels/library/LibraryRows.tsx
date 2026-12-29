/**
 * Library rows: a category header (collapsible, with count) and a node type entry (tinted icon badge,
 * name + folder, one-line summary, "+" button, rich hover card). Presentational: the Library panel
 * owns state and delegates pointer events.
 */
import { memo, type ReactNode } from 'react';
import { Box, Chip, IconButton, Tooltip, Typography } from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import AddRounded from '@mui/icons-material/AddRounded';
import ChevronRight from '@mui/icons-material/ChevronRight';
import HistoryRounded from '@mui/icons-material/HistoryRounded';
import { HighlightedText } from '../../components/Picker';
import { NodeTypeIcon, nodeTypeColor, readableTint } from '../../components/NodeTypeIcon';
import { monoFont } from '../../theme';
import type { LibraryEntry, SearchHit } from './model';

export const ENTRY_HEIGHT = 44;
export const HEADER_HEIGHT = 26;

/** Text with [start, end) ranges highlighted. */
export function HighlightedRanges({ text, ranges }: { text: string; ranges: ReadonlyArray<readonly [number, number]> }) {
  if (!ranges.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let pos = 0;
  const merged: Array<[number, number]> = [];
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  for (const [s, e] of merged) {
    if (s > pos) parts.push(text.slice(pos, s));
    parts.push(
      <Box key={s} component="span" sx={{ color: 'primary.light', fontWeight: 700 }}>
        {text.slice(s, e)}
      </Box>,
    );
    pos = e;
  }
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

/** Plain text with `code` spans (single line, non-empty) shown as inline code — node type texts use them for port names. */
export function InlineCode({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  const re = /`([^`\n]+)`/g;
  let pos = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > pos) parts.push(text.slice(pos, m.index));
    parts.push(
      <Box
        key={m.index}
        component="code"
        sx={(t) => ({
          fontFamily: monoFont,
          fontSize: '0.92em',
          px: 0.375,
          borderRadius: 0.5,
          bgcolor: alpha(t.palette.text.primary, t.palette.mode === 'dark' ? 0.1 : 0.07),
          color: t.palette.text.primary,
        })}
      >
        {m[1]}
      </Box>,
    );
    pos = m.index + m[0].length;
  }
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

/** Tinted rounded square with the type icon — the entry's color chip. */
export function TypeBadge({ entry, size = 26 }: { entry: LibraryEntry; size?: number }) {
  const theme = useTheme();
  const color = readableTint(nodeTypeColor(entry.name, entry.def), theme.palette.mode);
  let bg = 'transparent';
  let border = 'transparent';
  try {
    bg = alpha(color, theme.palette.mode === 'dark' ? 0.18 : 0.12);
    border = alpha(color, theme.palette.mode === 'dark' ? 0.4 : 0.35);
  } catch {
    // unparsable color keyword: no tint
  }
  return (
    <Box
      className="hlg-type-badge"
      aria-hidden
      sx={{ width: size, height: size, flexShrink: 0, borderRadius: 1.5, display: 'grid', placeItems: 'center', bgcolor: bg, border: `1px solid ${border}` }}
    >
      <NodeTypeIcon type={entry.name} def={entry.def} size={Math.round(size * 0.62)} color={color} />
    </Box>
  );
}

function PortList({ label, ports }: { label: string; ports: Array<{ name: string }> | undefined }) {
  if (!ports?.length) return null;
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5 }}>
      <Typography component="span" sx={{ fontSize: 11, color: 'text.secondary', width: 52, flexShrink: 0 }}>
        {label}
      </Typography>
      {ports.map((p, i) => (
        <Box
          key={`${i}-${p.name}`}
          component="span"
          sx={(t) => ({
            fontSize: 11,
            px: 0.625,
            lineHeight: '18px',
            borderRadius: 0.75,
            border: `1px solid ${t.palette.hlg.widgetBorder}`,
            color: p.name ? 'text.primary' : 'text.secondary',
            fontFamily: monoFont,
          })}
        >
          {p.name || '·'}
        </Box>
      ))}
    </Box>
  );
}

/** Rich hover card: name, category, summary, function, ports, how to add. */
export function TypeCard({ entry }: { entry: LibraryEntry }) {
  const fn = (entry.def.function ?? '').trim();
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.875, maxWidth: 320 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <TypeBadge entry={entry} size={28} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography sx={{ fontSize: 13, fontWeight: 700, lineHeight: 1.3 }}>{entry.title}</Typography>
          <Typography sx={{ fontSize: 11, color: 'text.secondary', fontFamily: monoFont }}>{entry.name}</Typography>
        </Box>
        <Chip label={entry.category} size="small" variant="outlined" sx={{ height: 20, fontSize: 11 }} />
      </Box>
      {entry.summary && (
        <Typography sx={{ fontSize: 12.5, lineHeight: 1.45 }}>
          <InlineCode text={entry.summary} />
        </Typography>
      )}
      {fn && fn !== entry.summary && (
        <Typography
          sx={{
            fontSize: 12,
            lineHeight: 1.45,
            color: 'text.secondary',
            whiteSpace: 'pre-wrap',
            display: '-webkit-box',
            WebkitLineClamp: 6,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          <InlineCode text={fn} />
        </Typography>
      )}
      {(entry.def.inputs?.length || entry.def.outputs?.length) && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          <PortList label="Inputs" ports={entry.def.inputs} />
          <PortList label="Outputs" ports={entry.def.outputs} />
        </Box>
      )}
      <Typography sx={{ fontSize: 11, color: 'text.secondary', borderTop: (t) => `1px solid ${t.palette.hlg.widgetBorder}`, pt: 0.75 }}>
        Double-click or Enter to add · drag onto a graph · right-click for more
      </Typography>
    </Box>
  );
}

export interface EntryRowProps {
  entry: LibraryEntry;
  hit?: SearchHit;
  domId: string;
  itemKey: string;
  level: number;
  active: boolean;
  listFocused: boolean;
  /** Target graph for the + button label (null: no graph). */
  target: string | null;
  /** Disable the hover card (while dragging). */
  cardDisabled: boolean;
  onAdd(name: string): void;
}

function EntryRowImpl({ entry, hit, domId, itemKey, level, active, listFocused, target, cardDisabled, onAdd }: EntryRowProps) {
  const offset = entry.folder ? entry.folder.length + 1 : 0;
  const titleIdx = hit ? hit.nameIndices.filter((i) => i >= offset).map((i) => i - offset) : [];
  const folderIdx = hit ? hit.nameIndices.filter((i) => i < entry.folder.length) : [];
  const row = (
    <Box
      id={domId}
      role="treeitem"
      aria-level={level}
      aria-selected={active}
      aria-label={`${entry.name}${entry.summary ? ` — ${entry.summary}` : ''}`}
      data-item={itemKey}
      data-type={entry.name}
      data-active={active || undefined}
      draggable
      sx={(t) => {
        const dark = t.palette.mode === 'dark';
        return {
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          height: ENTRY_HEIGHT,
          pl: level > 1 ? 1.75 : 1,
          pr: 0.75,
          cursor: 'grab',
          userSelect: 'none',
          outlineOffset: -1,
          bgcolor: active ? (listFocused ? alpha(t.palette.primary.main, dark ? 0.3 : 0.15) : alpha(t.palette.text.primary, dark ? 0.09 : 0.06)) : 'transparent',
          outline: active && listFocused ? `1px solid ${t.palette.primary.main}` : 'none',
          '&:hover': active ? {} : { bgcolor: t.palette.hlg.hover },
          '& .hlg-add': { opacity: active ? 1 : 0, transition: 'opacity 0.1s' },
          '&:hover .hlg-add': { opacity: 1 },
          '@media (hover: none)': { '& .hlg-add': { opacity: 1, width: 44, height: 44 } },
          '&:active': { cursor: 'grabbing' },
        };
      }}
    >
      <TypeBadge entry={entry} />
      <Box sx={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 0.125 }}>
        <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0, whiteSpace: 'nowrap' }}>
          <Box component="span" sx={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            <HighlightedText text={entry.title} indices={titleIdx} />
          </Box>
          {entry.folder && (
            <Box component="span" sx={{ fontSize: 11, color: 'text.secondary', overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 1 }}>
              <HighlightedText text={entry.folder} indices={folderIdx} />
            </Box>
          )}
        </Box>
        <Box
          component="span"
          sx={{ fontSize: 12, color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', lineHeight: 1.35 }}
        >
          {entry.summary ? <HighlightedRanges text={entry.summary} ranges={hit?.summaryRanges ?? []} /> : <i>No description</i>}
        </Box>
      </Box>
      <IconButton
        className="hlg-add"
        tabIndex={-1}
        aria-label={target ? `Add ${entry.name} to ${target}` : `Add ${entry.name}`}
        disabled={!target}
        onClick={(e) => {
          e.stopPropagation();
          onAdd(entry.name);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
        sx={{ p: 0.375, color: 'text.secondary', '&:hover': { color: 'primary.main' } }}
      >
        <AddRounded sx={{ fontSize: 18 }} />
      </IconButton>
    </Box>
  );
  return (
    <Tooltip
      title={cardDisabled ? '' : <TypeCard entry={entry} />}
      placement="right-start"
      enterDelay={650}
      enterNextDelay={400}
      slotProps={{
        tooltip: {
          sx: (t) => ({
            bgcolor: t.palette.hlg.widget,
            color: t.palette.text.primary,
            border: `1px solid ${t.palette.hlg.widgetBorder}`,
            boxShadow: t.palette.mode === 'dark' ? '0 8px 24px rgba(0,0,0,0.5)' : '0 8px 24px rgba(0,0,0,0.15)',
            p: 1.25,
            maxWidth: 344,
            fontSize: 12,
          }),
        },
      }}
    >
      {row}
    </Tooltip>
  );
}

export const EntryRow = memo(EntryRowImpl);

export interface HeaderRowProps {
  label: string;
  count: number;
  expanded: boolean;
  domId: string;
  itemKey: string;
  active: boolean;
  listFocused: boolean;
  /** Category color dot (none for "Recent"). */
  color?: string;
  recent?: boolean;
}

function HeaderRowImpl({ label, count, expanded, domId, itemKey, active, listFocused, color, recent }: HeaderRowProps) {
  const theme = useTheme();
  return (
    <Box
      id={domId}
      role="treeitem"
      aria-level={1}
      aria-expanded={expanded}
      aria-selected={active}
      aria-label={`${label}, ${count} node type${count === 1 ? '' : 's'}`}
      data-item={itemKey}
      data-header
      sx={(t) => ({
        position: 'sticky',
        top: 0,
        zIndex: 1,
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        height: HEADER_HEIGHT,
        pl: 0.25,
        pr: 1,
        cursor: 'pointer',
        userSelect: 'none',
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: '0.05em',
        textTransform: 'uppercase',
        color: 'text.secondary',
        bgcolor: t.palette.hlg.sidebar,
        outlineOffset: -1,
        outline: active && listFocused ? `1px solid ${t.palette.primary.main}` : 'none',
        backgroundImage: active ? `linear-gradient(${alpha(t.palette.primary.main, 0.12)}, ${alpha(t.palette.primary.main, 0.12)})` : 'none',
        '&:hover': { color: 'text.primary' },
      })}
    >
      <ChevronRight aria-hidden sx={{ fontSize: 16, transform: expanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.1s' }} />
      {recent ? (
        <HistoryRounded aria-hidden sx={{ fontSize: 13 }} />
      ) : (
        <Box aria-hidden sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: color ? readableTint(color, theme.palette.mode) : 'text.secondary', flexShrink: 0 }} />
      )}
      <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'text.primary' }}>
        {label}
      </Box>
      <Box component="span" sx={{ fontWeight: 500, letterSpacing: 0 }}>
        {count}
      </Box>
    </Box>
  );
}

export const HeaderRow = memo(HeaderRowImpl);
