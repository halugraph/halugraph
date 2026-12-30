/**
 * Top menu bar (spec §7.1): logo · project name · File Edit View Run Help menus (from the command
 * registry) · Save / *(M7)* Push / *(Publishing, spec §13.13)* Publish / Compile buttons · agent chip · theme
 * toggle · notification bell. Menus leave out commands of the other mode (`Command.visible`: File → Dashboard only in
 * the cloud; File → Publish… only where the gateway publishes).
 * *(M6, spec §6.5)* The agent chip's tooltip says how the agent is connected — "Claude Code is connected via
 * MCP." (`agentChipTip`, the status bar's sentence from `panels/agent/transport.tsx`); its label stays the
 * presence.
 *
 * Menus are non-modal poppers so hovering another menu button switches menus (native menubar feel);
 * ←/→ move between menus, Esc closes.
 */
import { useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import {
  Box,
  Button,
  Chip,
  CircularProgress,
  ClickAwayListener,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  MenuItem,
  MenuList,
  Paper,
  Popper,
  Tooltip,
  Typography,
} from '@mui/material';
import Check from '@mui/icons-material/Check';
import Circle from '@mui/icons-material/Circle';
import RadioButtonUnchecked from '@mui/icons-material/RadioButtonUnchecked';
import DarkModeOutlined from '@mui/icons-material/DarkModeOutlined';
import LightModeOutlined from '@mui/icons-material/LightModeOutlined';
import PlayArrow from '@mui/icons-material/PlayArrow';
import SaveOutlined from '@mui/icons-material/SaveOutlined';
import { BRAND } from '../brand';
import type { AgentPresence } from '../../shared/types';
import { DIVIDER, MENUS, MENU_CHECKS, shownMenuItems, type MenuCheck } from '../commands/menus';
import { commandKeys, formatKeybinding, isCommandEnabled, runCommand, useCommands, type Command } from '../commands/registry';
import { Lockup, LOCKUP_SHRINKS } from '../components/Logo';
import { NotificationBell } from '../notifications/NotificationBell';
import { PushButton } from '../git/PushButton';
import { PublishButton } from '../cloud/PublishButton';
import { shownTransport, transportSentence } from '../panels/agent/transport';
import { currentCompile, presenceLabel, presenceOf } from '../state/selectors';
import { useStore } from '../state/store';
import { useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { PANEL_ICONS } from './panelIcons';
import { PhoneLayoutButton } from './phone/PhoneLayoutSettings';
import { isPanelId } from './panelIds';

const NO_CHECK: MenuCheck = { checked: () => false, subscribe: () => () => {} };

/** Whether the checkable menu item `id` is on (undefined: not a checkable item); follows changes. */
function useMenuCheck(id: string): boolean | undefined {
  const check = MENU_CHECKS[id];
  const on = useSyncExternalStore((check ?? NO_CHECK).subscribe, (check ?? NO_CHECK).checked);
  return check ? on : undefined;
}

function MenuEntry({ cmd, onRun }: { cmd: Command; onRun: (id: string) => void }) {
  const enabled = isCommandEnabled(cmd);
  const keys = commandKeys(cmd);
  const panel = cmd.id.startsWith('view.') ? cmd.id.slice(5) : '';
  const Icon = isPanelId(panel) ? PANEL_ICONS[panel] : null;
  const checked = useMenuCheck(cmd.id);
  return (
    <MenuItem
      disabled={!enabled}
      onClick={() => onRun(cmd.id)}
      sx={{ minWidth: 260 }}
      {...(checked === undefined ? {} : { role: 'menuitemcheckbox', 'aria-checked': checked })}
    >
      <ListItemIcon sx={{ minWidth: 24 }}>
        {Icon && <Icon sx={{ fontSize: 16 }} />}
        {checked && <Check data-testid="menu-check" sx={{ fontSize: 16 }} />}
      </ListItemIcon>
      <ListItemText primary={cmd.title} slotProps={{ primary: { sx: { fontSize: 13 } } }} />
      {keys[0] && (
        <Typography variant="body2" sx={{ ml: 3, color: 'text.secondary', fontSize: 12 }}>
          {formatKeybinding(keys[0])}
        </Typography>
      )}
    </MenuItem>
  );
}

function Menus() {
  const [open, setOpen] = useState<string | null>(null);
  const anchors = useRef<Record<string, HTMLButtonElement | null>>({});
  const commands = useCommands();
  const byId = new Map(commands.map((c) => [c.id, c]));

  const run = (id: string) => {
    setOpen(null);
    void runCommand(id);
  };

  const onListKey = (e: KeyboardEvent, idx: number) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      setOpen(null);
      anchors.current[MENUS[idx].id]?.focus();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + MENUS.length) % MENUS.length;
      setOpen(MENUS[next].id);
    }
  };

  /** Keyboard on a closed menu button: ArrowDown opens it, ←/→ move between the menu buttons. */
  const onButtonKey = (e: KeyboardEvent, idx: number) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(MENUS[idx].id);
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + MENUS.length) % MENUS.length;
      anchors.current[MENUS[next].id]?.focus();
    }
  };

  return (
    <Box component="nav" aria-label="Main menu" sx={{ display: 'flex', alignItems: 'center' }}>
      {MENUS.map((m, idx) => (
        <Box key={m.id}>
          <Button
            ref={(el: HTMLButtonElement | null) => {
              anchors.current[m.id] = el;
            }}
            color="inherit"
            data-menu={m.id}
            aria-haspopup="menu"
            aria-expanded={open === m.id}
            onKeyDown={(e) => onButtonKey(e, idx)}
            onClick={() => setOpen((o) => (o === m.id ? null : m.id))}
            onMouseEnter={() => open && open !== m.id && setOpen(m.id)}
            sx={{
              minWidth: 0,
              px: 1,
              minHeight: 24,
              fontWeight: 400,
              fontSize: 13,
              color: 'text.primary',
              bgcolor: open === m.id ? 'action.hover' : 'transparent',
            }}
          >
            {m.label}
          </Button>
          <Popper open={open === m.id} anchorEl={anchors.current[m.id]} placement="bottom-start" sx={{ zIndex: (t) => t.zIndex.modal }}>
            <ClickAwayListener
              onClickAway={(e) => {
                const target = e.target as Node; // click-away events always target DOM nodes
                if (Object.values(anchors.current).some((a) => a?.contains(target))) return;
                setOpen(null);
              }}
            >
              <Paper
                sx={(t) => ({
                  mt: 0.25,
                  border: `1px solid ${t.palette.hlg.widgetBorder}`,
                  boxShadow: t.palette.mode === 'dark' ? '0 6px 20px rgba(0,0,0,0.5)' : '0 6px 20px rgba(0,0,0,0.15)',
                })}
              >
                <MenuList autoFocusItem dense onKeyDown={(e) => onListKey(e, idx)} sx={{ py: 0.5 }}>
                  {shownMenuItems(m.items, byId).map((id, i) => {
                    if (id === DIVIDER) return <Divider key={`d${i}`} sx={{ my: 0.5 }} />;
                    const cmd = byId.get(id);
                    return cmd ? <MenuEntry key={id} cmd={cmd} onRun={run} /> : null;
                  })}
                </MenuList>
              </Paper>
            </ClickAwayListener>
          </Popper>
        </Box>
      ))}
    </Box>
  );
}

