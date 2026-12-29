/**
 * Upload progress card (bottom left, above the status bar): appears when uploads have been running for
 * UPLOAD_PROGRESS_DELAY_MS (small files never flash it), shows the file (or the count) and the overall
 * byte progress. It never blocks: everything stays usable while files upload.
 */
import { useEffect, useState } from 'react';
import { Box, Button, LinearProgress, Typography } from '@mui/material';
import CloudUploadOutlinedIcon from '@mui/icons-material/CloudUploadOutlined';
import { formatBytes } from './model';
import { canCancelUpload, cancelUpload, overallProgress, useUploads } from './uploads';

/** Uploads shorter than this show no progress card. */
export const UPLOAD_PROGRESS_DELAY_MS = 400;

/** The progress card (mounted once by the attachments host). */
export function UploadProgress() {
  const uploads = useUploads((s) => s.uploads);
  const busy = uploads.length > 0;
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!busy) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(true), UPLOAD_PROGRESS_DELAY_MS);
    return () => clearTimeout(t);
  }, [busy]);
  if (!busy || !shown) return null;
  const pct = Math.round(overallProgress(uploads) * 100);
  const total = uploads.reduce((n, u) => n + u.total, 0);
  const loaded = uploads.reduce((n, u) => n + u.loaded, 0);
  const label = uploads.length === 1 ? `Uploading “${uploads[0].name}”` : `Uploading ${uploads.length} files`;
  const cancellable = uploads.filter((u) => canCancelUpload(u.id));
  return (
    <Box
      role="status"
      aria-live="polite"
      data-testid="upload-progress"
      sx={(t) => ({
        position: 'fixed',
        // centred: the conversation's message box is at the bottom left
        left: 0,
        right: 0,
        mx: 'auto',
        bottom: 36,
        zIndex: t.zIndex.snackbar,
        width: 300,
        maxWidth: 'calc(100vw - 32px)',
        p: 1.25,
        borderRadius: 1,
        bgcolor: t.palette.hlg.widget,
        border: `1px solid ${t.palette.hlg.widgetBorder}`,
        boxShadow: t.palette.mode === 'dark' ? '0 8px 24px rgba(0,0,0,0.5)' : '0 8px 24px rgba(0,0,0,0.15)',
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.75 }}>
        <CloudUploadOutlinedIcon sx={{ fontSize: 18, color: 'primary.main' }} />
        <Typography variant="body2" sx={{ fontSize: 12.5, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {label}
        </Typography>
        <Typography variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
          {pct}%
        </Typography>
      </Box>
      <LinearProgress variant="determinate" value={pct} aria-label={label} sx={{ borderRadius: 1, height: 4 }} />
      <Typography variant="caption" component="div" sx={{ color: 'text.secondary', mt: 0.5, fontVariantNumeric: 'tabular-nums' }}>
        {formatBytes(loaded)} of {formatBytes(total)} — you can keep working
      </Typography>
      {cancellable.length > 0 && (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mt: 0.5, mb: -0.5 }}>
          <Button
            size="small"
            color="inherit"
            onClick={() => cancellable.forEach((u) => cancelUpload(u.id))}
            aria-label={cancellable.length === 1 ? `Cancel uploading ${cancellable[0].name}` : `Cancel ${cancellable.length} uploads`}
            sx={{ fontSize: 12, minWidth: 0, px: 1, py: 0, color: 'text.secondary', '&:hover': { color: 'text.primary' } }}
          >
            Cancel
          </Button>
        </Box>
      )}
    </Box>
  );
}
