import { Box, Typography } from '@mui/material';

/**
 * PLACEHOLDER — Preview panel (spec §7.5). Replace this file's contents; keep the export name and
 * `data-tour="preview"` on the root element (the tutorial and tests rely on it).
 */
export function PreviewPanel() {
  return (
    <Box data-tour="preview" sx={{ p: 1.5, height: '100%', overflow: 'auto' }}>
      <Typography variant="overline" color="text.secondary">
        Preview
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Live preview of the latest build.
      </Typography>
    </Box>
  );
}
