/**
 * Wiring by two taps (spec §7.3 *By touch*), because a port is a few pixels wide at a readable zoom: one of the node's
 * ports, then a port of the other side. A tap on a wired one takes the wire away. Every tap is one undo step.
 */
import { useMemo, useState } from 'react';
import { Box, ButtonBase, InputBase } from '@mui/material';
import AddRounded from '@mui/icons-material/AddRounded';
import CheckRounded from '@mui/icons-material/CheckRounded';
import SearchRounded from '@mui/icons-material/SearchRounded';
import { alpha } from '@mui/material/styles';
import type { StoreApi } from 'zustand/vanilla';
import { acceptsCustomPorts, type PortRef, type Side } from '../../../shared';
import { addCustomPort } from '../../state/customPorts';
import { useStore } from '../../state/store';
import { monoFont } from '../../theme';
import { connectPorts, deleteEdges, dropOnPlus, select } from './actions';
import { connectTargets, firstPort, oppositeSide, portName, wireCount, type TargetPort } from './connectModel';
import { nodeIndex } from './convert';
import type { EditorUiState } from './editorContext';

const SIDES: readonly Side[] = ['output', 'input'];
const sidesTitle = { output: 'Outputs', input: 'Inputs' } as const;
const focusRing = { '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 } } as const;

function Heading({ children }: { children: string }) {
  return (
    <Box component="h3" sx={{ m: 0, px: 2, pt: 1.5, pb: 0.75, fontSize: 12, fontWeight: 700, letterSpacing: '.05em', textTransform: 'uppercase', color: 'text.secondary' }}>
      {children}
    </Box>
  );
}

export function ConnectSheet({ graph, ui, nodeId, initial }: { graph: string; ui: StoreApi<EditorUiState>; nodeId: string; initial: PortRef | null }) {
  const doc = useStore((s) => s.graphs[graph]?.doc);
  const node = doc ? nodeIndex(doc).get(nodeId) : undefined;
  const [picked, setPicked] = useState<PortRef | null>(initial);
  const [query, setQuery] = useState('');
  const valid = picked && node && (picked.side === 'input' ? node.inputs : node.outputs)[picked.index] ? picked : null;
  const from = valid ?? (node ? firstPort(node) : null);
  const [side, index] = [from?.side, from?.index];
  const targets = useMemo(() => (doc && side !== undefined && index !== undefined ? connectTargets(doc, { node: nodeId, side, index }, query) : []), [doc, nodeId, side, index, query]);
  if (!doc || !node) return null;

  const toggle = (target: string, port: TargetPort) => {
    if (!from) return;
    if (port.wire !== null) deleteEdges(graph, [port.wire]);
    else {
      const [near, far] = [{ node: from.node, index: from.index }, { node: target, index: port.index }];
      if (from.side === 'output') connectPorts(graph, near, far);
      else connectPorts(graph, far, near);
    }
  };
  const wireToNew = (target: string) => {
    if (!from) return;
    dropOnPlus(graph, ui, target, oppositeSide(from.side), { kind: 'connect', peer: { node: from.node, index: from.index } });
    select(graph, [nodeId]);
  };
  const addOwn = (of: Side) => {
    const ref = addCustomPort(graph, nodeId, of);
    if (ref) setPicked(ref);
  };

  const rowSx = { width: '100%', minHeight: 44, justifyContent: 'flex-start', gap: 1, pl: 4, pr: 2, fontSize: 15, textAlign: 'left', '&:active': { bgcolor: 'hlg.hover' }, ...focusRing } as const;
  return (
    <Box data-testid="connect-sheet" sx={{ height: '100%', overflowY: 'auto', overscrollBehavior: 'contain', pb: 2, '& button': { fontFamily: (t) => t.typography.fontFamily } }}>
      <Heading>From</Heading>
      {SIDES.map((of) => {
        const ports = of === 'input' ? node.inputs : node.outputs;
        const canAdd = acceptsCustomPorts(node.type, doc);
        if (!ports.length && !canAdd) return null;
        return (
          <Box key={of} role="group" aria-label={sidesTitle[of]} sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, px: 2, pb: 1 }}>
            <Box component="span" aria-hidden sx={{ width: 56, fontSize: 13, color: 'text.secondary' }}>
              {sidesTitle[of]}
            </Box>
            {ports.map((p, i) => {
              const on = from?.side === of && from.index === i;
              const wires = wireCount(doc, { node: nodeId, side: of, index: i });
              const name = portName(p.name, of, i);
              return (
                <ButtonBase
                  key={i}
                  aria-pressed={on}
                  aria-label={wires ? `${name}, ${wires} wire${wires === 1 ? '' : 's'}` : name}
                  onClick={() => setPicked({ node: nodeId, side: of, index: i })}
                  sx={(t) => ({
                    minHeight: 44,
                    minWidth: 44,
                    maxWidth: '100%',
                    px: 1.75,
                    gap: 0.75,
                    borderRadius: 22,
                    fontSize: 15,
                    fontWeight: on ? 600 : 400,
                    border: `1.5px solid ${on ? t.palette.primary.main : t.palette.hlg.widgetBorder}`,
                    bgcolor: on ? alpha(t.palette.primary.main, 0.18) : 'transparent',
                    ...focusRing,
                  })}
                >
                  <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {name}
                  </Box>
                  {wires > 0 && (
                    <Box component="span" sx={{ fontSize: 13, color: 'text.secondary' }}>
                      {wires}
                    </Box>
                  )}
                </ButtonBase>
              );
            })}
            {canAdd && (
              <ButtonBase aria-label={`New ${of}`} onClick={() => addOwn(of)} sx={{ width: 44, height: 44, borderRadius: 22, color: 'text.secondary', ...focusRing }}>
                <AddRounded />
              </ButtonBase>
            )}
          </Box>
        );
      })}
      {from && (
        <>
          <Heading>{from.side === 'output' ? 'To' : 'Comes from'}</Heading>
          <Box sx={(t) => ({ mx: 2, mb: 0.5, px: 1.5, minHeight: 44, display: 'flex', alignItems: 'center', gap: 1, borderRadius: 1.5, bgcolor: t.palette.hlg.input, border: `1px solid ${t.palette.hlg.widgetBorder}` })}>
            <SearchRounded sx={{ fontSize: 20, color: 'text.secondary' }} />
            <InputBase fullWidth value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search nodes and ports" inputProps={{ 'aria-label': 'Search nodes and ports', type: 'search', enterKeyHint: 'search', autoCapitalize: 'none' }} />
          </Box>
          {targets.length === 0 && <Box sx={{ px: 2, py: 1.5, color: 'text.secondary', fontSize: 15 }}>{query.trim() ? 'Nothing matches.' : 'No other node has a port for this wire yet.'}</Box>}
          {targets.map((t) => (
            <Box key={t.node} role="group" aria-label={t.self ? `${t.title} (this node)` : t.title}>
              <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, px: 2, pt: 1, whiteSpace: 'nowrap', overflow: 'hidden' }}>
                <Box component="span" sx={{ fontSize: 15, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t.title}
                </Box>
                <Box component="span" sx={{ fontSize: 12, color: 'text.secondary', fontFamily: monoFont, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t.self ? 'this node' : t.type}
                </Box>
              </Box>
              {t.ports.map((p) => (
                <ButtonBase key={p.index} aria-pressed={p.wire !== null} onClick={() => toggle(t.node, p)} sx={rowSx}>
                  <Box component="span" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {p.name}
                  </Box>
                  {p.wire !== null && <CheckRounded sx={{ color: 'primary.main' }} />}
                </ButtonBase>
              ))}
              {t.canAdd && (
                <ButtonBase onClick={() => wireToNew(t.node)} aria-label={`New ${oppositeSide(from.side)} on ${t.title}`} sx={{ ...rowSx, color: 'text.secondary' }}>
                  <AddRounded sx={{ fontSize: 20, ml: -0.25 }} />
                  New {oppositeSide(from.side)}
                </ButtonBase>
              )}
            </Box>
          ))}
        </>
      )}
    </Box>
  );
}
