/**
 * What stands at the far right of a group's tab strip (dockview's right header-actions slot, rendered for every group): **Hide** while a
 * terminal is in front (spec §11.1), and the pin of the bottom area.
 */
import { Box } from '@mui/material';
import { HideTerminalButton } from '../terminal/HideTerminalButton';
import { giveFocusBack } from '../terminal/launchTerminal';
import { hideTerminals } from '../terminal/terminals';
import { BottomPanelPin } from './BottomPanelPin';
import { parseTerminalPanelId } from './panelIds';

/** A subset of `IDockviewHeaderActionsProps`. */
export function StripActions({ group, activePanel }: { group: { id: string }; activePanel?: { id: string } }) {
  const terminal = activePanel !== undefined && parseTerminalPanelId(activePanel.id) !== null;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', height: '100%' }}>
      {terminal && <HideTerminalButton onHide={(hadKeyboard) => hideTerminals(group.id, hadKeyboard) && giveFocusBack()} />}
      <BottomPanelPin group={group} />
    </Box>
  );
}
