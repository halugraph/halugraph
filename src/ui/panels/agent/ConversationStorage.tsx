/**
 * *(tracked prompts, spec §7.5)* What happens to the conversation, always in words, directly above the message box: the
 * question while the user has not chosen, else a button with the menu (leave out the next message, stop or start
 * storing, delete everything, the docs). When the files cannot be written it says so. Nothing for an older server.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Box, Button, Menu, MenuItem } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ArrowDropDown from '@mui/icons-material/ArrowDropDown';
import SpeakerNotesOffOutlined from '@mui/icons-material/SpeakerNotesOffOutlined';
import SpeakerNotesOutlined from '@mui/icons-material/SpeakerNotesOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import type { ConversationState } from '../../../shared/types';
import { InlineCodeText } from '../../components/InlineCodeText';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { askToDeleteAll, askToStop, askToStore, chooseStore, STORAGE_TEXT } from './storedConversation';
import { say } from '../../brand';

/** Bold words, then plain ones. */
const PROBLEM_TEXT: Record<NonNullable<ConversationState['problem']>, [string, string]> = {
  'disk-full': ['Not stored: the disk is full.', say('halugraph tries again.')],
  full: ['Not stored: the stored conversation has reached 32 MB.', 'To store again, delete all stored messages in the menu.'],
  link: ['Not stored:', '`agents/conversation` is not a normal folder.'],
  failed: ['Not stored: the file could not be written.', say('halugraph tries again.')],
};

function Words({ bold, text, children }: { bold: string; text: string; children?: ReactNode }) {
  return (
    <Box sx={{ fontSize: 12, lineHeight: 1.45, minWidth: 0, flex: '1 1 180px', overflowWrap: 'anywhere', color: 'text.secondary' }}>
      <Box component="b" sx={{ color: 'text.primary' }}>
        {bold}
      </Box>{' '}
      <InlineCodeText text={text} />
      {children}
    </Box>
  );
}

const smallButton = { minHeight: 22, minWidth: 0, py: 0, fontSize: 12, flexShrink: 0 } as const;

export interface ConversationStorageProps {
  /** The next message is left out of the stored conversation. */
  leaveOut: boolean;
  onLeaveOut(leaveOut: boolean): void;
  /** A message is being sent: what applies to it is settled. */
  disabled?: boolean;
}

export function ConversationStorage({ leaveOut, onLeaveOut, disabled = false }: ConversationStorageProps) {
  const conversation = useStore((s) => s.server?.conversation);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const menuId = useId();
  const menuButton = useRef<HTMLButtonElement | null>(null);
  const refocus = useRef(false);
  const choice = conversation?.choice;

  // the question's buttons are gone once it is answered: the keyboard goes on at the button that took their place
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    menuButton.current?.focus();
  }, [choice]);

  if (!conversation) return null;

  if (choice !== 'on' && choice !== 'off') {
    const choose = async (store: boolean) => {
      setBusy(true);
      refocus.current = true;
      if (!(await chooseStore(store))) refocus.current = false;
      setBusy(false);
    };
    return (
      <Box
        data-testid="conversation-storage"
        data-state="unset"
        role="group"
        aria-label={STORAGE_TEXT.question}
        sx={(t) => ({ borderRadius: 1.5, border: `1px solid ${alpha(t.palette.info.main, 0.4)}`, bgcolor: alpha(t.palette.info.main, 0.06), px: 1, py: 0.75, display: 'flex', flexDirection: 'column', gap: 0.75 })}
      >
        <Box sx={{ display: 'flex' }}>
          <Words bold={STORAGE_TEXT.question} text={STORAGE_TEXT.explain} />
        </Box>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
          <Button size="small" variant="outlined" disabled={busy} onClick={() => void choose(true)} sx={smallButton}>
            {STORAGE_TEXT.store}
          </Button>
          <Button size="small" variant="outlined" disabled={busy} onClick={() => void choose(false)} sx={smallButton}>
            {STORAGE_TEXT.dontStore}
          </Button>
        </Box>
      </Box>
    );
  }

  const on = choice === 'on';
  const problem = on && conversation.problem ? (PROBLEM_TEXT[conversation.problem] ?? PROBLEM_TEXT.failed) : null;
  const leavingOut = on && leaveOut;
  const close = () => setAnchor(null);
  const item = (label: string, run: () => void) => (
    <MenuItem
      key={label}
      dense
      onClick={() => {
        close();
        run();
      }}
    >
      {label}
    </MenuItem>
  );
  const Icon = on ? SpeakerNotesOutlined : SpeakerNotesOffOutlined;

  return (
    <Box data-testid="conversation-storage" data-state={problem ? conversation.problem : choice} data-leave-out={leavingOut || undefined} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        {problem ? (
          <Box role="status" sx={{ display: 'flex', gap: 0.75, flex: 1, minWidth: 0 }}>
            <WarningAmberOutlined sx={{ fontSize: 16, color: 'warning.main', flexShrink: 0, mt: '1px' }} />
            <Words bold={problem[0]} text={problem[1]} />
          </Box>
        ) : leavingOut ? (
          <Box role="status" sx={{ display: 'flex', flex: 1, minWidth: 0 }}>
            <LeftOut />
          </Box>
        ) : null}
        {leavingOut && !problem ? (
          <Undo disabled={disabled} onUndo={() => onLeaveOut(false)} />
        ) : (
          <Button
            ref={menuButton}
            size="small"
            aria-haspopup="menu"
            aria-expanded={anchor !== null}
            aria-controls={anchor ? menuId : undefined}
            onClick={(e) => setAnchor(e.currentTarget)}
            {...(problem ? {} : { startIcon: <Icon sx={{ fontSize: '14px !important' }} /> })}
            endIcon={<ArrowDropDown sx={{ fontSize: '16px !important', ml: -0.75 }} />}
            sx={{ ...smallButton, color: 'text.secondary', px: 0.75 }}
          >
            {problem ? 'Options' : on ? STORAGE_TEXT.on : STORAGE_TEXT.off}
          </Button>
        )}
      </Box>
      {leavingOut && problem && (
        <Box role="status" sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
          <LeftOut />
          <Undo disabled={disabled} onUndo={() => onLeaveOut(false)} />
        </Box>
      )}
      <Menu id={menuId} anchorEl={anchor} open={anchor !== null} onClose={close} anchorOrigin={{ vertical: 'top', horizontal: 'left' }} transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}>
        {on && !leaveOut && item(STORAGE_TEXT.leaveOut, () => onLeaveOut(true))}
        {on ? item(`${STORAGE_TEXT.stop}…`, () => void askToStop()) : item(`${STORAGE_TEXT.store}…`, () => void askToStore())}
        {(on || conversation.files + (conversation.ignored ?? 0) > 0) && item(STORAGE_TEXT.deleteAllMenu, () => void askToDeleteAll(choice))}
        {item(STORAGE_TEXT.help, () => workbench.openDocs('agent', 'what-is-stored'))}
      </Menu>
    </Box>
  );
}

function LeftOut() {
  return <Words bold="The next message is not stored." text="The agent still reads it." />;
}

function Undo({ disabled, onUndo }: { disabled: boolean; onUndo(): void }) {
  return (
    <Button size="small" disabled={disabled} onClick={onUndo} sx={smallButton}>
      Undo
    </Button>
  );
}
