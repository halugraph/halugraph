import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Problems panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="problems"` on the root element (the tutorial and tests rely on it).
 */
export function Problems() {
  return (
    <Box data-tour="problems" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Problems
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Validation and agent-reported problems.
      </Typography>
    </Box>
  );
}
