/**
 * *(tracked prompts, spec §7.5)* The button that deletes one entry of the stored conversation, on everything of the
 * timeline that is stored. It shows on hover and keyboard focus (always where nothing can hover): spread
 * `deleteStoredSx` on the item around it.
 */
import type { MouseEvent } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import type { SxProps, Theme } from '@mui/material/styles';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import { askToDelete, STORAGE_TEXT, type AnsweredQuestion } from './storedConversation';

export const deleteStoredSx = {
  '& .hlg-delete-stored': { opacity: 0 },
  '&:hover .hlg-delete-stored, & .hlg-delete-stored:focus-visible': { opacity: 1 },
  '@media (hover: none)': { '& .hlg-delete-stored': { opacity: 1 } },
} as const;

export function DeleteStored({ id, answered, sx }: { id: string; answered?: AnsweredQuestion; sx?: SxProps<Theme> }) {
  const onClick = async (e: MouseEvent<HTMLElement>) => {
    const list = e.currentTarget.closest<HTMLElement>('[role="log"]');
    // the item is gone with its button: the keyboard stays in the conversation
    if (await askToDelete(id, answered)) setTimeout(() => list?.focus({ preventScroll: true }), 0);
  };
  return (
    <Tooltip title={STORAGE_TEXT.deleteItem}>
      <IconButton
        className="hlg-delete-stored"
        aria-label={STORAGE_TEXT.deleteItem}
        onClick={(e) => void onClick(e)}
        sx={[{ width: 22, height: 22, p: 0, color: 'text.secondary', '&:hover': { color: 'error.main' } }, ...(Array.isArray(sx) ? sx : [sx])]}
      >
        <DeleteOutlined sx={{ fontSize: 15 }} />
      </IconButton>
    </Tooltip>
  );
}
