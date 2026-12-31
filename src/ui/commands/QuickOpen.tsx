/**
 * Quick open (Ctrl+P): jump to a graph, an atto program, a function of the programs that are open, or a node type by fuzzy name. Typing ">" switches to the
 * command palette (like VS Code).
 */
import { useEffect, useMemo, useState } from 'react';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import FunctionsOutlined from '@mui/icons-material/FunctionsOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import ExtensionOutlined from '@mui/icons-material/ExtensionOutlined';
import { Picker, type PickerItem } from '../components/Picker';
import { openAttoProgram } from '../editors/atto/attoPath';
import { useAtto } from '../state/atto';
import { attoTitle } from '../state/attoNames';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { fuzzyFilter } from './fuzzy';

interface Entry {
  kind: 'graph' | 'node' | 'atto' | 'fn';
  name: string;
  /** `fn`: its program and key. */
  at?: [file: string, key: string];
  detail: string;
}

export function QuickOpen() {
  const open = useUi((s) => s.overlay === 'quickOpen');
  const initialQuery = useUi((s) => s.overlayQuery);
  const openOverlay = useUi((s) => s.openOverlay);
  const close = useUi((s) => s.closeOverlay);
  const graphs = useStore((s) => s.graphs);
  const nodeTypes = useStore((s) => s.nodeTypes);
  const programs = useStore((s) => s.atto?.files);
  const docs = useAtto((s) => s.docs);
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
    const a = (programs ?? []).map((f) => ({ kind: 'atto' as const, name: f.name, detail: f.refused ? 'atto program, not readable' : 'atto program' }));
    // only what is open has been read; a name can stand in two programs
    const f = Object.entries(open ? docs : {}).flatMap(([file, doc]) =>
      (doc.file?.shape.functions ?? []).map((x) => ({ kind: 'fn' as const, name: x.name, detail: `function in ${attoTitle(file)}, line ${x.line}`, at: [file, x.key] as [string, string] })),
    );
    return [...g, ...a, ...f, ...n];
  }, [graphs, nodeTypes, programs, main, docs, open]);

  const items = useMemo<PickerItem[]>(
    () =>
      open
        ? fuzzyFilter(entries, query, (e) => e.name, 200).map(({ item, indices }) => ({
            id: item.at ? `fn:${JSON.stringify(item.at)}` : `${item.kind}:${item.name}`,
            text: item.name,
            indices,
            detail: item.detail,
            icon: item.kind === 'graph' ? <HubOutlined /> : item.kind === 'atto' ? <AccountTreeOutlined /> : item.kind === 'fn' ? <FunctionsOutlined /> : <ExtensionOutlined />,
          }))
        : [],
    [open, entries, query],
  );

  const what = programs?.length ? 'graph, program or node type' : 'graph or node type';

  return (
    <Picker
      open={open}
      label={`Go to ${what}`}
      placeholder={`Go to ${what}… (type > for commands)`}
      query={query}
      onQueryChange={setQuery}
      items={items}
      emptyText={entries.length ? `No matching ${programs?.length ? 'graphs, programs, functions of open programs' : 'graphs'} or node types` : 'The project has no graphs or node types yet'}
      onClose={close}
      onPick={(item) => {
        const i = item.id.indexOf(':');
        const kind = item.id.slice(0, i);
        const name = item.id.slice(i + 1);
        if (kind === 'graph') workbench.openGraph(name);
        else if (kind === 'atto') workbench.openAtto(name);
        else if (kind === 'fn') {
          const [file, key] = JSON.parse(name) as [string, string];
          openAttoProgram(file, [key]);
        }
        else workbench.openNodeType(name);
      }}
    />
  );
}