/** `iconOnly`: a media query under which the word is left out (the tooltip names the button). */
export function SaveButton({ iconOnly }: { iconOnly?: string } = {}) {
  const dirty = useStore((s) => s.isDirty());
  const uncommitted = useStore((s) => s.server?.uncommitted ?? false);
  const saving = useStore((s) => s.saving);
  // what is only here is lost with the page; what is on disk only has no commit yet
  const mark = dirty ? 'unsaved changes' : uncommitted ? 'changes not committed yet' : null;
  return (
    <Tooltip title={`Save — commits to git (${formatKeybinding('Ctrl+S')})${mark ? ` · ${mark}` : ''}`}>
      <Button
        data-tour="save-button"
        color="inherit"
        onClick={() => void runCommand('file.save')}
        startIcon={saving ? <CircularProgress size={12} color="inherit" /> : <SaveOutlined sx={{ fontSize: '16px !important' }} />}
        sx={{ color: 'text.primary', position: 'relative', pr: mark ? 2.25 : 1.25, ...(iconOnly ? { [iconOnly]: { minWidth: 0, pl: 1, pr: mark ? 2.25 : 1, '& .MuiButton-startIcon': { m: 0 } } } : {}) }}
      >
        <Box component="span" sx={iconOnly ? { [iconOnly]: { display: 'none' } } : undefined}>
          Save
        </Box>
        {mark && (
          <Box
            component="span"
            data-testid="save-dot"
            role="img"
            aria-label={mark}
            sx={{ position: 'absolute', right: 7, top: '50%', mt: '-3.5px', width: 7, height: 7, borderRadius: '50%', border: '1.5px solid', borderColor: 'warning.main', bgcolor: dirty ? 'warning.main' : 'transparent' }}
          />
        )}
      </Button>
    </Tooltip>
  );
}

