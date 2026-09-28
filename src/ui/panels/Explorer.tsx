import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Explorer panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="explorer"` on the root element (the tutorial and tests rely on it).
 */
export function Explorer() {
  return (
    <Box data-tour="explorer" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Explorer
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Graphs and node types of this project.
      </Typography>
    </Box>
  );
}
