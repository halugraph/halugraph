/**
 * Explorer panel (spec §7.5): the project's graphs and node types as two collapsible, keyboard
 * navigable trees (folders from slash names). Create, rename (F2, inline), duplicate, delete
 * (confirmed; pending until Save), move by drag & drop, set the main graph, reveal usages.
 * Folder expansion and collapsed sections are remembered per browser (explorer/prefs.ts).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box } from '@mui/material';
import { ExplorerSection, SECTION_HEADER_HEIGHT } from './explorer/ExplorerSection';
import { loadExplorerPrefs, saveExplorerPrefs, type ExplorerPrefs, type SectionKind } from './explorer/prefs';

export function Explorer() {
  const [prefs, setPrefs] = useState<ExplorerPrefs>(loadExplorerPrefs);
  useEffect(() => saveExplorerPrefs(prefs), [prefs]);

  const setExpanded = useCallback(
    (kind: SectionKind) => (update: (prev: string[]) => string[]) =>
      setPrefs((p) => {
        const next = update(p.expanded[kind]);
        return next === p.expanded[kind] ? p : { ...p, expanded: { ...p.expanded, [kind]: next } };
      }),
    [],
  );
  const setGraphExpanded = useMemo(() => setExpanded('graph'), [setExpanded]);
  const setNodeExpanded = useMemo(() => setExpanded('node'), [setExpanded]);
  const setCollapsed = (kind: SectionKind) => (collapsed: boolean) => setPrefs((p) => ({ ...p, collapsed: { ...p.collapsed, [kind]: collapsed } }));

  return (
    // Section headers are sticky: keep rows scrolled to (keyboard, reveal) below them, not under them.
    <Box data-tour="explorer" sx={{ height: '100%', overflowY: 'auto', overflowX: 'hidden', bgcolor: 'hlg.sidebar', scrollPaddingTop: `${SECTION_HEADER_HEIGHT}px` }}>
      <ExplorerSection
        kind="graph"
        expanded={prefs.expanded.graph}
        onExpandedChange={setGraphExpanded}
        collapsed={prefs.collapsed.graph}
        onCollapsedChange={setCollapsed('graph')}
      />
      <ExplorerSection
        kind="node"
        expanded={prefs.expanded.node}
        onExpandedChange={setNodeExpanded}
        collapsed={prefs.collapsed.node}
        onCollapsedChange={setCollapsed('node')}
      />
    </Box>
  );
}
