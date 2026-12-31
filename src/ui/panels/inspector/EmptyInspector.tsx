/**
 * Inspector states without a graph: loading, and the friendly "nothing to inspect" empty state.
 */
import { Box, Button, Typography } from '@mui/material';
import FolderOutlined from '@mui/icons-material/FolderOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import TuneOutlined from '@mui/icons-material/TuneOutlined';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';

/** Nothing open: explain what the Inspector is for and offer a way in. */
export function EmptyInspector() {
  const main = useStore((s) => s.hlg?.main ?? null);
  const mainExists = useStore((s) => main !== null && Object.hasOwn(s.graphs, main));
  const programs = useStore((s) => (s.atto?.files.length ?? 0) > 0);
  return (
    <Box data-testid="inspector-empty" sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', px: 3, pt: 6, pb: 3, gap: 1 }}>
      <Box
        sx={{
          width: 56,
          height: 56,
          borderRadius: '50%',
          display: 'grid',
          placeItems: 'center',
          bgcolor: 'action.hover',
          color: 'text.secondary',
          mb: 0.5,
        }}
      >
        <TuneOutlined sx={{ fontSize: 28 }} />
      </Box>
      <Typography component="h2" sx={{ fontSize: 14, fontWeight: 600 }}>
        Nothing to inspect yet
      </Typography>
      <Typography variant="body2" sx={{ color: 'text.secondary', maxWidth: 260, lineHeight: 1.5 }}>
        Open a graph and select a node — here you write what it should do, rename it and edit its ports.
      </Typography>
      {programs && (
        <Typography variant="body2" sx={{ color: 'text.secondary', maxWidth: 260, lineHeight: 1.5 }}>
          An atto program shows its details in its own drawing.
        </Typography>
      )}
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, mt: 1.5, width: '100%', maxWidth: 220 }}>
        {mainExists && main && (
          <Button variant="contained" startIcon={<HubOutlined />} onClick={() => workbench.openGraph(main)}>
            Open main graph
          </Button>
        )}
        <Button variant="outlined" startIcon={<FolderOutlined />} onClick={() => workbench.showPanel('explorer')}>
          Browse graphs
        </Button>
      </Box>
    </Box>
  );
}

/** While the project loads. */
export function LoadingInspector() {
  return (
    <Box data-testid="inspector-loading" sx={{ p: 2 }}>
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        Loading…
      </Typography>
    </Box>
  );
}
