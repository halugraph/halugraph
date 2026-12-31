/**
 * Documentation viewer (`docs:<page>` editor tabs, spec §7.5): the user guide from docs/user/*.md
 * (bundled at build time, see panels/docs/content.ts) plus a generated "Node reference" built from the
 * project's node types.
 *
 * Left: search box + page list (or search results). Center: the page, with heading anchors and
 * links that stay inside the panel (`page.md#anchor`, `docs:page`), open node types (`node:<type>`)
 * or graphs (`graph:<name>`). Back / forward (Alt+←/→) keep the scroll position; "On this page"
 * outline on wide panels; previous / next page at the bottom.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Box, IconButton, InputAdornment, InputBase, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseIcon from '@mui/icons-material/Close';
import MenuBookOutlined from '@mui/icons-material/MenuBookOutlined';
import MenuOpenIcon from '@mui/icons-material/MenuOpen';
import SearchIcon from '@mui/icons-material/Search';
import ViewListOutlined from '@mui/icons-material/ViewListOutlined';
import type { NodeTypeDef } from '../../shared/types';
import { isTextInputTarget } from '../commands/keybindings';
import { IS_MAC, matchKeybinding, parseKeybinding } from '../commands/registry';
import { useFocusOnActivate } from '../editors/nodetype/useFocusOnActivate';
import { editorId } from '../layout/panelIds';
import { onUiEvent } from '../state/events';
import { parseAttoTab } from '../state/attoNames';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { getDockApi, takePendingDocsAnchor, workbench } from '../state/workbench';
import { DOC_PAGES } from './docs/content';
import { guideNote } from './docs/siteGuide';
import { BRAND } from '../brand';
import { DocMarkdown } from './docs/DocMarkdown';
import { NodeReference } from './docs/NodeReference';
import { NODE_REFERENCE_TITLE, nodeReferenceIndex } from './docs/nodeReferenceModel';
import { NODE_REFERENCE_PAGE, type DocLink, type DocPage } from './docs/pages';
import { indexPage, searchDocs, type SearchHit } from './docs/search';

interface Loc {
  page: string;
  anchor?: string;
  /** Scroll position to restore (back / forward). */
  scrollTop?: number;
  /** Bumped on every navigation so re-visiting the same anchor scrolls again. */
  seq: number;
}

const FIND = parseKeybinding('Ctrl+F')!;
/** *(brands, spec §13.18)* Above every page on a site with a brand. */
const SITE_NOTE = guideNote(BRAND.names, BRAND.agents);
const NAV_WIDTH = 236;
const COMPACT_BELOW = 640;
const OUTLINE_FROM = 1180;

let seqCounter = 0;
const nextSeq = () => ++seqCounter;

function hasOwn<T>(rec: Record<string, T>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(rec, key);
}

/** Width of an element (0 until measured; jsdom never measures). */
function useWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === 'number') setWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function findById(container: HTMLElement, id: string): HTMLElement | null {
  for (const el of container.querySelectorAll<HTMLElement>('[id]')) if (el.id === id) return el;
  return null;
}

export interface DocsPanelProps {
  /** Page shown first (default "index"); also the tab identity (`docs:<page>`). */
  page?: string;
  /** The pages (default: the bundled docs/user pages) — injectable for tests. */
  pages?: readonly DocPage[];
}

