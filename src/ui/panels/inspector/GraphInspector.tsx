/**
 * Inspector with nothing selected: properties of the open graph — description, stats, interface,
 * "Set as main graph", "Compile this graph" and the graph's top problems.
 */
import { useMemo } from 'react';
import { Box, Button, ButtonBase, Chip, Link, Tooltip, Typography } from '@mui/material';
import HubOutlined from '@mui/icons-material/HubOutlined';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import StarRounded from '@mui/icons-material/StarRounded';
import StarOutlineRounded from '@mui/icons-material/StarOutlineRounded';
import { graphInterface, type GraphDoc } from '../../../shared';
import { compileGraph } from '../../commands/builtin';
import { LevelIcon } from '../../notifications/LevelIcon';
import { graphIsMap } from '../../state/mapRules';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { LiveField } from './fields';
import { hasOutputNode, structureKey, wireCount } from './model';
import { useScopedProblems } from './problems';
import { Section } from './Section';

const MAX_PROBLEMS = 5;

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <Box sx={{ flex: 1, px: 1, py: 0.75, borderRadius: 1, bgcolor: 'action.hover', minWidth: 0 }}>
      <Typography sx={{ fontSize: 18, fontWeight: 600, lineHeight: 1.2 }}>{value}</Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
        {label}
      </Typography>
    </Box>
  );
}

function PortChips({ label, names }: { label: string; names: string[] }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mb: 0.5 }}>
      <Typography variant="body2" sx={{ color: 'text.secondary', width: 56, flex: 'none' }}>
        {label}
      </Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, minWidth: 0 }}>
        {names.length === 0 ? (
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            —
          </Typography>
        ) : (
          names.map((n, i) => <Chip key={`${i}:${n}`} size="small" label={n} sx={{ fontFamily: monoFont, fontSize: 11 }} />)
        )}
      </Box>
    </Box>
  );
}

