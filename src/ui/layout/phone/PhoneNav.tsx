/**
 * *(mobile first, spec §7.1)* The bottom bar of the phone form: Chat, Graph, Preview and More, within a thumb's reach. In the
 * simple view a screen is there once it has something to show; with the conversation alone there is no bar.
 */
import type { ReactNode } from 'react';
import { Box, ButtonBase } from '@mui/material';
import ChatBubbleOutlineOutlined from '@mui/icons-material/ChatBubbleOutlineOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import MoreHoriz from '@mui/icons-material/MoreHoriz';
import PlayCircleOutlined from '@mui/icons-material/PlayCircleOutlined';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { availableParts, useView, type Part } from '../../state/view';
import { COLUMN, LOW, LOW_HEIGHT, NAV_HEIGHT, SAFE } from './look';
import { navScreens, screenOf, type Screen } from './model';
import { showScreen, usePhoneShell } from './shell';

const BUTTON: Record<Screen, { label: string; Icon: typeof HubOutlined }> = {
  chat: { label: 'Chat', Icon: ChatBubbleOutlineOutlined },
  graph: { label: 'Graph', Icon: HubOutlined },
  preview: { label: 'Preview', Icon: PlayCircleOutlined },
  more: { label: 'More', Icon: MoreHoriz },
};

/** The screens the bar has now (empty: no bar). */
export function useNavScreens(): Screen[] {
  const view = useView((s) => s.view);
  const panel = usePhoneShell((s) => s.panel);
  // a string, so the selector's result is stable
  const available = useStore((s) => availableParts(s).join());
  return navScreens(view, available.split(',') as Part[], panel);
}

/** What waits on a screen that is not shown, in words, null for nothing. */
function useNote(screen: Screen): string | null {
  const here = usePhoneShell((s) => screenOf(s.panel) === screen);
  const leftAt = usePhoneShell((s) => s.chatLeftAt);
  const asked = useStore((s) => s.server?.dialogs.some((d) => d.state === 'open' && d.source === 'agent') ?? false);
  const said = useStore(
    (s) =>
      leftAt !== null &&
      ((s.server?.log.some((l) => l.source === 'agent' && l.compileId === undefined && l.createdAt > leftAt) ?? false) || (s.server?.notifications.some((n) => n.source === 'agent' && n.createdAt > leftAt) ?? false)),
  );
  const built = useView((s) => s.newBuild);
  const errors = useUi((s) => s.unread > 0 && s.notifications.slice(0, s.unread).some((n) => n.level === 'error'));
  if (here) return null;
  if (screen === 'chat') return asked ? 'the AI has a question' : said ? 'new messages' : null;
  if (screen === 'preview') return built ? 'new build' : null;
  return screen === 'more' && errors ? 'something went wrong' : null;
}

function NavButton({ screen }: { screen: Screen }) {
  const on = usePhoneShell((s) => screenOf(s.panel) === screen);
  const note = useNote(screen);
  const { label, Icon } = BUTTON[screen];
  return (
    <ButtonBase
      data-screen={screen}
      aria-label={note ? `${label}, ${note}` : undefined}
      aria-current={on ? 'page' : undefined}
      onClick={() => showScreen(screen)}
      sx={{
        flex: 1,
        minWidth: 0,
        minHeight: NAV_HEIGHT,
        display: 'flex',
        flexDirection: 'column',
        gap: 0.25,
        fontFamily: (t) => t.typography.fontFamily,
        fontSize: 12,
        fontWeight: on ? 600 : 400,
        color: on ? 'primary.main' : 'text.secondary',
        '&.Mui-focusVisible': { outline: '2px solid', outlineOffset: -2 },
        '& svg': { fontSize: 24 },
        [LOW]: { minHeight: LOW_HEIGHT, flexDirection: 'row', gap: 0.75, fontSize: 13, '& svg': { fontSize: 20 } },
      }}
    >
      <Box sx={{ position: 'relative', display: 'flex' }}>
        <Icon />
        {note && <Box aria-hidden="true" data-testid={`nav-dot-${screen}`} sx={{ position: 'absolute', top: -1, right: -4, width: 10, height: 10, borderRadius: '50%', bgcolor: screen === 'more' ? 'error.main' : 'warning.main', border: 1, borderColor: 'hlg.sidebar' }} />}
      </Box>
      {label}
    </ButtonBase>
  );
}

export function PhoneNav() {
  const screens = useNavScreens();
  // the space of the bar is kept free of the phone's own gesture line either way
  if (screens.length === 0) return <Box data-hide-typing="" sx={{ flexShrink: 0, height: SAFE.bottom }} />;
  return (
    <Box component="nav" aria-label="Screens" data-hide-typing="" sx={{ flexShrink: 0, bgcolor: 'hlg.sidebar', borderTop: 1, borderColor: 'hlg.border', pb: SAFE.bottom, userSelect: 'none' }}>
      <Box sx={{ display: 'flex', maxWidth: COLUMN, mx: 'auto' }}>
        {screens.map((s) => (
          <NavButton key={s} screen={s} />
        ))}
      </Box>
    </Box>
  );
}

/** What stands below one screen only (the guide's card); on a phone held sideways beside it, where the height is what is short. */
export function ScreenFoot({ children }: { children: ReactNode }) {
  return (
    <Box data-hide-typing="" sx={{ flexShrink: 0, maxHeight: '45%', overflowY: 'auto', p: 1, borderTop: 1, borderColor: 'hlg.border', bgcolor: 'hlg.sidebar', [LOW]: { maxHeight: 'none', width: 'min(320px, 42%)', borderTop: 0, borderLeft: 1, borderColor: 'hlg.border' } }}>
      {children}
    </Box>
  );
}