/** The documentation viewer. */
export function DocsPanel({ page, pages = DOC_PAGES }: DocsPanelProps) {
  const start = page ?? 'index';
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const width = useWidth(rootRef);
  const compact = width > 0 && width < COMPACT_BELOW;
  /** Page list docked at the side (wide panels). */
  const [navOpen, setNavOpen] = useState(true);
  /** Page list shown as an overlay (narrow panels; closed by default). */
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [loc, setLoc] = useState<Loc>(() => ({ page: start, seq: nextSeq() }));
  const [back, setBack] = useState<Loc[]>([]);
  const [forward, setForward] = useState<Loc[]>([]);
  const [query, setQuery] = useState('');
  const locRef = useRef(loc);
  locRef.current = loc;
  // The page takes the keyboard when the tab opens / becomes active: Ctrl+F, Alt+←, arrows and
  // PageDown work at once (clicking into the text keeps it here too — the page is focusable).
  useFocusOnActivate(editorId('docs', start), scrollRef, rootRef);

  const nodeTypeDocs = useStore((s) => s.nodeTypes);
  const nodeTypes = useMemo<Record<string, NodeTypeDef>>(
    () => Object.fromEntries(Object.entries(nodeTypeDocs).map(([n, d]) => [n, d.doc])),
    [nodeTypeDocs],
  );

  const pageIds = useMemo(() => new Set(pages.map((p) => p.id)), [pages]);
  const pageById = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages]);
  const docsIndex = useMemo(() => pages.map(indexPage), [pages]);
  const order = useMemo(() => [...pages.map((p) => ({ id: p.id, title: p.title })), { id: NODE_REFERENCE_PAGE, title: NODE_REFERENCE_TITLE }], [pages]);

  const current = loc.page === NODE_REFERENCE_PAGE ? null : (pageById.get(loc.page) ?? null);
  const known = loc.page === NODE_REFERENCE_PAGE || current !== null;
  const title = loc.page === NODE_REFERENCE_PAGE ? NODE_REFERENCE_TITLE : (current?.title ?? 'Page not found');

  // A different page prop (the tab was re-targeted): start over there.
  useEffect(() => {
    const anchor = takePendingDocsAnchor(start);
    setLoc({ page: start, seq: nextSeq(), ...(anchor ? { anchor } : {}) });
    setBack([]);
    setForward([]);
  }, [start]);

  // Tab title follows the page.
  useEffect(() => {
    const panel = getDockApi()?.getPanel(editorId('docs', start));
    if (panel) panel.api.setTitle(loc.page === 'index' ? 'Documentation' : title);
  }, [start, loc.page, title]);

  // Scroll to the anchor / restored position after every navigation.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (loc.anchor) {
      const target = findById(el, loc.anchor);
      if (target) {
        target.scrollIntoView?.({ block: 'start' });
        target.classList.remove('hlg-flash');
        void target.offsetWidth; // restart the highlight animation
        target.classList.add('hlg-flash');
        return;
      }
    }
    el.scrollTop = loc.scrollTop ?? 0;
  }, [loc]);

  const navigate = useCallback((to: { page: string; anchor?: string }) => {
    const cur = locRef.current;
    const next: Loc = { page: to.page, seq: nextSeq(), ...(to.anchor ? { anchor: to.anchor } : {}) };
    if (to.page === cur.page) {
      setLoc(next); // same page: just scroll (no history entry)
      return;
    }
    setBack((b) => [...b, { ...cur, anchor: undefined, scrollTop: scrollRef.current?.scrollTop ?? 0 }]);
    setForward([]);
    setLoc(next);
  }, []);

  // workbench.openDocs(page) on this already open tab: show its page again (a normal navigation).
  useEffect(
    () =>
      onUiEvent('openDocs', (e) => {
        if (e.panelId !== editorId('docs', start)) return;
        takePendingDocsAnchor(start);
        navigate({ page: e.page, ...(e.anchor ? { anchor: e.anchor } : {}) });
      }),
    [start, navigate],
  );

  const here = (): Loc => ({ ...locRef.current, anchor: undefined, scrollTop: scrollRef.current?.scrollTop ?? 0 });

  const goBack = () => {
    if (back.length === 0) return;
    const prev = back[back.length - 1];
    setBack(back.slice(0, -1));
    setForward([here(), ...forward]);
    setLoc({ ...prev, seq: nextSeq() });
  };

  const goForward = () => {
    if (forward.length === 0) return;
    const [next, ...rest] = forward;
    setForward(rest);
    setBack([...back, here()]);
    setLoc({ ...next, seq: nextSeq() });
  };

  const onLink = useCallback(
    (link: Exclude<DocLink, { kind: 'external' | 'unknown' }>) => {
      switch (link.kind) {
        case 'page':
          navigate(link.anchor ? { page: link.page, anchor: link.anchor } : { page: link.page });
          break;
        case 'node':
          if (hasOwn(useStore.getState().nodeTypes, link.name)) workbench.openNodeType(link.name);
          else notify(`There is no node type "${link.name}" in this project.`, 'warning', { title: 'Documentation' });
          break;
        case 'graph':
          if (hasOwn(useStore.getState().graphs, link.name)) workbench.openGraph(link.name);
          else notify(`There is no graph "${link.name}" in this project.`, 'warning', { title: 'Documentation' });
          break;
        case 'atto': {
          const { file, fn } = parseAttoTab(link.name);
          workbench.openAtto(file, fn ?? undefined);
          break;
        }
      }
    },
    [navigate],
  );

  const hits = useMemo<SearchHit[]>(() => {
    if (!query.trim()) return [];
    return searchDocs([...docsIndex, nodeReferenceIndex(nodeTypes)], query, 80);
  }, [query, docsIndex, nodeTypes]);

  const onKeyDown = (e: KeyboardEvent) => {
    const typing = isTextInputTarget(e.target);
    if (matchKeybinding(FIND, e, IS_MAC) || (!typing && e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      e.preventDefault();
      if (compact) setOverlayOpen(true);
      else setNavOpen(true);
      setTimeout(() => searchRef.current?.focus(), 0);
      return;
    }
    if (e.key === 'Escape' && compact && overlayOpen) {
      e.preventDefault();
      setOverlayOpen(false);
      return;
    }
    if (typing || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goBack();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goForward();
    }
  };

  const idx = order.findIndex((p) => p.id === loc.page);
  const prev = idx > 0 ? order[idx - 1] : null;
  const next = idx >= 0 && idx < order.length - 1 ? order[idx + 1] : null;
  const showNav = compact ? overlayOpen : navOpen;
  const toggleNav = () => (compact ? setOverlayOpen((o) => !o) : setNavOpen((o) => !o));
  const closeOverlay = () => {
    if (compact) setOverlayOpen(false);
  };
  const outline = current && width >= OUTLINE_FROM ? current.headings.filter((h) => h.depth === 2 || h.depth === 3) : [];

  return (
    <Box
      ref={rootRef}
      data-tour={`docs:${start}`}
      onKeyDown={onKeyDown}
      sx={{ height: '100%', display: 'flex', minHeight: 0, bgcolor: 'hlg.editor', color: 'text.primary', position: 'relative' }}
    >
      {showNav && (
        <Box
          component="nav"
          aria-label="Documentation"
          sx={(t) => ({
            width: NAV_WIDTH,
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
            bgcolor: 'hlg.sidebar',
            borderRight: `1px solid ${t.palette.hlg.border}`,
            ...(compact ? { position: 'absolute', top: 34, bottom: 0, left: 0, zIndex: 3, boxShadow: '0 8px 24px rgba(0,0,0,0.35)' } : {}),
          })}
        >
          <Box sx={{ p: 1, pb: 0.75 }}>
            <SearchBox
              inputRef={searchRef}
              value={query}
              onChange={setQuery}
              onEnter={() => {
                const first = hits[0];
                if (first) navigate(first.anchor ? { page: first.page, anchor: first.anchor } : { page: first.page });
              }}
              onArrowDown={() => rootRef.current?.querySelector<HTMLElement>('[data-search-hit]')?.focus()}
            />
          </Box>
          <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto', pb: 1 }}>
            {query.trim() ? (
              <SearchResults
                hits={hits}
                query={query}
                onOpen={(h) => {
                  navigate(h.anchor ? { page: h.page, anchor: h.anchor } : { page: h.page });
                  closeOverlay();
                }}
              />
            ) : (
              <PageList
                pages={pages}
                current={loc.page}
                onOpen={(id) => {
                  navigate({ page: id });
                  closeOverlay();
                }}
              />
            )}
          </Box>
        </Box>
      )}
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <Box
          sx={(t) => ({
            display: 'flex',
            alignItems: 'center',
            gap: 0.25,
            px: 1,
            height: 34,
            flexShrink: 0,
            borderBottom: `1px solid ${t.palette.hlg.border}`,
          })}
        >
          <Tooltip title={showNav ? 'Hide page list' : 'Show page list'}>
            <IconButton aria-label={showNav ? 'Hide page list' : 'Show page list'} aria-pressed={showNav} onClick={toggleNav}>
              {showNav ? <MenuOpenIcon sx={{ fontSize: 18 }} /> : <ViewListOutlined sx={{ fontSize: 18 }} />}
            </IconButton>
          </Tooltip>
          <Tooltip title={`Back (${IS_MAC ? '⌥←' : 'Alt+←'})`}>
            <span>
              <IconButton aria-label="Back" disabled={back.length === 0} onClick={goBack}>
                <ArrowBackIcon sx={{ fontSize: 17 }} />
              </IconButton>
            </span>
          </Tooltip>
          <Tooltip title={`Forward (${IS_MAC ? '⌥→' : 'Alt+→'})`}>
            <span>
              <IconButton aria-label="Forward" disabled={forward.length === 0} onClick={goForward}>
                <ArrowForwardIcon sx={{ fontSize: 17 }} />
              </IconButton>
            </span>
          </Tooltip>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, ml: 1, minWidth: 0, color: 'text.secondary', fontSize: 12.5 }}>
            <MenuBookOutlined sx={{ fontSize: 15 }} />
            <Box
              component="button"
              type="button"
              onClick={() => navigate({ page: 'index' })}
              sx={{ all: 'unset', cursor: 'pointer', '&:hover': { color: 'text.primary' }, '&:focus-visible': { outline: '1px solid', outlineColor: 'primary.main' } }}
            >
              Documentation
            </Box>
            {loc.page !== 'index' && (
              <>
                <ChevronRightIcon sx={{ fontSize: 15 }} />
                <Box component="span" sx={{ color: 'text.primary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} data-testid="docs-current-title">
                  {title}
                </Box>
              </>
            )}
          </Box>
        </Box>
        <Box
          ref={scrollRef}
          onMouseDown={closeOverlay}
          data-testid="docs-scroll"
          role="region"
          aria-label="Documentation page"
          tabIndex={0}
          sx={(t) => ({
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            outline: 'none',
            '&:focus-visible': { boxShadow: `inset 0 0 0 1px ${t.palette.primary.main}` },
            '& .hlg-flash': { animation: 'hlgDocFlash 1.6s ease-out' },
            '@keyframes hlgDocFlash': {
              '0%': { backgroundColor: alpha(t.palette.primary.main, 0.28) },
              '100%': { backgroundColor: 'transparent' },
            },
          })}
        >
          <Box sx={{ display: 'flex', justifyContent: 'center', gap: 5, px: compact ? 2 : 5, pt: compact ? 2.5 : 3.5, pb: 6 }}>
            <Box
              component="article"
              aria-label={title}
              data-compact={compact || undefined}
              // A narrow panel gets smaller headings, so a title never breaks in the middle of a word.
              sx={{ flex: '1 1 auto', minWidth: 0, maxWidth: 800, ...(compact ? { '& .hlg-doc h1': { fontSize: 22 }, '& .hlg-doc h2': { fontSize: 17 } } : {}) }}
            >
              {SITE_NOTE !== null && known && (
                <Typography data-testid="docs-site-note" sx={{ fontSize: 12.5, lineHeight: 1.5, color: 'text.secondary', mb: 1.5 }}>
                  {SITE_NOTE}
                </Typography>
              )}
              {loc.page === NODE_REFERENCE_PAGE ? (
                <NodeReference nodeTypes={nodeTypes} onOpenType={(n) => workbench.openNodeType(n)} onAnchor={(a) => navigate({ page: NODE_REFERENCE_PAGE, anchor: a })} />
              ) : current ? (
                <DocMarkdown page={current} pageIds={pageIds} onLink={onLink} />
              ) : (
                <NotFound page={loc.page} onHome={() => navigate({ page: 'index' })} />
              )}
              {known && (prev || next) && (
                <Box component="nav" aria-label="Previous and next page" sx={{ display: 'flex', gap: 2, mt: 6 }}>
                  {prev ? <PrevNext dir="prev" title={prev.title} onClick={() => navigate({ page: prev.id })} /> : <Box sx={{ flex: 1 }} />}
                  {next ? <PrevNext dir="next" title={next.title} onClick={() => navigate({ page: next.id })} /> : <Box sx={{ flex: 1 }} />}
                </Box>
              )}
            </Box>
            {outline.length > 1 && <Outline headings={outline} onJump={(id) => navigate({ page: loc.page, anchor: id })} />}
          </Box>
        </Box>
      </Box>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function SearchBox(props: { inputRef: RefObject<HTMLInputElement | null>; value: string; onChange(v: string): void; onEnter(): void; onArrowDown(): void }) {
  const { inputRef, value, onChange, onEnter, onArrowDown } = props;
  return (
    <InputBase
      inputRef={inputRef}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Search docs"
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onEnter();
        } else if (e.key === 'Escape' && value) {
          e.preventDefault();
          e.stopPropagation();
          onChange('');
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          onArrowDown();
        }
      }}
      inputProps={{ 'aria-label': 'Search documentation', spellCheck: false }}
      startAdornment={
        <InputAdornment position="start" sx={{ ml: 0.75, mr: 0.25 }}>
          <SearchIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
        </InputAdornment>
      }
      endAdornment={
        value ? (
          <InputAdornment position="end" sx={{ mr: 0.25 }}>
            <IconButton aria-label="Clear search" onClick={() => onChange('')} sx={{ p: 0.25 }}>
              <CloseIcon sx={{ fontSize: 14 }} />
            </IconButton>
          </InputAdornment>
        ) : undefined
      }
      sx={(t) => ({
        width: '100%',
        fontSize: 12.5,
        bgcolor: t.palette.hlg.input,
        border: `1px solid ${t.palette.hlg.inputBorder}`,
        borderRadius: 1,
        '&.Mui-focused': { borderColor: t.palette.primary.main },
        '& input': { py: 0.6 },
      })}
    />
  );
}