/** Inspector body when nothing is selected. */
export function GraphInspector({ graph }: { graph: string }) {
  // Primitive / structural selections only: canvas drags must not re-render (and re-measure) this view.
  const docOf = (s: { graphs: Record<string, { doc: GraphDoc }> }) => (Object.hasOwn(s.graphs, graph) ? s.graphs[graph].doc : undefined);
  const exists = useStore((s) => docOf(s) !== undefined);
  const description = useStore((s) => docOf(s)?.description ?? '');
  const wires = useStore((s) => {
    const d = docOf(s);
    return d ? wireCount(d) : 0;
  });
  const structure = useStore((s) => {
    const d = docOf(s);
    return d ? structureKey(d) : '';
  });
  const main = useStore((s) => s.hlg?.main ?? null);
  const map = useStore((s) => graphIsMap(s, graph));
  const hasVg = useStore((s) => s.hlg !== null);
  const problems = useScopedProblems(graph);
  const stats = useMemo(() => {
    // Re-derived when the structure changes (`structure` is the trigger).
    const d = docOf(useStore.getState());
    return d ? { nodes: d.nodes.length, iface: graphInterface(d), app: hasOutputNode(d) } : null;
  }, [graph, structure]);
  if (!exists || !stats) return null;

  const isMain = main === graph;
  const setDescription = (text: string) =>
    useStore.getState().updateGraph(graph, (g) => (g.description === text ? g : { ...g, description: text }), { coalesce: 'graph:description' });

  return (
    <Box data-testid="graph-inspector">
      <Box sx={{ px: 1.5, pt: 1.25, pb: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <Box sx={{ width: 32, height: 32, borderRadius: 1, display: 'grid', placeItems: 'center', bgcolor: 'action.hover', color: 'primary.main', flex: 'none' }}>
            <HubOutlined sx={{ fontSize: 19 }} />
          </Box>
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography component="h2" title={graph} sx={{ fontSize: 14, fontWeight: 600, fontFamily: monoFont, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {graph}
            </Typography>
            <Typography variant="caption" component="div" sx={{ color: 'text.secondary' }}>
              {map ? 'Map' : 'Graph'} · select a node to edit it
            </Typography>
          </Box>
        </Box>
        <Box sx={{ mt: 1 }}>
          {isMain ? (
            <Tooltip title="Compile (F5) builds the main graph">
              <Box
                data-testid="main-badge"
                sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: 12, color: 'text.secondary', py: 0.25 }}
              >
                <StarRounded sx={{ fontSize: 17, color: 'warning.main' }} aria-hidden />
                Main graph — the app starts here
              </Box>
            </Tooltip>
          ) : map ? (
            <Typography variant="caption" component="div" sx={{ color: 'text.secondary', lineHeight: 1.4 }}>
              Ideas, questions and decisions. A map is never compiled.
            </Typography>
          ) : (
            <Button size="small" variant="outlined" startIcon={<StarOutlineRounded />} disabled={!hasVg} onClick={() => useStore.getState().setHlg({ main: graph })}>
              Set as main graph
            </Button>
          )}
        </Box>
      </Box>

      <Box sx={{ px: 1.5, pb: 1.5 }}>
        <LiveField
          stacked
          multiline
          minRows={3}
          maxRows={14}
          label="Description"
          hint="What this graph is about — the agent reads it."
          placeholder="e.g. A two-oscillator synth voice with a filter envelope."
          value={description}
          onChange={setDescription}
        />
        <Box sx={{ display: 'flex', gap: 1 }}>
          <Stat value={stats.nodes} label={stats.nodes === 1 ? 'node' : 'nodes'} />
          <Stat value={wires} label={wires === 1 ? 'wire' : 'wires'} />
        </Box>
        {!map && (
          <Tooltip title={stats.app ? '' : 'Add an App (output) node to compile this graph'}>
            <span>
              <Button
                variant="contained"
                fullWidth
                startIcon={<PlayArrowRounded />}
                disabled={!stats.app}
                onClick={() => void compileGraph(graph)}
                sx={{ mt: 1.25 }}
              >
                Compile this graph
              </Button>
            </span>
          </Tooltip>
        )}
      </Box>

      <Section id="graph-interface" title="Interface">
        <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mb: 0.75, lineHeight: 1.4 }}>
          Ports this graph has when used as a subgraph ({map ? 'from and to, then ' : ''}from its graph-input / graph-output nodes).
        </Typography>
        <PortChips label="Inputs" names={stats.iface.inputs.map((p) => p.name)} />
        <PortChips label="Outputs" names={stats.iface.outputs.map((p) => p.name)} />
      </Section>

      <Section id="graph-problems" title="Problems" count={problems.length}>
        {problems.length === 0 ? (
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            No problems in this graph. ✨
          </Typography>
        ) : (
          <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
            {problems.slice(0, MAX_PROBLEMS).map((p) => (
              <li key={p.id}>
                <ButtonBase
                  disabled={!p.node}
                  title={p.message}
                  onClick={() => p.node && workbench.revealNode(graph, p.node)}
                  sx={{
                    width: '100%',
                    justifyContent: 'flex-start',
                    alignItems: 'flex-start',
                    textAlign: 'left',
                    gap: 0.75,
                    px: 0.75,
                    py: 0.5,
                    borderRadius: 1,
                    fontSize: 12,
                    lineHeight: 1.4,
                    '&:hover, &.Mui-focusVisible': { bgcolor: 'action.hover' },
                    '&.Mui-disabled': { color: 'text.primary' },
                  }}
                >
                  <LevelIcon level={p.severity} sx={{ fontSize: 15, mt: '1px' }} />
                  <Box
                    component="span"
                    sx={{ minWidth: 0, overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                  >
                    {p.node && (
                      <Box component="span" sx={{ fontFamily: monoFont, color: 'text.secondary', mr: 0.5 }}>
                        {p.node}
                      </Box>
                    )}
                    {p.message}
                  </Box>
                </ButtonBase>
              </li>
            ))}
            {problems.length > MAX_PROBLEMS && (
              <li>
                <Link component="button" type="button" underline="hover" onClick={() => workbench.showPanel('problems')} sx={{ fontSize: 12, px: 0.75, mt: 0.5 }}>
                  {problems.length - MAX_PROBLEMS} more in Problems
                </Link>
              </li>
            )}
          </Box>
        )}
      </Section>
    </Box>
  );
}
