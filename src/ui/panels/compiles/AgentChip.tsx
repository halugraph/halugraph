/**
 * *(agent compiles, spec §7.5)* The **Agent** chip of a compile the agent requested (`requestedBy: 'agent'`): a robot
 * icon and "Agent", test id `compile-by-agent`, in the Compiles panel's row (after the graph name) and on the Agent
 * timeline's compile card (after the id). Its tooltip: `Requested by the agent: <reason>` and, on a second line,
 * `For: <requestMessage>` (`agentRequestLines`). It is focusable, so the keyboard reaches the tooltip too. Nothing for a
 * compile the artist requested.
 */
import { Box, Tooltip } from '@mui/material';
import { alpha } from '@mui/material/styles';
import SmartToyOutlined from '@mui/icons-material/SmartToyOutlined';
import type { CompileRecord } from '../../../shared/types';
import { agentRequestLines } from './model';

export function AgentChip({ rec }: { rec: CompileRecord }) {
  const lines = agentRequestLines(rec);
  if (!lines) return null;
  return (
    <Tooltip
      describeChild
      title={
        <>
          {lines.map((line) => (
            <Box component="span" key={line} sx={{ display: 'block', overflowWrap: 'anywhere' }}>
              {line}
            </Box>
          ))}
        </>
      }
    >
      <Box
        component="span"
        data-testid="compile-by-agent"
        tabIndex={0}
        sx={(t) => {
          const main = t.palette.primary.main;
          const dark = t.palette.mode === 'dark';
          return {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.375,
            flexShrink: 0,
            height: 18,
            pl: 0.5,
            pr: 0.75,
            borderRadius: 9,
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 1,
            whiteSpace: 'nowrap',
            color: dark ? main : t.palette.primary.dark,
            bgcolor: alpha(main, dark ? 0.14 : 0.1),
            border: `1px solid ${alpha(main, dark ? 0.35 : 0.3)}`,
            cursor: 'default',
            '&:focus-visible': { outline: `2px solid ${main}`, outlineOffset: 1 },
          };
        }}
      >
        <SmartToyOutlined aria-hidden="true" sx={{ fontSize: 12 }} />
        Agent
      </Box>
    </Tooltip>
  );
}
