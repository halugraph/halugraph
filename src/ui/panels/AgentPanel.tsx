import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Agent panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="agent"` on the root element (the tutorial and tests rely on it).
 */
export function AgentPanel() {
  return (
    <Box data-tour="agent" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Agent
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Agent presence, statuses, timeline and chat.
      </Typography>
    </Box>
  );
}
