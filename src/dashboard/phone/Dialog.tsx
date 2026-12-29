/** *(mobile first)* The dashboard's dialogs: MUI's, full screen in the phone form (`theme.ts`), where Back closes them too. */
import { Dialog as MuiDialog, type DialogProps } from '@mui/material';
import { useBackCloses } from './back';
import { usePhone } from './context';

/** Without `onClose` (a request runs) Back leaves it open, as Escape does. */
export function Dialog(props: DialogProps) {
  const { phone } = usePhone();
  const { open, onClose } = props;
  useBackCloses(phone && open, onClose ? () => onClose({}, 'escapeKeyDown') : undefined);
  return <MuiDialog {...props} />;
}
