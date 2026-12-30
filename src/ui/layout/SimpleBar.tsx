/**
 * *(chat first, spec §7.1)* The top bar of the simple view, in place of the menu bar: the project, the parts that can be
 * shown (**Graph**, **Preview**, **Terminal**), **Save** and **Compile** once there is something to save or compile, what is wrong with
 * the connection (this view has no status bar; on a line below the bar where it would not fit), and the way to the full
 * editor.
 */
import type { MouseEvent, ReactNode } from 'react';
import { Box, Button, Tooltip, Typography, useMediaQuery } from '@mui/material';
import HubOutlined from '@mui/icons-material/HubOutlined';
import OpenInFull from '@mui/icons-material/OpenInFull';
import PlayCircleOutlined from '@mui/icons-material/PlayCircleOutlined';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import { Lockup, LOCKUP_SHRINKS } from '../components/Logo';
import { BRAND } from '../brand';
import { useStore } from '../state/store';
import { availableParts, compileOffered, useView, type Part } from '../state/view';
import { hideTerminals, showHiddenTerminals, useTerminalUi } from '../terminal/terminals';
import { CompileButton, SaveButton } from './MenuBar';
import { PhoneLayoutButton } from './phone/PhoneLayoutSettings';
import { ConnectionStatus, statusHoverColor, useConnectionTrouble, useStoppedLine } from './StatusBar';

const PART_BUTTON: Record<Part, { label: string; Icon: typeof HubOutlined }> = {
  graph: { label: 'Graph', Icon: HubOutlined },
  preview: { label: 'Preview', Icon: PlayCircleOutlined },
};

/** Only the icon in a narrow window; the button keeps its name. */
const NARROW = '@media (max-width: 799.98px)';
/** Save, too, is only its icon. */
const TINY = '@media (max-width: 479.98px)';
const WORD_SX = { [NARROW]: { display: 'none' } } as const;
const ICON_SX = { fontSize: '16px !important' } as const;

interface ShowButtonProps {
  id: Part | 'terminal';
  label: string;
  Icon: typeof HubOutlined;
  on: boolean;
  /** The name and tooltip while something new waits there. */
  news?: { name: string; tip: string };
  onClick: (e: MouseEvent<HTMLElement>) => void;
}

/** Shows or hides one thing of this view: pressed while it is on screen. */
function ShowButton({ id, label, Icon, on, news, onClick }: ShowButtonProps): ReactNode {
  return (
    <Tooltip title={news?.tip ?? `${on ? 'Hide' : 'Show'} the ${label.toLowerCase()}`} describeChild>
      <Button
        data-testid={`part-${id}`}
        color="inherit"
        variant="outlined"
        aria-label={news?.name ?? label}
        aria-pressed={on}
        onClick={onClick}
        sx={{ minWidth: 0, px: 1, gap: 0.5, color: 'text.primary', borderColor: on ? 'primary.main' : 'divider', bgcolor: on ? 'action.selected' : 'transparent' }}
      >
        <Icon sx={ICON_SX} />
        <Box component="span" sx={WORD_SX}>
          {label}
        </Box>
        {news && <Box component="span" sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: 'primary.main', flexShrink: 0 }} />}
      </Button>
    </Tooltip>
  );
}

function PartButton({ part }: { part: Part }) {
  const on = useView((s) => s.shown.includes(part));
  const newBuild = useView((s) => part === 'preview' && !on && s.newBuild);
  const { label, Icon } = PART_BUTTON[part];
  return (
    <ShowButton
      id={part}
      label={label}
      Icon={Icon}
      on={on}
      {...(newBuild ? { news: { name: `${label}, new build`, tip: 'Your app is ready: show the preview' } } : {})}
      onClick={() => useView.getState().setPart(part, !on)}
    />
  );
}

