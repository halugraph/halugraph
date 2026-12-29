/**
 * *(mobile first, spec §7.1)* The More screen of the phone form: every panel and menu item that has no place of its own, by the
 * command registry (`model.ts` `moreGroups`), the switches (simple view, Phone layout, Allow zoom) and the notifications.
 */
import { useEffect, useMemo, type ReactNode } from 'react';
import { Box, Button, ButtonBase, FormControlLabel, FormHelperText, Switch, Typography } from '@mui/material';
import ChevronRight from '@mui/icons-material/ChevronRight';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import { isCommandEnabled, isCommandVisible, runCommand, useCommands, type Command } from '../../commands/registry';
import { timeAgo } from '../../components/time';
import { LevelIcon } from '../../notifications/LevelIcon';
import { mergeNotifications } from '../../notifications/NotificationBell';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { useView } from '../../state/view';
import { PANEL_ICONS } from '../panelIcons';
import { isPanelId } from '../panelIds';
import { COLUMN } from './look';
import { moreGroups } from './model';
import { PhoneLayoutSettings } from './PhoneLayoutSettings';
import { usePhoneShell } from './shell';

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <Box component="section" aria-label={title} sx={{ pb: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', minHeight: 40, px: 2 }}>
        <Typography component="h2" sx={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'text.secondary' }}>
          {title}
        </Typography>
        {action}
      </Box>
      {children}
    </Box>
  );
}

const pressSx = { fontFamily: 'inherit', '&:active': { bgcolor: 'hlg.hover' }, '&.Mui-disabled': { opacity: 0.45 }, '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: -2 } } as const;

function PanelTile({ cmd }: { cmd: Command }) {
  const panel = cmd.id.slice('view.'.length);
  const Icon = isPanelId(panel) ? PANEL_ICONS[panel] : TerminalOutlined;
  return (
    <ButtonBase
      disabled={!isCommandEnabled(cmd)}
      onClick={() => void runCommand(cmd.id)}
      sx={{ ...pressSx, minHeight: 56, px: 1.5, gap: 1.25, justifyContent: 'flex-start', borderRadius: 1.5, border: 1, borderColor: 'hlg.border', bgcolor: 'hlg.editor', fontSize: 15, color: 'text.primary' }}
    >
      <Icon sx={{ fontSize: 22, color: 'text.secondary' }} />
      {cmd.title}
    </ButtonBase>
  );
}

function Item({ cmd }: { cmd: Command }) {
  return (
    <ButtonBase
      disabled={!isCommandEnabled(cmd)}
      onClick={() => void runCommand(cmd.id)}
      sx={{ ...pressSx, width: '100%', minHeight: 48, px: 2, py: 0.75, justifyContent: 'space-between', textAlign: 'left', fontSize: 15, color: 'text.primary' }}
    >
      {cmd.title}
      <ChevronRight sx={{ fontSize: 20, color: 'text.disabled' }} />
    </ButtonBase>
  );
}

function SimpleViewSwitch() {
  const simple = useView((s) => s.view === 'simple');
  return (
    <Box sx={{ px: 2, pb: 1.5 }}>
      <FormControlLabel
        control={<Switch size="small" checked={simple} onChange={(e) => useView.getState().setView(e.target.checked ? 'simple' : 'full')} slotProps={{ input: { 'aria-describedby': 'more-simple-help' } }} />}
        label="Simple view"
        sx={{ mr: 0, ml: '-6px' }}
      />
      <FormHelperText id="more-simple-help" sx={{ mx: 0, mt: 0 }}>
        The bottom bar has the graph and the preview only once there is something in them.
      </FormHelperText>
    </Box>
  );
}

function Notifications() {
  const local = useUi((s) => s.notifications);
  const clearedAt = useUi((s) => s.notificationsClearedAt);
  const fromServer = useStore((s) => s.server?.notifications);
  const items = useMemo(() => mergeNotifications(local, fromServer ?? [], clearedAt), [local, fromServer, clearedAt]);
  return (
    <Section
      title="Notifications"
      action={
        items.length > 0 && (
          <Button color="inherit" onClick={() => useUi.getState().clearNotifications()} sx={{ color: 'text.secondary' }}>
            Clear all
          </Button>
        )
      }
    >
      {items.length === 0 && <Typography sx={{ px: 2, fontSize: 14, color: 'text.secondary' }}>None yet.</Typography>}
      <Box component="ul" sx={{ m: 0, p: 0, listStyle: 'none' }}>
        {items.slice(0, 30).map((n) => (
          <Box component="li" key={n.id} sx={{ display: 'flex', gap: 1, px: 2, py: 1 }}>
            <LevelIcon level={n.level} sx={{ mt: '2px', fontSize: 18, flexShrink: 0 }} />
            <Box sx={{ minWidth: 0, fontSize: 14, lineHeight: 1.45, overflowWrap: 'anywhere' }}>
              {n.title && <Box sx={{ fontWeight: 600 }}>{n.title}</Box>}
              {n.message}
              <Box sx={{ fontSize: 12, color: 'text.secondary' }}>{timeAgo(n.createdAt)}</Box>
            </Box>
          </Box>
        ))}
      </Box>
    </Section>
  );
}

export function MorePanel() {
  const commands = useCommands();
  // what a command may do can change with the project
  useStore((s) => s.server);
  const here = usePhoneShell((s) => s.panel === 'more');
  const unread = useUi((s) => s.unread);
  // seen when the user leaves, so that the dot on the button does not go before they could look
  useEffect(() => (here && unread > 0 ? () => useUi.getState().markNotificationsRead() : undefined), [here, unread]);
  const byId = new Map(commands.map((c) => [c.id, c]));
  const shown = (ids: string[]) => ids.map((id) => byId.get(id)).filter((c): c is Command => c !== undefined && isCommandVisible(c));
  return (
    <Box data-testid="more-panel" sx={{ height: '100%', overflowY: 'auto', bgcolor: 'hlg.sidebar' }}>
      <Box sx={{ maxWidth: COLUMN, mx: 'auto', pt: 0.5 }}>
        {moreGroups().map((g) => (
          <Section key={g.id} title={g.label}>
            {g.id === 'panels' ? (
              <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 1, px: 2 }}>
                {shown(g.items).map((cmd) => (
                  <PanelTile key={cmd.id} cmd={cmd} />
                ))}
              </Box>
            ) : (
              shown(g.items).map((cmd) => <Item key={cmd.id} cmd={cmd} />)
            )}
            {g.id === 'view' && (
              <Box sx={{ pt: 1 }}>
                <SimpleViewSwitch />
                <Box sx={{ px: 2 }}>
                  <PhoneLayoutSettings />
                </Box>
              </Box>
            )}
          </Section>
        ))}
        <Notifications />
      </Box>
    </Box>
  );
}