export function CompileButton() {
  const state = useStore((s) => currentCompile(s.server)?.state ?? null);
  const label = state === 'queued' ? 'Queued…' : state === 'running' ? 'Compiling…' : 'Compile';
  return (
    <Tooltip title={`Save and compile the main graph (${formatKeybinding('F5')})`}>
      <Button
        data-tour="compile-button"
        variant="contained"
        onClick={() => void runCommand('run.compile')}
        startIcon={state ? <CircularProgress size={12} color="inherit" aria-label="Compile in progress" /> : <PlayArrow sx={{ fontSize: '17px !important' }} />}
        sx={{ minWidth: 104 }}
      >
        {label}
      </Button>
    </Tooltip>
  );
}

/**
 * The agent chip's tooltip: the presence, and *(M6)* how the agent is connected when the server says so
 * ("Claude Code is connected via MCP. It is waiting for work."). An older server (no transport) or a value
 * outside the contract keeps the M5 wording.
 */
export function agentChipTip(agent: AgentPresence | null | undefined): string {
  const kind = presenceOf(agent);
  if (kind === 'none') return 'No agent connected — open the Agent panel to see how to start one';
  const transport = shownTransport(agent);
  if (!transport) return kind === 'waiting' ? 'The agent is connected and waiting for work' : 'The agent is connected (working)';
  return `${transportSentence(transport, agent?.name)} ${kind === 'waiting' ? 'It is waiting for work.' : 'It is working; new requests wait in its queue.'}`;
}

function AgentChip() {
  const agent = useStore((s) => s.server?.agent);
  const kind = presenceOf(agent);
  const color = kind === 'waiting' ? 'success.main' : kind === 'connected' ? 'info.main' : 'text.disabled';
  const transport = shownTransport(agent);
  return (
    <Tooltip title={agentChipTip(agent)}>
      <Chip
        data-testid="agent-chip"
        data-transport={transport ?? undefined}
        variant="outlined"
        onClick={() => workbench.showPanel('agent')}
        icon={kind === 'none' ? <RadioButtonUnchecked sx={{ fontSize: '10px !important' }} /> : <Circle sx={{ fontSize: '10px !important' }} />}
        label={presenceLabel(agent)}
        sx={{ '& .MuiChip-icon': { color, ml: '7px' }, borderColor: 'divider', height: 24, cursor: 'pointer' }}
      />
    </Tooltip>
  );
}

function ThemeToggle() {
  const mode = useUi((s) => s.themeMode);
  const toggle = useUi((s) => s.toggleTheme);
  return (
    <Tooltip title={mode === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}>
      <IconButton aria-label="Toggle theme" onClick={toggle}>
        {mode === 'dark' ? <LightModeOutlined sx={{ fontSize: 18 }} /> : <DarkModeOutlined sx={{ fontSize: 18 }} />}
      </IconButton>
    </Tooltip>
  );
}

export function MenuBar() {
  const projectName = useStore((s) => s.hlg?.name || s.server?.project.hlg.name || '');
  const description = useStore((s) => s.hlg?.description || '');
  return (
    <Box
      component="header"
      data-tour="menubar"
      sx={(t) => ({
        height: 36,
        flexShrink: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        px: 1,
        bgcolor: t.palette.hlg.sidebar,
        borderBottom: `1px solid ${t.palette.hlg.border}`,
        userSelect: 'none',
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, pl: 0.5, pr: 0.5, ...(BRAND.names === null ? {} : { ...LOCKUP_SHRINKS, minWidth: 26 }) }}>
        <Lockup sx={{ fontWeight: 700, fontSize: 13.5, letterSpacing: '-0.01em' }} />
      </Box>
      <PhoneLayoutButton />
      {projectName && (
        <Tooltip title={description || projectName}>
          <Typography
            sx={(t) => ({
              fontSize: 12.5,
              color: 'text.secondary',
              maxWidth: 220,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              pl: 1,
              borderLeft: `1px solid ${t.palette.hlg.border}`,
            })}
          >
            {projectName}
          </Typography>
        </Tooltip>
      )}
      <Menus />
      <Box sx={{ flex: 1 }} />
      <SaveButton />
      <PushButton />
      <PublishButton />
      <CompileButton />
      <AgentChip />
      {BRAND.twoModes && <ThemeToggle />}
      <NotificationBell />
    </Box>
  );
}