/** The terminal is no {@link Part}: nothing of it is remembered, and it has its place below the conversation. */
function TerminalButton() {
  const sessions = useStore((s) => (s.server?.terminals?.length ?? 0) > 0);
  const ended = useTerminalUi((s) => Object.keys(s.ended).length > 0);
  const on = useTerminalUi((s) => s.onScreen);
  if (!sessions && !ended) return null;
  const toggle = (e: MouseEvent<HTMLElement>) => {
    if (!on) showHiddenTerminals();
    // a browser that does not focus a pressed button left the keyboard in the terminal
    else if (hideTerminals()) e.currentTarget.focus();
  };
  return <ShowButton id="terminal" label="Terminal" Icon={TerminalOutlined} on={on} onClick={toggle} />;
}

export function SimpleBar() {
  const projectName = useStore((s) => s.hlg?.name || s.server?.project.hlg.name || '');
  // a string, so the selector's result is stable
  const available = useStore((s) => availableParts(s).join());
  const shown = useView((s) => s.shown);
  const compile = useStore(compileOffered);
  const toSave = useStore((s) => s.isDirty() || (s.server?.uncommitted ?? false));
  const stoppedLine = useStoppedLine(useStore((s) => s.wsConnected));
  const trouble = useConnectionTrouble(stoppedLine);
  const tight = useMediaQuery('(max-width: 1023.98px)', { noSsr: true });
  const below = tight || stoppedLine !== null;
  const note = trouble && (
    <Box
      data-testid="connection-note"
      sx={(t) => ({
        '--hlg-status-hover': statusHoverColor(t.palette.mode, false),
        display: 'flex',
        flexShrink: 0,
        height: below ? 24 : '100%',
        ...(below ? { px: 0.5, bgcolor: t.palette.hlg.sidebar, borderBottom: `1px solid ${t.palette.hlg.border}`, overflow: 'hidden' } : {}),
      })}
    >
      <ConnectionStatus stoppedLine={stoppedLine} />
    </Box>
  );
  // a part on screen can always be hidden again, also when it stopped being offered
  const offered = (part: Part) => available.split(',').includes(part) || shown.includes(part);
  return (
    <>
      <Box
        component="header"
        data-testid="simple-bar"
        sx={(t) => ({
          height: 40,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 0.75,
          px: 1,
          '@media (max-width: 479.98px)': { gap: 0.25, px: 0.5 },
          bgcolor: t.palette.hlg.sidebar,
          borderBottom: `1px solid ${t.palette.hlg.border}`,
          userSelect: 'none',
        })}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, px: 0.5, flexShrink: 0, ...(BRAND.names === null ? {} : { ...LOCKUP_SHRINKS, minWidth: 26 }) }}>
          <Lockup sx={{ fontWeight: 700, fontSize: 13.5, letterSpacing: '-0.01em' }} markOnly={NARROW} />
        </Box>
        <Typography
          title={projectName}
          sx={(t) => ({ flex: '0 1 auto', minWidth: 0, fontSize: 12.5, color: 'text.secondary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', pl: 1, borderLeft: `1px solid ${t.palette.hlg.border}` })}
        >
          {projectName}
        </Typography>
        <Box sx={{ flex: 1 }} />
        {!below && note}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0, [TINY]: { gap: 0.5 } }}>
          {offered('graph') && <PartButton part="graph" />}
          {offered('preview') && <PartButton part="preview" />}
          <TerminalButton />
          {(available.includes('graph') || toSave) && <SaveButton iconOnly={TINY} />}
          {compile && <CompileButton />}
          <PhoneLayoutButton />
          <Tooltip title="All panels and menus" describeChild>
            <Button data-testid="view-full" color="inherit" variant="outlined" aria-label="Full editor" onClick={() => useView.getState().setView('full')} sx={{ minWidth: 0, px: 1, gap: 0.5, color: 'text.primary', borderColor: 'divider' }}>
              <OpenInFull sx={{ fontSize: '14px !important' }} />
              <Box component="span" sx={WORD_SX}>
                Full editor
              </Box>
            </Button>
          </Tooltip>
        </Box>
      </Box>
      {below && note}
    </>
  );
}
