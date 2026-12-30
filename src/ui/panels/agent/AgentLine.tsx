/**
 * *(chat first, spec §7.5)* The one line below the plain chat's message box: who the agent is and what it does
 * (`lineState.ts`), what waits for it, and the way to its terminal or to choosing one. It takes the place of the info
 * column. Only the state is read out, not the agent's changing words.
 */
import { useId, useState } from 'react';
import { Box, Button, IconButton, Menu, MenuItem, Tooltip } from '@mui/material';
import MoreHoriz from '@mui/icons-material/MoreHoriz';
import { useNow } from '../compiles/CompileStateChip';
import { useAutoStarting } from '../../launcher/autoStart';
import { switchFromAuto, useHalugraphAiTerminal, useOwnAiOffer } from '../../launcher/AutoStartNotice';
import { AGENT_LABEL, agentPlace, launchPhase } from '../../launcher/model';
import { openAgentTerminal, useAgentTerminals, useLauncher } from '../../launcher/state';
import { openTasks } from '../../state/selectors';
import { useStore } from '../../state/store';
import { agentName } from '../../terminal/terminals';
import { useCloudSession } from '../../cloud/session';
import { agentLine, type AgentLineView } from './lineState';
import { BRAND, say } from '../../brand';

const DOT: Record<AgentLineView['state'], string> = {
  lost: 'text.disabled',
  none: 'text.disabled',
  launching: 'info.main',
  failed: 'error.main',
  quiet: 'warning.main',
  waiting: 'success.main',
  working: 'info.main',
};

const buttonSx = { minHeight: 24, minWidth: 0, py: 0, px: 0.75, fontSize: 12.5, flexShrink: 0 } as const;

export function AgentLine({ choosing, onChoose }: { /** The launcher is open: no second way to it. */ choosing: boolean; onChoose(): void }) {
  const server = useStore((s) => s.server);
  const lost = useStore((s) => s.loadError !== null || (s.ready && !s.wsConnected));
  const ended = useCloudSession((s) => s.ended !== null);
  const pending = useLauncher((s) => s.pending);
  const terminals = useAgentTerminals();
  const now = useNow(true, 10_000);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const menuId = useId();

  const starting = useAutoStarting(now);
  const siteAi = useHalugraphAiTerminal();
  const own = useOwnAiOffer();

  const running = terminals.find((t) => t.running);
  const phase = launchPhase(pending, server?.terminals, server?.agent, now);
  const terminal = ('terminal' in phase ? phase.terminal : undefined) ?? running;
  const view = agentLine({
    lost: lost || ended,
    agent: server?.agent,
    launch: { phase: phase.phase, name: pending ? AGENT_LABEL[pending.agent] : '' },
    terminalName: running ? (agentName(running.agent) ?? 'The agent') : null,
    place: agentPlace(server?.agent, server?.terminals),
    ...(starting ? { autoStarting: BRAND.aiName } : {}),
    openQuestion: server?.dialogs.some((d) => d.state === 'open' && d.source === 'agent') ?? false,
    openTasks: openTasks(server),
    statuses: server?.statuses ?? [],
    now,
  });
  const waiting = view.state === 'lost' ? 0 : (server?.pendingEvents ?? 0);
  const hasMenu = view.state === 'waiting' || view.state === 'working';
  const close = () => setAnchor(null);

  return (
    <Box data-testid="agent-line" data-state={view.state} data-hide-typing="" sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, minHeight: 26, flexShrink: 0, px: 1.5, pb: 1, fontSize: 12.5, lineHeight: 1.4, color: 'text.secondary' }}>
      <Box aria-hidden="true" sx={{ width: 8, height: 8, borderRadius: '50%', bgcolor: DOT[view.state], flexShrink: 0 }} />
      <Box component="span" role="status" sx={{ flex: '0 1 auto', minWidth: 0, ...(view.detail ? { flexShrink: 0 } : {}) }}>
        {view.text}
      </Box>
      {view.detail && (
        <Box component="span" title={view.detail} sx={{ minWidth: 0, ml: -0.75, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          : {view.detail}
        </Box>
      )}
      {waiting > 0 && (
        <Tooltip describeChild title={say('The agent gets them as soon as it is ready. They wait only while halugraph is running.')}>
          <Box component="span" data-testid="agent-pending" tabIndex={0} sx={{ flexShrink: 0, color: 'warning.main' }}>
            {waiting} {waiting === 1 ? 'request' : 'requests'} waiting
          </Box>
        </Tooltip>
      )}
      {(view.action === 'choose' || view.action === 'again') && !choosing && (
        <Button size="small" onClick={onChoose} sx={buttonSx}>
          {view.action === 'again' ? 'Start it again' : 'Choose one'}
        </Button>
      )}
      {view.action === 'terminal' && terminal && (
        <Button size="small" onClick={() => openAgentTerminal(terminal.id)} sx={buttonSx}>
          Open its terminal
        </Button>
      )}
      {hasMenu && (
        <>
          <IconButton size="small" aria-label="Agent options" aria-haspopup="menu" aria-expanded={anchor !== null} aria-controls={anchor ? menuId : undefined} onClick={(e) => setAnchor(e.currentTarget)} sx={{ p: 0.375, flexShrink: 0 }}>
            <MoreHoriz sx={{ fontSize: 16 }} />
          </IconButton>
          <Menu id={menuId} anchorEl={anchor} open={anchor !== null} onClose={close} anchorOrigin={{ vertical: 'top', horizontal: 'left' }} transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}>
            {terminal && (
              <MenuItem
                dense
                onClick={() => {
                  close();
                  openAgentTerminal(terminal.id);
                }}
              >
                Open its terminal
              </MenuItem>
            )}
            <MenuItem
              dense
              onClick={() => {
                close();
                onChoose();
              }}
            >
              How to connect
            </MenuItem>
            {siteAi && (
              <MenuItem
                dense
                onClick={() => {
                  close();
                  void switchFromAuto(siteAi.id, own);
                }}
              >
                {own.label}
              </MenuItem>
            )}
          </Menu>
        </>
      )}
    </Box>
  );
}
