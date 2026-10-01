/**
 * Quick open (Ctrl+P): jump to a graph or node type by fuzzy name. Typing ">" switches to the
 * command palette (like VS Code).
 */
import { useEffect, useMemo, useState } from 'react';
import HubOutlined from '@mui/icons-material/HubOutlined';
import ExtensionOutlined from '@mui/icons-material/ExtensionOutlined';
import { Picker, type PickerItem } from '../components/Picker';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { fuzzyFilter } from './fuzzy';

interface Entry {
  kind: 'graph' | 'node';
  name: string;
  detail: string;
}

export function QuickOpen() {
  const open = useUi((s) => s.overlay === 'quickOpen');
  const initialQuery = useUi((s) => s.overlayQuery);
  const openOverlay = useUi((s) => s.openOverlay);
  const close = useUi((s) => s.closeOverlay);
  const graphs = useStore((s) => s.graphs);
  const nodeTypes = useStore((s) => s.nodeTypes);
  const main = useStore((s) => s.hlg?.main);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (open) setQuery(initialQuery);
  }, [open, initialQuery]);

  useEffect(() => {
    if (open && query.startsWith('>')) openOverlay('palette', query.slice(1));
  }, [open, query, openOverlay]);

  const entries = useMemo<Entry[]>(() => {
    const g = Object.keys(graphs)
      .sort()
      .map((name) => ({
        kind: 'graph' as const,
        name,
        detail: [name === main ? '★ main graph' : 'graph', graphs[name].dirty ? 'unsaved' : ''].filter(Boolean).join(' · '),
      }));
    const n = Object.keys(nodeTypes)
      .sort()
      .map((name) => ({
        kind: 'node' as const,
        name,
        detail: nodeTypes[name].doc.description || nodeTypes[name].doc.category || 'node type',
      }));
    return [...g, ...n];
  }, [graphs, nodeTypes, main]);

  const items = useMemo<PickerItem[]>(
    () =>
      open
        ? fuzzyFilter(entries, query, (e) => e.name, 200).map(({ item, indices }) => ({
            id: `${item.kind}:${item.name}`,
            text: item.name,
            indices,
            detail: item.detail,
            icon: item.kind === 'graph' ? <HubOutlined /> : <ExtensionOutlined />,
          }))
        : [],
    [open, entries, query],
  );

  return (
    <Picker
      open={open}
      label="Go to graph or node type"
      placeholder="Go to graph or node type… (type > for commands)"
      query={query}
      onQueryChange={setQuery}
      items={items}
      emptyText={entries.length ? 'No matching graphs or node types' : 'The project has no graphs or node types yet'}
      onClose={close}
      onPick={(item) => {
        const i = item.id.indexOf(':');
        const kind = item.id.slice(0, i);
        const name = item.id.slice(i + 1);
        if (kind === 'graph') workbench.openGraph(name);
        else workbench.openNodeType(name);
      }}
    />
  );
}
