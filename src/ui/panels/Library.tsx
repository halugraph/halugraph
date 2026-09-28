import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Library panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="library"` on the root element (the tutorial and tests rely on it).
 */
export function Library() {
  return (
    <Box data-tour="library" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Library
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Searchable palette of node types — drag onto a graph.
      </Typography>
    </Box>
  );
}