function navItemSx(active: boolean) {
  return (t: import('@mui/material').Theme) => ({
    all: 'unset' as const,
    boxSizing: 'border-box' as const,
    display: 'block',
    width: '100%',
    cursor: 'pointer',
    px: 1.5,
    py: 0.55,
    fontSize: 12.5,
    lineHeight: 1.45,
    borderLeft: `2px solid ${active ? t.palette.primary.main : 'transparent'}`,
    color: active ? t.palette.text.primary : t.palette.text.secondary,
    fontWeight: active ? 600 : 400,
    bgcolor: active ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.14 : 0.08) : 'transparent',
    '&:hover': { bgcolor: active ? undefined : t.palette.hlg.hover, color: t.palette.text.primary },
    '&:focus-visible': { outline: `1px solid ${t.palette.primary.main}`, outlineOffset: -1 },
  });
}

function PageList({ pages, current, onOpen }: { pages: readonly DocPage[]; current: string; onOpen(id: string): void }) {
  const group = (label: string, items: Array<{ id: string; title: string }>) => (
    <Box component="li" sx={{ listStyle: 'none' }}>
      <Typography variant="overline" color="text.secondary" component="div" sx={{ px: 1.5, pt: 1, pb: 0.25, fontSize: 10.5 }}>
        {label}
      </Typography>
      <Box component="ul" sx={{ m: 0, p: 0 }}>
        {items.map((p) => (
          <Box component="li" key={p.id} sx={{ listStyle: 'none' }}>
            <Box
              component="button"
              type="button"
              aria-current={p.id === current ? 'page' : undefined}
              onClick={() => onOpen(p.id)}
              sx={navItemSx(p.id === current)}
            >
              {p.title}
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
  return (
    <Box component="ul" aria-label="Pages" sx={{ m: 0, p: 0 }}>
      {group('Guide', pages.map((p) => ({ id: p.id, title: p.title })))}
      {group('Reference', [{ id: NODE_REFERENCE_PAGE, title: NODE_REFERENCE_TITLE }])}
    </Box>
  );
}

function Highlighted({ text, ranges }: { text: string; ranges: Array<[number, number]> }) {
  const parts: React.ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([a, b], i) => {
    if (a < pos) return;
    if (a > pos) parts.push(text.slice(pos, a));
    parts.push(
      <Box component="mark" key={i} sx={(t) => ({ bgcolor: alpha(t.palette.warning.main, 0.35), color: 'inherit', borderRadius: 0.25, px: 0.1 })}>
        {text.slice(a, b)}
      </Box>,
    );
    pos = b;
  });
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

function SearchResults({ hits, query, onOpen }: { hits: SearchHit[]; query: string; onOpen(h: SearchHit): void }) {
  const move = (e: KeyboardEvent<HTMLElement>, dir: 1 | -1) => {
    const all = [...(e.currentTarget.closest('ul')?.querySelectorAll<HTMLElement>('[data-search-hit]') ?? [])];
    const i = all.indexOf(e.currentTarget);
    const target = all[i + dir];
    if (target) {
      e.preventDefault();
      target.focus();
    }
  };
  return (
    <Box>
      <Typography role="status" variant="caption" color="text.secondary" component="div" sx={{ px: 1.5, py: 0.5 }}>
        {hits.length === 0 ? `No results for “${query.trim()}”` : hits.length === 1 ? '1 result' : `${hits.length} results`}
      </Typography>
      <Box component="ul" aria-label="Search results" sx={{ m: 0, p: 0 }}>
        {hits.map((h, i) => (
          <Box component="li" key={`${h.page}#${h.anchor ?? ''}#${i}`} sx={{ listStyle: 'none' }}>
            <Box
              component="button"
              type="button"
              data-search-hit
              onClick={() => onOpen(h)}
              onKeyDown={(e: KeyboardEvent<HTMLElement>) => {
                if (e.key === 'ArrowDown') move(e, 1);
                else if (e.key === 'ArrowUp') move(e, -1);
              }}
              sx={(t) => ({ ...navItemSx(false)(t), py: 0.75 })}
            >
              <Box sx={{ fontSize: 12.5, color: 'text.primary', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.heading}</Box>
              {h.heading !== h.title && (
                <Box sx={{ fontSize: 11, color: 'text.secondary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.title}</Box>
              )}
              <Box
                sx={{
                  fontSize: 11.5,
                  color: 'text.secondary',
                  mt: 0.25,
                  display: '-webkit-box',
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                <Highlighted text={h.snippet} ranges={h.matches} />
              </Box>
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function Outline({ headings, onJump }: { headings: Array<{ id: string; text: string; depth: number }>; onJump(id: string): void }) {
  return (
    <Box component="nav" aria-label="On this page" sx={{ width: 210, flexShrink: 0, position: 'sticky', top: 0, alignSelf: 'flex-start', pt: 0.5 }}>
      <Typography variant="overline" color="text.secondary" component="div" sx={{ fontSize: 10.5, mb: 0.5 }}>
        On this page
      </Typography>
      <Box component="ul" sx={(t) => ({ m: 0, p: 0, borderLeft: `1px solid ${t.palette.hlg.border}` })}>
        {headings.map((h) => (
          <Box component="li" key={h.id} sx={{ listStyle: 'none' }}>
            <Box
              component="button"
              type="button"
              onClick={() => onJump(h.id)}
              sx={{
                all: 'unset',
                cursor: 'pointer',
                display: 'block',
                fontSize: 12,
                lineHeight: 1.45,
                py: 0.4,
                pl: h.depth === 3 ? 2.5 : 1.25,
                color: 'text.secondary',
                '&:hover': { color: 'text.primary' },
                '&:focus-visible': { outline: '1px solid', outlineColor: 'primary.main' },
              }}
            >
              {h.text}
            </Box>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function PrevNext({ dir, title, onClick }: { dir: 'prev' | 'next'; title: string; onClick(): void }) {
  return (
    <Box
      component="button"
      type="button"
      onClick={onClick}
      aria-label={`${dir === 'prev' ? 'Previous' : 'Next'}: ${title}`}
      sx={(t) => ({
        all: 'unset',
        boxSizing: 'border-box',
        cursor: 'pointer',
        flex: 1,
        border: `1px solid ${t.palette.hlg.border}`,
        borderRadius: 1.5,
        px: 2,
        py: 1.25,
        textAlign: dir === 'prev' ? 'left' : 'right',
        transition: 'border-color 0.12s',
        '&:hover': { borderColor: t.palette.primary.main },
        '&:focus-visible': { outline: `2px solid ${t.palette.primary.main}` },
      })}
    >
      <Box sx={{ fontSize: 11, color: 'text.secondary', display: 'flex', alignItems: 'center', gap: 0.25, justifyContent: dir === 'prev' ? 'flex-start' : 'flex-end' }}>
        {dir === 'prev' && <ChevronLeftIcon sx={{ fontSize: 15 }} />}
        {dir === 'prev' ? 'Previous' : 'Next'}
        {dir === 'next' && <ChevronRightIcon sx={{ fontSize: 15 }} />}
      </Box>
      <Box sx={{ fontSize: 14, fontWeight: 600, color: 'primary.main', mt: 0.25 }}>{title}</Box>
    </Box>
  );
}

function NotFound({ page, onHome }: { page: string; onHome(): void }) {
  return (
    <Box sx={{ py: 6, textAlign: 'center', color: 'text.secondary' }}>
      <MenuBookOutlined sx={{ fontSize: 40, color: 'text.disabled' }} />
      <Typography variant="h6" component="h1" sx={{ mt: 1, color: 'text.primary' }}>
        Page not found
      </Typography>
      <Typography variant="body2" sx={{ mt: 0.5 }}>
        There is no documentation page “{page}”.
      </Typography>
      <Box
        component="button"
        type="button"
        onClick={onHome}
        sx={{ all: 'unset', cursor: 'pointer', color: 'primary.main', mt: 2, display: 'inline-block', fontSize: 13, '&:hover': { textDecoration: 'underline' } }}
      >
        Go to the documentation home
      </Box>
    </Box>
  );
}
