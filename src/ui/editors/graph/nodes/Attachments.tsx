/**
 * Attachments on canvas nodes (M3, spec §12 Canvas): the paperclip badge in the header, the thumbnail
 * of the first image / sketch under the action (hover → a larger preview, double-click → the viewer),
 * inline audio play buttons (one audio at a time across the app) and the image of a comment sticky.
 *
 * Performance: everything reads the node's own attachments (already selected per node by
 * `useGraphNode`) plus per-key primitives (`playing === key`, one asset record), so a change on one
 * node never re-renders the others. Thumbnails are lazy (`loading="lazy"`, `decoding="async"`), carry
 * their size as attributes (the node does not resize when they load) and never widen the node (see
 * `.hlg-thumb` in graphStyles.ts).
 */
import { memo, useState, type MouseEvent, type ReactNode } from 'react';
import { Box, ListItemIcon, ListItemText, Menu, MenuItem, Tooltip, Typography } from '@mui/material';
import AttachFileOutlined from '@mui/icons-material/AttachFileOutlined';
import AudiotrackOutlined from '@mui/icons-material/AudiotrackOutlined';
import DescriptionOutlined from '@mui/icons-material/DescriptionOutlined';
import GestureOutlined from '@mui/icons-material/GestureOutlined';
import HideImageOutlined from '@mui/icons-material/HideImageOutlined';
import ImageOutlined from '@mui/icons-material/ImageOutlined';
import InsertDriveFileOutlined from '@mui/icons-material/InsertDriveFileOutlined';
import MovieOutlined from '@mui/icons-material/MovieOutlined';
import PauseRounded from '@mui/icons-material/PauseRounded';
import PictureAsPdfOutlined from '@mui/icons-material/PictureAsPdfOutlined';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import VolumeOffOutlined from '@mui/icons-material/VolumeOffOutlined';
import { attachmentKind, type Attachment, type AttachmentKind } from '../../../../shared';
import { assetUrl } from '../../../state/attachments';
import { emitUiEvent } from '../../../state/events';
import { useStore } from '../../../state/store';
import { assetInfoOf, attachmentDisplayName, attachmentSummary, audioKey, canvasAttachmentView, formatDuration, roleLabel } from '../attachmentsView';
import { toggleAudio, useAudioPlayback } from '../audioPlayback';
import { useGraphPrefs } from '../prefs';

const KIND_ICONS: Record<AttachmentKind, typeof ImageOutlined> = {
  image: ImageOutlined,
  sketch: GestureOutlined,
  audio: AudiotrackOutlined,
  video: MovieOutlined,
  text: DescriptionOutlined,
  pdf: PictureAsPdfOutlined,
  other: InsertDriveFileOutlined,
};

/** The icon of an attachment kind (menus, tooltips). */
export function AttachmentKindIcon({ attachment, fontSize = 16 }: { attachment: Attachment; fontSize?: number }) {
  const Icon = KIND_ICONS[attachmentKind({ mime: attachment.mime?.toLowerCase(), file: attachment.file })];
  return <Icon sx={{ fontSize }} />;
}

/** Open the attachment viewer (lightbox / player / preview). */
export function openAttachment(graph: string, nodeId: string, name: string): void {
  emitUiEvent('openAttachment', { graph, nodeId, name });
}

/** Keep a press / double-click inside a node control from dragging the node or editing its action. */
const stop = (e: MouseEvent) => e.stopPropagation();

// ---------------------------------------------------------------------------
// Header badge
// ---------------------------------------------------------------------------

/**
 * Paperclip + count in the node header. The tooltip lists names and roles; a click opens the only
 * attachment, or a small menu to pick one when there are several.
 */
