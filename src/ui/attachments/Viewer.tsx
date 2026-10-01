/**
 * The attachment viewer (spec §12 Viewer), mounted once by the attachments host: opens on the
 * `openAttachment` UI event (Inspector, canvas badge, Problems panel) and shows one attachment of a
 * node — a zoomable lightbox for images and sketches, a player for audio and video, a table for CSV,
 * pretty JSON, text, a PDF frame, else the file's facts and a download link.
 *
 * Keys: ←/→ previous / next attachment of the node, + / - / 0 / 1 zoom (images), Esc closes (focus goes
 * back to where it was). It follows the live graph: renamed attachments stay open, a removed one closes.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Box, Button, Chip, Dialog, IconButton, Link, Tooltip, Typography } from '@mui/material';
import ChevronLeftIcon from '@mui/icons-material/ChevronLeft';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import CloseIcon from '@mui/icons-material/Close';
import DownloadIcon from '@mui/icons-material/Download';
import DrawIcon from '@mui/icons-material/Draw';
import FitScreenIcon from '@mui/icons-material/FitScreen';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import SwapHorizIcon from '@mui/icons-material/SwapHoriz';
import ZoomInIcon from '@mui/icons-material/ZoomIn';
import ZoomOutIcon from '@mui/icons-material/ZoomOut';
import type { Attachment } from '../../shared';
import { assetUrl, replaceAttachmentFile } from '../state/attachments';
import { emitUiEvent, onUiEvent, type UiEvents } from '../state/events';
import { useStore } from '../state/store';
import { kindIcon, WaveformBars } from './AttachmentThumb';
import { useExclusiveMedia } from './exclusiveMedia';
import { ImageStage, type ZoomCommand } from './ImageStage';
import { pickFiles } from './pickFiles';
import { isTextMime, kindOf, metaLine, originalName, ROLE_TEXT, useAssetInfo, useAssetMissing } from './model';
import { TextPreview } from './TextPreview';
import { useWaveform } from './waveform';

type Target = UiEvents['openAttachment'];


const EMPTY: readonly Attachment[] = [];

/** The node's attachments (live), stable while unchanged. */
function useNodeAttachments(target: Target | null): readonly Attachment[] {
  return useStore((s) => {
    if (!target || !Object.hasOwn(s.graphs, target.graph)) return EMPTY;
    return s.graphs[target.graph].doc.nodes.find((n) => n.id === target.nodeId)?.attachments ?? EMPTY;
  });
}

/** Mounted once (attachments host): the viewer dialog. */
export function AttachmentViewer() {
  const [target, setTarget] = useState<Target | null>(null);
  /** Where the shown attachment was last seen — a rename keeps its position and file. */
  const seen = useRef<{ index: number; file: string } | null>(null);
  useEffect(
    () =>
      onUiEvent('openAttachment', (t) => {
        seen.current = null;
        setTarget({ ...t });
      }),
    [],
  );
  const list = useNodeAttachments(target);
  let index = target ? list.findIndex((a) => a.name.toLowerCase() === target.name.toLowerCase()) : -1;
  if (target && index === -1 && seen.current && list[seen.current.index]?.file === seen.current.file) index = seen.current.index;
  const current = index !== -1 ? list[index] : null;
  if (current) seen.current = { index, file: current.file };

  // Renamed while open → follow the new name; removed (or never there) → close.
  useEffect(() => {
    if (!target) return;
    if (!current) {
      seen.current = null;
      setTarget(null);
    } else if (current.name !== target.name) setTarget({ ...target, name: current.name });
  }, [target, current]);

  const close = useCallback(() => {
    seen.current = null;
    setTarget(null);
  }, []);
  if (!target || !current) return null;
  const go = (d: 1 | -1) => {
    if (list.length < 2) return;
    const next = (index + d + list.length) % list.length;
    seen.current = { index: next, file: list[next].file };
    setTarget({ ...target, name: list[next].name });
  };
  return <ViewerDialog key={`${target.graph}\u0000${target.nodeId}`} target={target} attachment={current} index={index} count={list.length} onGo={go} onClose={close} />;
}

interface ViewerDialogProps {
  target: Target;
  attachment: Attachment;
  index: number;
  count: number;
  onGo(d: 1 | -1): void;
  onClose(): void;
}

