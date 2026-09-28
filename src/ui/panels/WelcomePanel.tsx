import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Welcome panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="welcome"` on the root element (the tutorial and tests rely on it).
 */
export function WelcomePanel() {
  return (
    <Box data-tour="welcome" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Welcome
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Start here: open the main graph, create a graph, or take the tutorial.
      </Typography>
    </Box>
  );
}
