import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Compiles panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="compiles"` on the root element (the tutorial and tests rely on it).
 */
export function CompilesPanel() {
  return (
    <Box data-tour="compiles" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Compiles
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Compile records.
      </Typography>
    </Box>
  );
}
