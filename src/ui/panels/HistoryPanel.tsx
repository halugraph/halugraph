import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — History panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="history"` on the root element (the tutorial and tests rely on it).
 */
export function HistoryPanel() {
  return (
    <Box data-tour="history" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        History
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Git history of saves.
      </Typography>
    </Box>
  );
}
