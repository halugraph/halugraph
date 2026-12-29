/**
 * Quick-add popup (spec §7.3): opens at the pointer (double-click, Space/Tab, a wire dropped on empty
 * canvas, the context menu or the toolbar). Fuzzy search over type name, description and category,
 * category chips, keyboard navigation (↑ ↓ PgUp PgDn Home End, Enter, Esc). Picking `subgraph` asks
 * for the graph to call first (Backspace on an empty search goes back). *(maps)* Only what fits is offered: a map
 * holds ideas and calls maps, any other graph calls graphs that are not maps.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Box, Chip, InputBase, Popover, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import ArrowBack from '@mui/icons-material/ArrowBack';
import SearchIcon from '@mui/icons-material/Search';
import { fuzzyFilter } from '../../commands/fuzzy';
import { nodeTypeIcon } from '../../components/NodeTypeIcon';
import { HighlightedText } from '../../components/Picker';
import { SUBGRAPH_TYPE, isMap, type PortRef } from '../../../shared';
import { graphIsMap } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { monoFont } from '../../theme';
import { readableTextColor } from './colors';
import { buildQuickAddItems, filterQuickAdd, quickAddCategories, type QuickAddItem } from './quickAddModel';
import { useGraphEditor } from './editorContext';
import { useTouch } from './touch';

export interface QuickAddRequest {
  /** Client (viewport) coordinates of the popup. */
  anchor: { x: number; y: number };
  /** Wire to connect the new node to. */
  wire?: PortRef | null;
  /** Start in the graph picker (e.g. a `subgraph` type dropped from the library). */
  subgraphOnly?: boolean;
}

export interface QuickAddPick {
  type: string;
  subgraph?: string;
}

export interface QuickAddProps {
  graph: string;
  request: QuickAddRequest | null;
  onPick(pick: QuickAddPick): void;
  onClose(): void;
}

const LIST_MAX = 300;

function portSummary(item: QuickAddItem): string {
  const names = (ports: { name: string }[] | undefined) => (ports ?? []).map((p) => p.name || '·').join(', ');
  const ins = names(item.def?.inputs);
  const outs = names(item.def?.outputs);
  return [ins && `in: ${ins}`, outs && `out: ${outs}`].filter(Boolean).join('  ·  ');
}

