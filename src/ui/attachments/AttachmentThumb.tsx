/**
 * A small square preview of an attachment (Inspector rows, cleanup lists): the picture for images and
 * sketches, the first frame for videos, a mini waveform for audio (decoded once per file), an icon for
 * everything else — and a broken-file icon when the asset is missing from `assets/`.
 */
import { useState, type ReactNode } from 'react';
import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';
import BrokenImageOutlinedIcon from '@mui/icons-material/BrokenImageOutlined';
import BrushOutlinedIcon from '@mui/icons-material/BrushOutlined';
import DataObjectIcon from '@mui/icons-material/DataObject';
import DescriptionOutlinedIcon from '@mui/icons-material/DescriptionOutlined';
import FontDownloadOutlinedIcon from '@mui/icons-material/FontDownloadOutlined';
import GraphicEqIcon from '@mui/icons-material/GraphicEq';
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined';
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined';
import MovieOutlinedIcon from '@mui/icons-material/MovieOutlined';
import PictureAsPdfOutlinedIcon from '@mui/icons-material/PictureAsPdfOutlined';
import TableChartOutlinedIcon from '@mui/icons-material/TableChartOutlined';
import type { Attachment, AttachmentKind } from '../../shared';
import { assetUrl } from '../state/attachments';
import { kindOf } from './model';
import { useWaveform } from './waveform';

/** The icon of a kind (MIME refines text: CSV → table, JSON → braces; fonts get their own). */
export function kindIcon(kind: AttachmentKind, mime?: string, fontSize = 20): ReactNode {
  const m = (mime ?? '').toLowerCase();
  const sx = { fontSize };
  switch (kind) {
    case 'image':
      return <ImageOutlinedIcon sx={sx} />;
    case 'sketch':
      return <BrushOutlinedIcon sx={sx} />;
    case 'audio':
      return <GraphicEqIcon sx={sx} />;
    case 'video':
      return <MovieOutlinedIcon sx={sx} />;
    case 'pdf':
      return <PictureAsPdfOutlinedIcon sx={sx} />;
    case 'text':
      if (m.includes('csv')) return <TableChartOutlinedIcon sx={sx} />;
      if (m.includes('json')) return <DataObjectIcon sx={sx} />;
      return <DescriptionOutlinedIcon sx={sx} />;
    default:
      if (m.startsWith('font/') || /\.(ttf|otf|woff2?)$/i.test(m)) return <FontDownloadOutlinedIcon sx={sx} />;
      return <InsertDriveFileOutlinedIcon sx={sx} />;
  }
}

/** Accent colour per kind (theme palette keys that read well in both themes). */
const KIND_TONE: Record<AttachmentKind, 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'error'> = {
  image: 'info',
  sketch: 'secondary',
  audio: 'success',
  video: 'warning',
  text: 'primary',
  pdf: 'error',
  other: 'primary',
};

/** Bars of a waveform as an SVG (fills its box). */
export function WaveformBars({ peaks, color }: { peaks: readonly number[]; color: string }) {
  const n = peaks.length;
  return (
    <svg viewBox={`0 0 ${n * 2} 20`} preserveAspectRatio="none" width="100%" height="100%" aria-hidden focusable="false">
      {peaks.map((p, i) => {
        const h = Math.max(1.5, p * 18);
        return <rect key={i} x={i * 2 + 0.3} y={10 - h / 2} width={1.4} height={h} rx={0.7} fill={color} />;
      })}
    </svg>
  );
}

export interface AttachmentThumbProps {
  attachment: Pick<Attachment, 'file' | 'mime' | 'name'>;
  /** Edge length in px. */
  size?: number;
  /** The file is not in assets/. */
  missing?: boolean;
}

/** Square preview of one attachment (decorative: the row names it). */
export function AttachmentThumb({ attachment, size = 44, missing = false }: AttachmentThumbProps) {
  const kind = kindOf(attachment);
  const url = assetUrl(attachment.file);
  const [broken, setBroken] = useState<string | null>(null);
  const failed = missing || broken === attachment.file;
  const peaks = useWaveform(attachment.file, url, kind === 'audio' && !missing);
  const tone = KIND_TONE[kind];

  let content: ReactNode;
  if (failed) {
    content = <BrokenImageOutlinedIcon sx={{ fontSize: size * 0.45, color: 'error.main' }} />;
  } else if (kind === 'image' || kind === 'sketch') {
    content = (
      <Box
        component="img"
        src={url}
        alt=""
        loading="lazy"
        draggable={false}
        onError={() => setBroken(attachment.file)}
        sx={{
          width: '100%',
          height: '100%',
          objectFit: kind === 'sketch' ? 'contain' : 'cover',
          display: 'block',
          // sketches are drawn on white: keep them readable in the dark theme too
          bgcolor: kind === 'sketch' ? '#fff' : 'transparent',
        }}
      />
    );
  } else if (kind === 'video') {
    content = (
      <Box
        component="video"
        src={`${url}#t=0.1`}
        preload="metadata"
        muted
        playsInline
        aria-hidden
        tabIndex={-1}
        onError={() => setBroken(attachment.file)}
        sx={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', pointerEvents: 'none' }}
      />
    );
  } else if (kind === 'audio' && peaks) {
    content = (
      <Box sx={(t) => ({ width: '78%', height: '56%', color: t.palette[tone].main })}>
        <WaveformBars peaks={peaks} color="currentColor" />
      </Box>
    );
  } else {
    content = kindIcon(kind, attachment.mime ?? attachment.file, Math.round(size * 0.46));
  }

  return (
    <Box
      data-testid="attachment-thumb"
      data-kind={kind}
      data-missing={failed ? 'true' : undefined}
      aria-hidden
      sx={(t) => ({
        width: size,
        height: size,
        flexShrink: 0,
        borderRadius: 1,
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        color: t.palette[tone].main,
        bgcolor: failed ? alpha(t.palette.error.main, 0.08) : alpha(t.palette[tone].main, t.palette.mode === 'dark' ? 0.12 : 0.08),
        border: `1px solid ${failed ? alpha(t.palette.error.main, 0.5) : t.palette.hlg.border}`,
      })}
    >
      {content}
      {kind === 'video' && !failed && (
        <Box sx={{ position: 'absolute', right: 2, bottom: 2, display: 'flex', borderRadius: 0.5, bgcolor: 'rgba(0,0,0,0.55)', color: '#fff', p: '1px' }}>
          <MovieOutlinedIcon sx={{ fontSize: 11 }} />
        </Box>
      )}
    </Box>
  );
}
