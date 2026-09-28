import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Inspector panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="inspector"` on the root element (the tutorial and tests rely on it).
 */
export function Inspector() {
  return (
    <Box data-tour="inspector" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Inspector
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Properties of the selected node.
      </Typography>
    </Box>
  );
}