/** The quick-add popup (open while `request` is set). */
export function QuickAdd({ graph, request, onPick, onClose }: QuickAddProps) {
  const open = request !== null;
  const nodeTypes = useStore((s) => s.nodeTypes);
  // the names only (a primitive): a doc edit — every drag frame — must not re-render the closed popup
  const touch = useTouch(useGraphEditor().ui);
  const inMap = useStore((s) => graphIsMap(s, graph));
  const graphKey = useStore((s) =>
    Object.keys(s.graphs)
      .filter((g) => isMap(s.graphs[g].doc) === inMap)
      .join('\n'),
  );
  const items = useMemo(() => buildQuickAddItems(nodeTypes, inMap), [nodeTypes, inMap]);
  const categories = useMemo(() => quickAddCategories(items), [items]);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [step, setStep] = useState<'type' | 'graph'>('type');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (i: number) => `${baseId}-opt-${i}`;
  const wireSide = request?.wire?.side ?? null;

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setCategory(null);
    setStep(request?.subgraphOnly ? 'graph' : 'type');
    setActive(0);
  }, [open, request]);

  const typeResults = useMemo(() => filterQuickAdd(items, query, { category, wireSide }).slice(0, LIST_MAX), [items, query, category, wireSide]);
  const graphNames = useMemo(() => (graphKey ? graphKey.split('\n') : []).filter((g) => g !== graph).sort(), [graphKey, graph]);
  const graphResults = useMemo(() => fuzzyFilter(graphNames, query, (g) => g, LIST_MAX), [graphNames, query]);
  const count = step === 'type' ? typeResults.length : graphResults.length;
  const current = count === 0 ? -1 : Math.min(active, count - 1);

  useEffect(() => setActive(0), [query, category, step]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${current}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [current]);

  const pickType = (item: QuickAddItem) => {
    if (item.type === SUBGRAPH_TYPE) {
      setStep('graph');
      setQuery('');
      inputRef.current?.focus();
      return;
    }
    onPick({ type: item.type });
  };
  const pickCurrent = () => {
    if (current < 0) return;
    if (step === 'type') pickType(typeResults[current].item);
    else onPick({ type: SUBGRAPH_TYPE, subgraph: graphResults[current].item });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const n = count;
    const go = (i: number) => {
      e.preventDefault();
      setActive(n ? Math.max(0, Math.min(n - 1, i)) : 0);
    };
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActive(n ? (current + 1) % n : 0);
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActive(n ? (current - 1 + n) % n : 0);
        break;
      case 'PageDown':
        go(current + 8);
        break;
      case 'PageUp':
        go(current - 8);
        break;
      case 'Home':
        if (e.ctrlKey) go(0);
        break;
      case 'End':
        if (e.ctrlKey) go(n - 1);
        break;
      case 'Enter':
        e.preventDefault();
        pickCurrent();
        break;
      case 'Backspace':
        if (step === 'graph' && query === '' && !request?.subgraphOnly) {
          e.preventDefault();
          setStep('type');
        }
        break;
      case 'Tab':
        e.preventDefault(); // stay in the popup (Esc closes)
        break;
    }
  };

  const activeItem = step === 'type' && current >= 0 ? typeResults[current].item : null;
  const label = step === 'type' ? 'Add node' : 'Pick the graph to call';

  return (
    <Popover
      open={open}
      onClose={onClose}
      anchorReference="anchorPosition"
      anchorPosition={request ? { left: request.anchor.x, top: request.anchor.y } : { left: 0, top: 0 }}
      // a wire pulled out of an input gets its new node on the left: open leftwards, keeping the port in view
      transformOrigin={{ vertical: 'top', horizontal: wireSide === 'input' ? 'right' : 'left' }}
      transitionDuration={{ enter: 90, exit: 50 }}
      slotProps={{
        paper: {
          sx: { width: 440, maxWidth: 'calc(100vw - 24px)', overflow: 'hidden', border: (t) => `1px solid ${t.palette.hlg.widgetBorder}` },
        },
      }}
    >
      <Box role="dialog" aria-label={label} data-testid="quick-add" sx={{ display: 'flex', flexDirection: 'column', maxHeight: 'inherit' }}>
      <Box sx={{ p: 0.75, display: 'flex', alignItems: 'center', gap: 0.75 }}>
        {step === 'graph' && !request?.subgraphOnly && (
          <Box
            component="button"
            type="button"
            aria-label="Back to node types"
            onClick={() => setStep('type')}
            sx={{ display: 'flex', border: 0, bgcolor: 'transparent', color: 'text.secondary', cursor: 'pointer', p: touch ? 1.75 : 0.25, borderRadius: 0.5, '&:hover': { color: 'text.primary' } }}
          >
            <ArrowBack sx={{ fontSize: 16 }} />
          </Box>
        )}
        <InputBase
          inputRef={inputRef}
          autoFocus
          fullWidth
          value={query}
          placeholder={step === 'type' ? (wireSide ? 'Add a node for this wire…' : 'Add node…  (type to search)') : 'Graph to call…'}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          startAdornment={<SearchIcon sx={{ fontSize: 16, color: 'text.secondary', mr: 0.75 }} />}
          inputProps={{
            'aria-label': label,
            role: 'combobox',
            'aria-expanded': true,
            'aria-controls': listId,
            'aria-autocomplete': 'list',
            ...(current >= 0 ? { 'aria-activedescendant': optionId(current) } : {}),
          }}
          sx={(t) => ({ px: 1, py: 0.25, fontSize: touch ? 16 : 13, minHeight: touch ? 44 : undefined, borderRadius: 0.5, bgcolor: t.palette.hlg.input, border: `1px solid ${t.palette.primary.main}` })}
        />
      </Box>
      {step === 'type' && (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, px: 0.75, pb: 0.75, flex: 'none', '& .MuiChip-root': touch ? { height: 44, borderRadius: 22, fontSize: 14 } : { height: 22, fontSize: 12 }, ...(touch ? { flexWrap: 'nowrap', overflowX: 'auto' } : {}) }} role="toolbar" aria-label="Categories">
          <Chip label="All" size="small" clickable color={category === null ? 'primary' : 'default'} variant={category === null ? 'filled' : 'outlined'} onClick={() => setCategory(null)} />
          {categories.map((c) => (
            <Chip
              key={c}
              label={c}
              size="small"
              clickable
              color={category === c ? 'primary' : 'default'}
              variant={category === c ? 'filled' : 'outlined'}
              onClick={() => {
                setCategory(category === c ? null : c);
                inputRef.current?.focus();
              }}
            />
          ))}
        </Box>
      )}
      <Box ref={listRef} id={listId} role="listbox" aria-label={label} sx={{ maxHeight: 300, overflowY: 'auto', pb: 0.5, borderTop: (t) => `1px solid ${t.palette.hlg.border}`, pt: 0.5 }}>
        {count === 0 && (
          <Typography variant="body2" sx={{ px: 1.5, py: 1, color: 'text.secondary' }}>
            {step === 'type' ? 'No node types match.' : graphNames.length === 0 ? (inMap ? 'There is no other map yet: select ideas and extract them (Ctrl+G) to make one.' : 'There is no other graph yet — create one first (File → New graph).') : 'No graphs match.'}
          </Typography>
        )}
        {step === 'type' &&
          typeResults.map((r, i) => {
            const Icon = nodeTypeIcon(r.item.type, r.item.def);
            return (
              <Box
                key={r.item.type}
                id={optionId(i)}
                role="option"
                aria-selected={i === current}
                data-index={i}
                data-type={r.item.type}
                onMouseMove={() => i !== current && setActive(i)}
                onClick={() => pickType(r.item)}
                sx={(t) => ({
                  display: 'flex',
                  alignItems: 'center',
                  gap: 1,
                  mx: 0.5,
                  px: 0.75,
                  height: touch ? 44 : 28,
                  borderRadius: 0.5,
                  cursor: 'pointer',
                  fontSize: 13,
                  bgcolor: i === current ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.35 : 0.15) : 'transparent',
                })}
              >
                <Box sx={{ width: 20, height: 20, borderRadius: '5px', bgcolor: r.item.color, color: readableTextColor(r.item.color), display: 'grid', placeItems: 'center', flex: 'none', '& svg': { fontSize: 14 } }}>
                  <Icon />
                </Box>
                <Box sx={{ fontFamily: monoFont, fontSize: 12.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  <HighlightedText text={r.item.type} indices={r.indices} />
                </Box>
                <Box sx={{ flex: 1 }} />
                <Typography variant="caption" sx={{ color: 'text.secondary', whiteSpace: 'nowrap' }}>
                  {r.item.category}
                </Typography>
              </Box>
            );
          })}
        {step === 'graph' &&
          graphResults.map((r, i) => (
            <Box
              key={r.item}
              id={optionId(i)}
              role="option"
              aria-selected={i === current}
              data-index={i}
              onMouseMove={() => i !== current && setActive(i)}
              onClick={() => onPick({ type: SUBGRAPH_TYPE, subgraph: r.item })}
              sx={(t) => ({
                display: 'flex',
                alignItems: 'center',
                gap: 1,
                mx: 0.5,
                px: 0.75,
                height: touch ? 44 : 28,
                borderRadius: 0.5,
                cursor: 'pointer',
                fontFamily: monoFont,
                fontSize: 12.5,
                bgcolor: i === current ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.35 : 0.15) : 'transparent',
              })}
            >
              <AccountTreeOutlined sx={{ fontSize: 16, color: 'text.secondary' }} />
              <HighlightedText text={r.item} indices={r.indices} />
            </Box>
          ))}
      </Box>
      {activeItem && (
        <Box sx={(t) => ({ px: 1.5, py: 1, borderTop: `1px solid ${t.palette.hlg.border}`, bgcolor: t.palette.hlg.sidebar, minHeight: 52 })} aria-live="polite">
          <Typography variant="body2" sx={{ color: 'text.primary', lineHeight: 1.45 }}>
            {activeItem.description || 'No description.'}
          </Typography>
          {portSummary(activeItem) && (
            <Typography variant="caption" sx={{ color: 'text.secondary', fontFamily: monoFont, display: 'block', mt: 0.25, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {portSummary(activeItem)}
            </Typography>
          )}
        </Box>
      )}
      </Box>
    </Popover>
  );
}