export const AttachmentBadge = memo(function AttachmentBadge({ graph, nodeId, attachments }: { graph: string; nodeId: string; attachments: readonly Attachment[] | undefined }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  if (!attachments || attachments.length === 0) return null;
  const summary = attachmentSummary(attachments);
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (attachments.length === 1) openAttachment(graph, nodeId, attachments[0].name);
    else setAnchor(e.currentTarget);
  };
  const tip = (
    <div className="hlg-attach-tip">
      {attachments.slice(0, 8).map((a, i) => (
        <div key={`${i}:${a.name}`} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '1px 0' }}>
          <AttachmentKindIcon attachment={a} fontSize={14} />
          {/* one line per attachment: a long name ends with an ellipsis instead of wrapping */}
          <span style={{ fontWeight: 600, minWidth: 0, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{attachmentDisplayName(a)}</span>
          <span style={{ opacity: 0.7, flex: 'none' }}>{a.role === 'embed' ? 'embed' : 'reference'}</span>
        </div>
      ))}
      {attachments.length > 8 && <div style={{ opacity: 0.7 }}>… and {attachments.length - 8} more</div>}
      <div style={{ opacity: 0.7, marginTop: 3 }}>{attachments.length === 1 ? 'Click to open' : 'Click to choose one to open'}</div>
    </div>
  );
  return (
    <>
      <Tooltip title={anchor ? '' : tip} placement="top" enterDelay={250} disableInteractive>
        <button
          type="button"
          className="hlg-attach nodrag nopan"
          aria-label={summary}
          aria-haspopup={attachments.length > 1 ? 'menu' : undefined}
          aria-expanded={attachments.length > 1 ? anchor !== null : undefined}
          data-testid="node-attachments"
          onClick={onClick}
          onDoubleClick={stop}
          onPointerDown={stop}
        >
          <AttachFileOutlined />
          {attachments.length}
        </button>
      </Tooltip>
      {anchor && (
        <Menu
          open
          anchorEl={anchor}
          onClose={() => setAnchor(null)}
          slotProps={{ list: { dense: true, 'aria-label': `Attachments of ${nodeId}` } }}
          transitionDuration={{ enter: 80, exit: 40 }}
          onClick={stop}
          onDoubleClick={stop}
        >
          {attachments.map((a, i) => (
            <MenuItem
              key={`${i}:${a.name}`}
              onClick={() => {
                setAnchor(null);
                openAttachment(graph, nodeId, a.name);
              }}
            >
              <ListItemIcon>
                <AttachmentKindIcon attachment={a} fontSize={17} />
              </ListItemIcon>
              <ListItemText primary={attachmentDisplayName(a)} />
              <Typography variant="caption" sx={{ color: 'text.secondary', ml: 2 }}>
                {a.role === 'embed' ? 'embed' : 'reference'}
              </Typography>
            </MenuItem>
          ))}
        </Menu>
      )}
    </>
  );
});

// ---------------------------------------------------------------------------
// Image: thumbnail, sticky image, hover preview
// ---------------------------------------------------------------------------

/**
 * Intrinsic size for an image attachment's `<img>`: the asset's own size scaled to at most 320 px wide
 * (layout knows the ratio before the file loads, so the node does not resize); 320×180 when unknown.
 */
export function thumbSize(width: number | undefined, height: number | undefined): { width: number; height: number } {
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width: 320, height: 180 };
  const w = Math.min(width, 320);
  return { width: w, height: Math.max(1, Math.round((w * height) / width)) };
}

function useAssetInfo(file: string) {
  return useStore((s) => assetInfoOf(s.assets, file));
}

function PreviewTip({ attachment, src }: { attachment: Attachment; src: string }) {
  const info = useAssetInfo(attachment.file);
  const facts = [attachment.role === 'embed' ? 'embed' : 'reference', info?.width && info.height ? `${info.width}×${info.height}` : ''].filter(Boolean).join(' · ');
  const description = attachment.description?.trim();
  return (
    <Box data-testid="thumbnail-preview" sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Box
        component="img"
        src={src}
        alt=""
        decoding="async"
        sx={(t) => ({ display: 'block', maxWidth: 360, maxHeight: 280, minWidth: 120, objectFit: 'contain', borderRadius: '4px', bgcolor: t.palette.mode === 'dark' ? '#1a1a1a' : '#f4f4f4' })}
      />
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'baseline', fontSize: 12 }}>
        <Box component="b" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {attachmentDisplayName(attachment)}
        </Box>
        <Box component="span" sx={{ color: 'text.secondary', flex: 'none' }}>
          {facts}
        </Box>
      </Box>
      {description && <Box sx={{ fontSize: 11.5, color: 'text.secondary', maxWidth: 360, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{description}</Box>}
      <Box sx={{ fontSize: 10.5, color: 'text.secondary' }}>Double-click to open</Box>
    </Box>
  );
}

const PREVIEW_TOOLTIP_SX = {
  p: 0.75,
  maxWidth: 380,
  bgcolor: 'hlg.widget',
  color: 'text.primary',
  border: 1,
  borderColor: 'hlg.widgetBorder',
  boxShadow: 6,
} as const;

/**
 * An image or sketch attachment on the canvas: `thumb` under a node's action, `sticky` as the main
 * content of a comment (fills the note; the note is resizable). Hover → a larger preview; double-click →
 * the viewer.
 */
