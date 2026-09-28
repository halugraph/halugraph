import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — node type editor for `node:<name>` tabs. Replace this file's contents; keep the
 * export name/props and `data-tour` on the root element.
 */
export function NodeTypeEditor({ name }: { name: string }) {
  return (
    <Box data-tour={`node:${name}`} sx={{ p: 2, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Node type editor
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {name}
      </Typography>
    </Box>
  );
}
