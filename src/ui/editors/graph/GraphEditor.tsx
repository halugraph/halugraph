import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — graph editor for `graph:<name>` tabs (spec §7.3). Replace this file's contents;
 * keep the export name/props and `data-tour` on the root element.
 */
export function GraphEditor({ name }: { name: string }) {
  return (
    <Box data-tour={`graph:${name}`} sx={{ p: 2, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Graph editor
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {name}
      </Typography>
    </Box>
  );
}