export const AttachmentImage = memo(function AttachmentImage({ graph, nodeId, attachment, variant }: { graph: string; nodeId: string; attachment: Attachment; variant: 'thumb' | 'sticky' }) {
  const info = useAssetInfo(attachment.file);
  const [broken, setBroken] = useState<string | null>(null);
  const src = assetUrl(attachment.file);
  const failed = broken === src;
  const name = attachmentDisplayName(attachment);
  const sketch = attachmentKind({ mime: attachment.mime?.toLowerCase(), file: attachment.file }) === 'sketch';
  const cls = variant === 'thumb' ? 'hlg-thumb' : 'hlg-sticky-image';
  const size = thumbSize(info?.width, info?.height);
  const box = (
    <div
      className={`${cls} nopan${failed ? ` ${cls}--broken` : ''}`}
      data-testid={variant === 'thumb' ? 'node-thumbnail' : 'sticky-image'}
      data-file={attachment.file}
      onDoubleClick={(e) => {
        e.stopPropagation();
        openAttachment(graph, nodeId, attachment.name);
      }}
    >
      {failed ? (
        <span className={`${cls}__missing`}>
          <HideImageOutlined sx={{ fontSize: 18 }} /> {name} is missing
        </span>
      ) : (
        <img
          src={src}
          alt={`${sketch ? 'Sketch' : 'Image'}: ${name}`}
          loading="lazy"
          decoding="async"
          draggable={false}
          width={size.width}
          height={size.height}
          onError={() => setBroken(src)}
        />
      )}
    </div>
  );
  if (failed) return box;
  return (
    <Tooltip
      title={<PreviewTip attachment={attachment} src={src} />}
      placement={variant === 'thumb' ? 'right-start' : 'right'}
      enterDelay={400}
      enterNextDelay={250}
      disableInteractive
      slotProps={{ tooltip: { sx: PREVIEW_TOOLTIP_SX } }}
    >
      {box}
    </Tooltip>
  );
});

// ---------------------------------------------------------------------------
// Inline audio
// ---------------------------------------------------------------------------

/** Play / pause an audio attachment in place (one audio at a time across the app). */
export const AudioRow = memo(function AudioRow({ graph, nodeId, attachment }: { graph: string; nodeId: string; attachment: Attachment }) {
  const key = audioKey(graph, nodeId, attachment.name);
  const playing = useAudioPlayback((s) => s.playing === key);
  const duration = useStore((s) => assetInfoOf(s.assets, attachment.file)?.duration);
  // known to be missing (the asset list is known and lacks the file): nothing to play, like the Inspector
  const missing = useStore((s) => s.assets !== null && !Object.hasOwn(s.assets, attachment.file));
  const name = attachmentDisplayName(attachment);
  const time = formatDuration(duration);
  if (missing) {
    return (
      <button
        type="button"
        className="hlg-audio hlg-audio--missing nodrag nopan"
        aria-label={`${name} is missing — open it to replace the file`}
        title={`${name}: the file is missing. Click to open it and replace the file.`}
        data-testid="node-audio"
        data-missing="true"
        onClick={(e) => {
          e.stopPropagation();
          openAttachment(graph, nodeId, attachment.name);
        }}
        onDoubleClick={stop}
        onPointerDown={stop}
      >
        <span className="hlg-audio__button" aria-hidden>
          <VolumeOffOutlined />
        </span>
        <span className="hlg-audio__name">{name}</span>
        <span className="hlg-audio__time">missing</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`hlg-audio nodrag nopan${playing ? ' hlg-audio--playing' : ''}`}
      aria-label={`${playing ? 'Pause' : 'Play'} ${name}`}
      aria-pressed={playing}
      title={`${name} — ${roleLabel(attachment.role)}${attachment.description?.trim() ? `\n${attachment.description.trim()}` : ''}`}
      data-testid="node-audio"
      onClick={(e) => {
        e.stopPropagation();
        toggleAudio(key, assetUrl(attachment.file), name);
      }}
      onDoubleClick={stop}
      onPointerDown={stop}
    >
      <span className="hlg-audio__button" aria-hidden>
        {playing ? <PauseRounded /> : <PlayArrowRounded />}
      </span>
      <span className="hlg-audio__name">{name}</span>
      {playing && (
        <span className="hlg-audio__eq" aria-hidden>
          <i />
          <i />
          <i />
        </span>
      )}
      {time && <span className="hlg-audio__time">{time}</span>}
    </button>
  );
});

// ---------------------------------------------------------------------------
// The strip under a node's action
// ---------------------------------------------------------------------------

/**
 * Thumbnail (when "Show attachment thumbnails" is on) and audio rows of a node; nothing when the node
 * has neither.
 */
export function NodeAttachments({ graph, nodeId, attachments }: { graph: string; nodeId: string; attachments: readonly Attachment[] | undefined }) {
  const thumbnails = useGraphPrefs((s) => s.thumbnails);
  const view = canvasAttachmentView(attachments);
  const showThumb = thumbnails && view.visual !== null;
  if (!showThumb && view.audios.length === 0) return null;
  const rows: ReactNode[] = view.audios.map((a, i) => <AudioRow key={`${i}:${a.name}`} graph={graph} nodeId={nodeId} attachment={a} />);
  return (
    <div className="hlg-node__attachments">
      {showThumb && view.visual && <AttachmentImage graph={graph} nodeId={nodeId} attachment={view.visual} variant="thumb" />}
      {rows}
      {view.moreAudios > 0 && <div className="hlg-audio-more">+{view.moreAudios} more audio</div>}
    </div>
  );
}
