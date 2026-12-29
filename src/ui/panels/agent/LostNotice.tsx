/** *(chat first, spec §7.5)* The notice about a message that waited when halugraph was stopped (`lostMessage.ts`), at the end of the conversation. */
import { Box, Button } from '@mui/material';
import { BRAND } from '../../brand';

export function LostNotice({ onResend }: { onResend(): void }) {
  return (
    <Box data-testid="lost-message" role="status" sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, width: '100%', maxWidth: 620, mx: 'auto', fontSize: 'var(--hlg-chat-text, 12.5px)', lineHeight: 1.5, color: 'text.secondary' }}>
      <span>{`${BRAND.name} was restarted. No AI has answered your last message.`}</span>
      <Button size="small" variant="outlined" onClick={onResend}>
        Send again
      </Button>
    </Box>
  );
}