function ViewerDialog({ target, attachment, index, count, onGo, onClose }: ViewerDialogProps) {
  const titleId = useId();
  const kind = kindOf(attachment);
  const url = assetUrl(attachment.file);
  const info = useAssetInfo(attachment.file);
  const missing = useAssetMissing(attachment.file);
  const [zoomCmd, setZoomCmd] = useState<ZoomCommand | null>(null);
  const [zoom, setZoom] = useState<{ scale: number; fit: boolean }>({ scale: 1, fit: true });
  const [broken, setBroken] = useState<string | null>(null);
  const isImage = (kind === 'image' || kind === 'sketch') && !missing && broken !== attachment.file;
  const zoomBy = (kindOfCmd: ZoomCommand['kind']) => setZoomCmd((c) => ({ kind: kindOfCmd, seq: (c?.seq ?? 0) + 1 }));
  const onZoom = useCallback((scale: number, fit: boolean) => setZoom({ scale, fit }), []);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target instanceof HTMLElement ? e.target : null;
    // media controls, text fields and scrollable previews keep their own keys
    if (t && t.closest('audio, video, input, textarea, [contenteditable="true"], iframe')) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (count < 2 || (t && t.closest('pre, table'))) return;
      e.preventDefault();
      onGo(e.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (!isImage) return;
    const map: Record<string, ZoomCommand['kind']> = { '+': 'in', '=': 'in', '-': 'out', _: 'out', '0': 'fit', '1': 'actual' };
    if (Object.hasOwn(map, e.key)) {
      e.preventDefault();
      zoomBy(map[e.key]);
    }
  };

  /** A sketch opens for editing; any other picture opens as the background of a new sketch ("Draw over it…"). */
  const editSketch = () => {
    onClose();
    emitUiEvent('openSketch', { graph: target.graph, nodeId: target.nodeId, name: attachment.name });
  };

  const downloadName = originalName(attachment.file);

  const replaceMissing = async () => {
    const mime = attachment.mime;
    const [file] = await pickFiles({ multiple: false, ...(mime ? { accept: `${mime.split('/')[0]}/*,${mime}` } : {}) });
    if (!file) return;
    setBroken(null);
    await replaceAttachmentFile(target.graph, target.nodeId, attachment.name, file, file.name).catch(() => {
      // notified by replaceAttachmentFile
    });
  };

  let body: ReactNode;
  if (missing || broken === attachment.file) {
    body = (
      <Facts attachment={attachment} icon={kindIcon(kind, attachment.mime, 48)}>
        <Typography sx={{ color: 'error.main', fontWeight: 600 }}>The file {attachment.file} is missing from the project.</Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.5 }}>
          Attach the file again (the name, role and description stay), or remove this attachment in the Inspector.
        </Typography>
        <Button variant="outlined" startIcon={<SwapHorizIcon />} onClick={() => void replaceMissing()} sx={{ mt: 1.5 }}>
          Replace file…
        </Button>
      </Facts>
    );
  } else if (kind === 'image' || kind === 'sketch') {
    body = <ImageStage src={url} alt={attachment.description || attachment.name} paper={kind === 'sketch'} command={zoomCmd} onZoom={onZoom} onError={() => setBroken(attachment.file)} />;
  } else if (kind === 'audio') {
    body = <AudioBody file={attachment.file} url={url} name={attachment.name} />;
  } else if (kind === 'video') {
    body = <VideoBody url={url} name={attachment.name} />;
  } else if (kind === 'pdf') {
    body = <PdfBody url={url} name={attachment.name} downloadName={downloadName} />;
  } else if (kind === 'text' || isTextMime(attachment.mime)) {
    body = <TextPreview url={url} mime={attachment.mime ?? ''} name={attachment.name} />;
  } else {
    body = (
      <Facts attachment={attachment} icon={kindIcon(kind, attachment.mime, 48)}>
        <Typography variant="body2" sx={{ color: 'text.secondary' }}>
          There is no preview for this kind of file.
        </Typography>
        <Button variant="outlined" startIcon={<DownloadIcon />} href={url} download={downloadName} sx={{ mt: 1.5 }}>
          Download
        </Button>
      </Facts>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      maxWidth={false}
      aria-labelledby={titleId}
      data-testid="attachment-viewer"
      data-kind={kind}
      data-name={attachment.name}
      slotProps={{
        paper: { onKeyDown, sx: { width: 'min(1200px, calc(100vw - 48px))', height: 'min(860px, calc(100vh - 48px))', m: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
        transition: { timeout: { enter: 120, exit: 80 } },
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75, borderBottom: 1, borderColor: 'hlg.border', flexShrink: 0, minHeight: 44 }}>
        <Box sx={{ display: 'flex', color: 'text.secondary' }} aria-hidden>
          {kindIcon(kind, attachment.mime, 18)}
        </Box>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography id={titleId} component="h2" sx={{ fontSize: 14, fontWeight: 600, lineHeight: 1.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {attachment.name}
          </Typography>
          <Typography variant="caption" component="div" sx={{ color: 'text.secondary', lineHeight: 1.3 }}>
            {metaLine(attachment, info)} · <code>{target.nodeId}</code>
          </Typography>
        </Box>
        <Tooltip title={ROLE_TEXT[attachment.role].long}>
          <Chip size="small" variant="outlined" label={ROLE_TEXT[attachment.role].short} color={attachment.role === 'embed' ? 'primary' : 'default'} sx={{ height: 22 }} />
        </Tooltip>
        {count > 1 && (
          <Typography variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }} aria-label={`Attachment ${index + 1} of ${count}`}>
            {index + 1} / {count}
          </Typography>
        )}
        {isImage && (
          <Box sx={{ display: 'flex', alignItems: 'center' }}>
            <Tooltip title="Zoom out (-)">
              <IconButton aria-label="Zoom out" onClick={() => zoomBy('out')}>
                <ZoomOutIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
            <Tooltip title="Actual size (1)">
              <Button size="small" color="inherit" onClick={() => zoomBy('actual')} sx={{ minWidth: 48, fontSize: 12, fontVariantNumeric: 'tabular-nums' }} aria-label="Actual size" data-testid="viewer-zoom">
                {Math.round(zoom.scale * 100)}%
              </Button>
            </Tooltip>
            <Tooltip title="Zoom in (+)">
              <IconButton aria-label="Zoom in" onClick={() => zoomBy('in')}>
                <ZoomInIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
            <Tooltip title="Fit (0)">
              <span>
                <IconButton aria-label="Fit to window" onClick={() => zoomBy('fit')} disabled={zoom.fit}>
                  <FitScreenIcon sx={{ fontSize: 18 }} />
                </IconButton>
              </span>
            </Tooltip>
          </Box>
        )}
        {kind === 'sketch' && (
          <Button size="small" variant="outlined" startIcon={<DrawIcon sx={{ fontSize: 16 }} />} onClick={editSketch} sx={{ whiteSpace: 'nowrap' }}>
            Edit sketch
          </Button>
        )}
        {kind === 'image' && isImage && (
          <Tooltip describeChild title="Sketch on top of this picture — saved as a new sketch; the picture stays as it is">
            <Button size="small" variant="outlined" startIcon={<DrawIcon sx={{ fontSize: 16 }} />} onClick={editSketch} sx={{ whiteSpace: 'nowrap' }}>
              Draw over it…
            </Button>
          </Tooltip>
        )}
        {!missing && (
          <>
            <Tooltip title="Open in a new tab">
              <IconButton aria-label="Open in a new tab" component="a" href={url} target="_blank" rel="noopener noreferrer">
                <OpenInNewIcon sx={{ fontSize: 17 }} />
              </IconButton>
            </Tooltip>
            <Tooltip title="Download">
              <IconButton aria-label="Download" component="a" href={url} download={downloadName}>
                <DownloadIcon sx={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
          </>
        )}
        <Tooltip title="Close (Esc)">
          <IconButton aria-label="Close" onClick={onClose}>
            <CloseIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Tooltip>
      </Box>
      <Box sx={{ position: 'relative', flex: 1, minHeight: 0, bgcolor: 'hlg.editor' }}>
        {body}
        {count > 1 && (
          <>
            <NavButton side="left" onClick={() => onGo(-1)} />
            <NavButton side="right" onClick={() => onGo(1)} />
          </>
        )}
      </Box>
      {attachment.description?.trim() && (
        <Box sx={{ px: 1.5, py: 0.75, borderTop: 1, borderColor: 'hlg.border', flexShrink: 0, maxHeight: 96, overflow: 'auto' }}>
          <Typography variant="body2" sx={{ fontSize: 12.5, whiteSpace: 'pre-wrap', color: 'text.secondary' }} data-testid="viewer-description">
            {attachment.description}
          </Typography>
        </Box>
      )}
    </Dialog>
  );
}

function NavButton({ side, onClick }: { side: 'left' | 'right'; onClick(): void }) {
  const label = side === 'left' ? 'Previous attachment (←)' : 'Next attachment (→)';
  return (
    <Tooltip title={label}>
      <IconButton
        aria-label={side === 'left' ? 'Previous attachment' : 'Next attachment'}
        onClick={onClick}
        sx={(t) => ({
          position: 'absolute',
          top: '50%',
          [side]: 8,
          transform: 'translateY(-50%)',
          width: 36,
          height: 36,
          bgcolor: t.palette.hlg.widget,
          border: `1px solid ${t.palette.hlg.widgetBorder}`,
          boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
          '&:hover': { bgcolor: t.palette.hlg.hover },
          zIndex: 2,
        })}
      >
        {side === 'left' ? <ChevronLeftIcon /> : <ChevronRightIcon />}
      </IconButton>
    </Tooltip>
  );
}

function Facts({ attachment, icon, children }: { attachment: Attachment; icon: ReactNode; children?: ReactNode }) {
  return (
    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', p: 3, gap: 1 }}>
      <Box sx={{ color: 'text.secondary', display: 'flex' }}>{icon}</Box>
      <Typography sx={{ fontWeight: 600 }}>{attachment.name}</Typography>
      <Typography variant="caption" sx={{ color: 'text.secondary', fontFamily: 'inherit' }}>
        {attachment.file}
      </Typography>
      {children}
    </Box>
  );
}

function VideoBody({ url, name }: { url: string; name: string }) {
  const media = useExclusiveMedia();
  return (
    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', bgcolor: '#000' }}>
      <Box component="video" ref={media.ref} onPlay={media.onPlay} controls src={url} aria-label={name} data-testid="viewer-video" sx={{ maxWidth: '100%', maxHeight: '100%' }} />
    </Box>
  );
}

/**
 * PDFs: an <iframe> of the asset URL. The server sends PDFs with `Content-Security-Policy: sandbox` (an
 * attachment never runs script on the UI origin), and some browsers (Chromium) then show an empty frame
 * instead of their PDF viewer — so "Open in new tab" and "Download" sit right above it, not only in the
 * title bar.
 */
function PdfBody({ url, name, downloadName }: { url: string; name: string; downloadName: string }) {
  return (
    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' }}>
      <Box
        data-testid="viewer-pdf-actions"
        sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75, borderBottom: 1, borderColor: 'hlg.border', bgcolor: 'hlg.sidebar', flexWrap: 'wrap' }}
      >
        <Typography variant="body2" sx={{ fontSize: 12.5, color: 'text.secondary', flex: 1, minWidth: 200 }}>
          If the page below stays blank, your browser does not show PDFs here — open it in a new tab or download it.
        </Typography>
        <Button size="small" variant="contained" disableElevation startIcon={<OpenInNewIcon sx={{ fontSize: 16 }} />} href={url} target="_blank" rel="noopener noreferrer">
          Open in new tab
        </Button>
        <Button size="small" variant="outlined" startIcon={<DownloadIcon sx={{ fontSize: 16 }} />} href={url} download={downloadName}>
          Download
        </Button>
      </Box>
      <Box component="iframe" src={url} title={name} data-testid="viewer-pdf" sx={{ flex: 1, minHeight: 0, width: '100%', border: 0, bgcolor: '#fff' }} />
    </Box>
  );
}

function AudioBody({ file, url, name }: { file: string; url: string; name: string }) {
  const media = useExclusiveMedia();
  const peaks = useWaveform(file, url);
  const bars = useMemo(() => peaks, [peaks]);
  return (
    <Box sx={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 2, p: 4 }}>
      <Box sx={{ width: 'min(640px, 100%)', height: 120, color: 'success.main', opacity: bars ? 1 : 0.35 }} aria-hidden>
        {bars ? <WaveformBars peaks={bars} color="currentColor" /> : kindIcon('audio', undefined, 96)}
      </Box>
      <Box component="audio" ref={media.ref} onPlay={media.onPlay} controls src={url} aria-label={name} data-testid="viewer-audio" sx={{ width: 'min(640px, 100%)' }} />
      <Link href={url} download={originalName(file)} variant="body2" underline="hover" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
        <DownloadIcon sx={{ fontSize: 16 }} /> Download
      </Link>
    </Box>
  );
}
