/**
 * *(graphs by default, spec §7.3)* The graph's name in the toolbar, as the last of the graphs that lead to it:
 * `main › echo › filter`. A crumb opens that graph with the calling node selected. A graph called from several places says
 * so, with a menu of them. The rules are in graphPath.ts.
 */
import { Fragment, useMemo, useState } from 'react';
import { Box, ButtonBase, Menu, MenuItem, Tooltip } from '@mui/material';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { callersOf, pathTo, useEntered, type Call } from './graphPath';

const baseName = (graph: string) => graph.slice(graph.lastIndexOf('/') + 1);
const go = (call: Call) => workbench.revealNode(call.graph, call.node);

const linkSx = {
  minWidth: 0,
  px: 0.375,
  borderRadius: 0.5,
  font: 'inherit',
  color: 'text.secondary',
  '&:hover, &:focus-visible': { color: 'text.primary', bgcolor: 'action.hover' },
} as const;
const cutSx = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;

function Places({ places }: { places: readonly Call[] }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <Tooltip title={`used in ${places.length} places`} describeChild>
        <ButtonBase
          aria-label={`used in ${places.length} places`}
          aria-haspopup="menu"
          aria-expanded={anchor !== null}
          onClick={(e) => setAnchor(e.currentTarget)}
          sx={{ ...linkSx, ml: 0.5, fontSize: 11, flex: 'none', textDecoration: 'underline dotted', textUnderlineOffset: 3, whiteSpace: 'pre', '& .words': { '@container (max-width: 759.98px)': { display: 'none' } }, '& .sign': { '@container (min-width: 760px)': { display: 'none' } } }}
        >
          <span className="words">used in </span>
          <span className="sign">×</span>
          {places.length}
          <span className="words"> places</span>
        </ButtonBase>
      </Tooltip>
      <Menu anchorEl={anchor} open={anchor !== null} onClose={() => setAnchor(null)}>
        {places.map((place) => (
          <MenuItem
            key={`${place.graph}\n${place.node}`}
            dense
            onClick={() => {
              setAnchor(null);
              go(place);
            }}
            sx={{ fontFamily: monoFont, fontSize: 12.5 }}
          >
            {place.graph} › {place.node}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

export function Breadcrumb({ graph }: { graph: string }) {
  const graphs = useStore((s) => s.graphs);
  const main = useStore((s) => s.hlg?.main);
  const entered = useEntered();
  const path = useMemo(() => pathTo(graphs, main, graph, entered), [graphs, main, graph, entered]);
  const callers = useMemo(() => callersOf(graphs, graph), [graphs, graph]);
  const base = baseName(graph);
  return (
    <Box component="nav" aria-label="Path of the graph" data-testid="graph-path" sx={{ display: 'flex', alignItems: 'center', minWidth: 0, flex: '0 1 auto' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', minWidth: 0, fontFamily: monoFont, fontSize: 12.5 }}>
        {path.map((call, i) => (
          <Fragment key={call.graph}>
            <Tooltip title={`Open ${call.graph}, at ${call.node}`} describeChild>
              {/* the farther ones give way first in a narrow editor */}
              <ButtonBase className={i < path.length - 1 ? 'graph-toolbar-extra' : undefined} onClick={() => go(call)} sx={{ ...linkSx, minWidth: '3.5ch', flex: '0 3 auto' }}>
                <Box component="span" sx={cutSx}>
                  {baseName(call.graph)}
                </Box>
              </ButtonBase>
            </Tooltip>
            <Box component="span" aria-hidden className={i < path.length - 1 ? 'graph-toolbar-extra' : undefined} sx={{ color: 'text.disabled', flex: 'none', px: 0.125 }}>
              ›
            </Box>
          </Fragment>
        ))}
        <Box component="span" aria-current="page" title={graph} sx={{ ...cutSx, minWidth: '5ch', px: path.length ? 0.375 : 0 }}>
          {path.length === 0 && (
            <Box component="span" sx={{ color: 'text.secondary' }}>
              {graph.slice(0, graph.length - base.length)}
            </Box>
          )}
          <Box component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
            {base}
          </Box>
        </Box>
      </Box>
      {callers.length > 1 && <Places places={callers} />}
    </Box>
  );
}
