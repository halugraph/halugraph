import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — documentation viewer (`docs:<page>` editor tabs, spec §7.5). Replace this file's
 * contents; keep the export name/props and `data-tour` on the root element.
 */
export function DocsPanel({ page }: { page?: string }) {
  const id = page ?? 'index';
  return (
    <Box data-tour={`docs:${id}`} sx={{ p: 2, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Documentation
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Page: {id}
      </Typography>
    </Box>
  );
}
