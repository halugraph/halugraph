/**
 * Inspector → Attachments (spec §12 UI): the node's attached files — sketches, screenshots, mood
 * boards, example sounds (references for the agent) and the files the app ships (embeds).
 *
 * Each row: a thumbnail (click → viewer; audio → play / pause inline), the name (inline rename, unique
 * per node), the kind and size, the role toggle (embed only where the node type accepts the file, unless
 * already set), a description the agent reads (one typing burst = one undo step), and a menu with Open,
 * Edit sketch, Replace file…, Move up / down (also Alt+↑ / Alt+↓), Download and Remove (asks first for an
 * embed). Add files with the header buttons (file picker, record audio, take photo, sketch), by dropping
 * files on the section, or by pasting (Ctrl+V) anywhere in the node's Inspector (`useAttachmentPaste`).
 * Uploads to this node show inline progress; the node type's hint is the helper text.
 */
import { useCallback, useId, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { Box, ButtonBase, Divider, IconButton, LinearProgress, Link, ListItemIcon, ListItemText, Menu, MenuItem, TextField, ToggleButton, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useShallow } from 'zustand/react/shallow';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CloseIcon from '@mui/icons-material/Close';
import DownloadIcon from '@mui/icons-material/Download';
import DrawIcon from '@mui/icons-material/Draw';
import MicNoneIcon from '@mui/icons-material/MicNone';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import OpenInFullIcon from '@mui/icons-material/OpenInFull';
import PauseIcon from '@mui/icons-material/Pause';
import PhotoCameraOutlinedIcon from '@mui/icons-material/PhotoCameraOutlined';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import SwapHorizIcon from '@mui/icons-material/SwapHoriz';
import UploadFileOutlinedIcon from '@mui/icons-material/UploadFileOutlined';
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined';
import {
  COMMENT_TYPE,
  acceptsMime,
  moveAttachment,
  removeAttachment,
  updateAttachment,
  type Attachment,
  type AttachmentRole,
  type GraphNode,
  type NodeTypeDef,
} from '../../../shared';
import { AttachmentThumb } from '../../attachments/AttachmentThumb';
import { openCapture } from '../../attachments/capture/captureState';
import { BIG_ATTACHMENT_BYTES, formatBytes, kindOf, metaLine, namePastedFile, originalName, ROLE_TEXT, useAssetInfo, useAssetMissing } from '../../attachments/model';
import { pickFiles } from '../../attachments/pickFiles';
import { canCancelUpload, cancelUpload, overallProgress, useUploads, type UploadEntry } from '../../attachments/uploads';
import { audioKey } from '../../editors/graph/attachmentsView';
import { toggleAudio, useAudioPlayback } from '../../editors/graph/audioPlayback';
import { assetUrl, attachFiles, dragHasFiles, filesFromDataTransfer, replaceAttachmentFile } from '../../state/attachments';
import { claimFileDrop } from '../../attachments/fileDropGuard';
import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { showDialog } from '../../state/ui';
import { CommitField } from './fields';
import { Section } from './Section';

const NO_UPLOADS: UploadEntry[] = [];

function edit(graph: string, fn: Parameters<ReturnType<typeof useStore.getState>['updateGraph']>[1], coalesce?: string) {
  useStore.getState().updateGraph(graph, fn, coalesce ? { coalesce } : undefined);
}

/** Whether a paste should attach files instead of pasting text into the focused field. */
function pasteAttaches(e: ClipboardEvent<HTMLElement>): File[] {
  const files = filesFromDataTransfer(e.clipboardData).map(namePastedFile);
  if (files.length === 0) return [];
  const target = e.target instanceof HTMLElement ? e.target : null;
  const inField = !!target?.closest('input, textarea, [contenteditable="true"], .cm-editor');
  const text = e.clipboardData?.getData('text/plain') ?? '';
  // Copying a file in a file manager also puts its name on the clipboard: in a text field, text wins.
  return inField && text.trim() !== '' ? [] : files;
}

/**
 * Ctrl+V of images / files anywhere in the node's Inspector attaches them (spec §12). Put the returned
 * handler on the node view's root; plain text pastes into fields are left alone.
 */
export function useAttachmentPaste(graph: string, nodeId: string) {
  return useCallback(
    (e: ClipboardEvent<HTMLElement>) => {
      const files = pasteAttaches(e);
      if (files.length === 0) return;
      e.preventDefault();
      void attachFiles(graph, nodeId, files);
    },
    [graph, nodeId],
  );
}

/** The helper line under the section title: the node type's hint and what it embeds. */
function hintText(node: GraphNode, def: NodeTypeDef | undefined): string {
  if (node.type === COMMENT_TYPE) return 'Pin screenshots, sketches or sounds to the canvas — the agent sees them as references.';
  const h = def?.attachments;
  const accepts = h?.accepts?.length ? `Embeds ${h.accepts.join(', ')}.` : '';
  if (h?.hint) return [h.hint.replace(/\.?$/, '.'), accepts].filter(Boolean).join(' ');
  return 'Sketches, screenshots or sounds that show the agent what you mean.';
}

export interface AttachmentsSectionProps {
  graph: string;
  node: GraphNode;
  def: NodeTypeDef | undefined;
}

/** The Attachments section of a single node's Inspector. */
export function AttachmentsSection({ graph, node, def }: AttachmentsSectionProps) {
  const list = node.attachments ?? [];
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [over, setOver] = useState(false);
  const uploads = useUploads(useShallow((s) => (s.uploads.some((u) => u.target?.graph === graph && u.target.nodeId === node.id) ? s.uploads.filter((u) => u.target?.graph === graph && u.target.nodeId === node.id) : NO_UPLOADS)));

  const add = (files: File[]) => {
    if (files.length > 0) void attachFiles(graph, node.id, files);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!over) setOver(true);
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    const next = e.relatedTarget instanceof Node ? e.relatedTarget : null;
    if (!next || !e.currentTarget.contains(next)) setOver(false);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    setOver(false);
    const files = filesFromDataTransfer(e.dataTransfer);
    if (files.length === 0) return;
    e.preventDefault();
    claimFileDrop(e.nativeEvent);
    add(files);
  };

  /** After a row went away: focus the row now at that index, else the previous one, else the add button. */
  const focusAfterRemove = (index: number) => {
    requestAnimationFrame(() => {
      const rows = listRef.current?.querySelectorAll<HTMLElement>('[data-attachment-open]');
      const el = rows?.[Math.min(index, (rows?.length ?? 1) - 1)] ?? document.querySelector<HTMLElement>(`[data-attachments-add="${CSS.escape(node.id)}"]`);
      el?.focus();
    });
  };

  const headerAction = (label: string, icon: ReactNode, run: () => void, extra: Record<string, string> = {}) => (
    <Tooltip title={label}>
      <IconButton aria-label={label} onClick={run} {...extra}>
        {icon}
      </IconButton>
    </Tooltip>
  );

  return (
    <Box
      data-testid="attachments-section"
      data-drop-target={over ? 'true' : undefined}
      onDragOver={onDragOver}
      onDragEnter={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      sx={(t) => ({
        position: 'relative',
        outline: over ? `2px dashed ${t.palette.primary.main}` : 'none',
        outlineOffset: -3,
        bgcolor: over ? alpha(t.palette.primary.main, 0.06) : 'transparent',
        transition: 'background-color 120ms',
      })}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        aria-hidden
        tabIndex={-1}
        data-testid="attachment-input"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = '';
          add(files);
        }}
      />
      <Section
        id="attachments"
        title="Attachments"
        count={list.length > 0 ? list.length : undefined}
        actions={
          <>
            {headerAction('Add files…', <AttachFileIcon sx={{ fontSize: 16, transform: 'rotate(45deg)' }} />, () => inputRef.current?.click(), { 'data-attachments-add': node.id })}
            {headerAction('Record audio…', <MicNoneIcon sx={{ fontSize: 16 }} />, () => openCapture('audio', graph, node.id))}
            {headerAction('Take photo…', <PhotoCameraOutlinedIcon sx={{ fontSize: 16 }} />, () => openCapture('photo', graph, node.id))}
            {headerAction('Sketch…', <DrawIcon sx={{ fontSize: 16 }} />, () => emitUiEvent('openSketch', { graph, nodeId: node.id }))}
          </>
        }
      >
        <Typography variant="caption" component="div" data-testid="attachments-hint" sx={{ color: 'text.secondary', lineHeight: 1.4, mb: list.length || uploads.length ? 1 : 0.75 }}>
          {hintText(node, def)}
        </Typography>
        <Box ref={listRef} role="list" aria-label={`Attachments of ${node.id}`} sx={{ display: 'grid', gap: 0.5 }}>
          {list.map((a, i) => (
            <AttachmentRow key={`${i}:${a.file}`} graph={graph} node={node} def={def} attachment={a} index={i} count={list.length} onRemoved={() => focusAfterRemove(i)} />
          ))}
          {uploads.map((u) => (
            <UploadRow key={u.id} upload={u} />
          ))}
        </Box>
        <ButtonBase
          onClick={() => inputRef.current?.click()}
          aria-label="Add files: choose, drop or paste"
          sx={(t) => ({
            mt: list.length || uploads.length ? 1 : 0,
            width: '100%',
            display: 'flex',
            gap: 1,
            justifyContent: 'center',
            alignItems: 'center',
            py: list.length ? 0.75 : 1.5,
            px: 1,
            border: `1px dashed ${over ? t.palette.primary.main : t.palette.hlg.inputBorder}`,
            borderRadius: 1,
            color: over ? 'primary.main' : 'text.secondary',
            fontSize: 12,
            textAlign: 'center',
            '&:hover': { borderColor: t.palette.primary.main, color: 'text.primary', bgcolor: 'action.hover' },
            '&.Mui-focusVisible': { outline: `1px solid ${t.palette.primary.main}`, outlineOffset: 1 },
          })}
          data-testid="attachments-dropzone"
        >
          <UploadFileOutlinedIcon sx={{ fontSize: 16 }} />
          <span>{over ? 'Drop to attach' : list.length ? 'Drop, paste (Ctrl+V) or browse…' : 'Drop files here, paste a screenshot (Ctrl+V) or browse…'}</span>
        </ButtonBase>
      </Section>
    </Box>
  );
}

function UploadRow({ upload }: { upload: UploadEntry }) {
  const pct = Math.round(overallProgress([upload]) * 100);
  const cancellable = canCancelUpload(upload.id);
  return (
    <Box role="listitem" data-testid="attachment-uploading" sx={{ display: 'grid', gridTemplateColumns: '44px minmax(0,1fr) auto', columnGap: 1, alignItems: 'center', py: 0.5 }}>
      <Box sx={{ width: 44, height: 44, borderRadius: 1, border: 1, borderColor: 'hlg.border', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'text.secondary' }}>
        <UploadFileOutlinedIcon sx={{ fontSize: 20 }} />
      </Box>
      <Box sx={{ minWidth: 0 }}>
        <Typography sx={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{upload.name}</Typography>
        <LinearProgress variant="determinate" value={pct} aria-label={`Uploading ${upload.name}`} sx={{ my: 0.5, height: 3, borderRadius: 1 }} />
        <Typography variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
          Uploading… {formatBytes(upload.loaded)} / {formatBytes(upload.total)}
        </Typography>
      </Box>
      {cancellable ? (
        <Tooltip title="Cancel upload">
          <IconButton aria-label={`Cancel uploading ${upload.name}`} onClick={() => cancelUpload(upload.id)}>
            <CloseIcon sx={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
      ) : (
        <span />
      )}
    </Box>
  );
}

interface RowProps {
  graph: string;
  node: GraphNode;
  def: NodeTypeDef | undefined;
  attachment: Attachment;
  index: number;
  count: number;
  onRemoved(): void;
}

function AttachmentRow({ graph, node, def, attachment: a, index, count, onRemoved }: RowProps) {
  const kind = kindOf(a);
  const info = useAssetInfo(a.file);
  const missing = useAssetMissing(a.file);
  const url = assetUrl(a.file);
  const key = audioKey(graph, node.id, a.name);
  const playing = useAudioPlayback((s) => s.playing === key);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const openRef = useRef<HTMLButtonElement | null>(null);
  const descId = useId();
  const canEmbed = a.role === 'embed' || (!!a.mime && acceptsMime(def?.attachments, a.mime));
  const big = (info?.size ?? 0) > BIG_ATTACHMENT_BYTES;
  const others = (node.attachments ?? []).filter((x) => x !== a).map((x) => x.name.toLowerCase());

  const open = () => emitUiEvent('openAttachment', { graph, nodeId: node.id, name: a.name });
  const move = (to: number) => {
    if (to < 0 || to >= count) return;
    edit(graph, (g) => moveAttachment(g, node.id, a.name, to));
    // (compare the attribute itself: CSS.escape turns the U+0000 separator into U+FFFD, so a selector never matches)
    const key = `${node.id}\u0000${a.name}`;
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>('[data-attachment-open]')].find((el) => el.dataset.attachmentOpen === key)?.focus());
  };
  const setRole = (role: AttachmentRole) => {
    if (role !== a.role) edit(graph, (g) => updateAttachment(g, node.id, a.name, { role }));
  };
  const remove = async () => {
    if (a.role === 'embed') {
      const res = await showDialog({
        title: `Remove “${a.name}”?`,
        markdown: `The app ships this file (**embed**): code that reads \`ctx.attachment(${JSON.stringify(a.name)})\` stops working after the next compile. You can undo this with Ctrl+Z.`,
        actions: ['Cancel', 'Remove'],
      });
      if (res.action !== 'Remove') return;
    }
    edit(graph, (g) => removeAttachment(g, node.id, a.name));
    onRemoved();
  };
  const replace = async () => {
    const [file] = await pickFiles({ multiple: false, ...(a.mime ? { accept: `${a.mime.split('/')[0]}/*,${a.mime}` } : {}) });
    if (!file) return;
    await replaceAttachmentFile(graph, node.id, a.name, file, file.name).catch(() => {
      // notified by replaceAttachmentFile
    });
  };
  const onRowKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    move(index + (e.key === 'ArrowUp' ? -1 : 1));
  };
  const onThumbKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      void remove();
    }
  };
  const onThumbClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (kind === 'audio' && !missing) toggleAudio(key, url, a.name);
    else open();
  };
  const validateName = (text: string) => {
    const t = text.trim();
    if (!t) return 'A name is needed (the agent and ctx.attachment() use it).';
    if (others.includes(t.toLowerCase())) return `Another attachment of this node is called “${t}”.`;
    return null;
  };
  const menuItem = (label: string, icon: ReactNode, run: () => void, opts: { disabled?: boolean; danger?: boolean } = {}) => (
    <MenuItem
      disabled={opts.disabled}
      onClick={() => {
        setMenu(null);
        run();
      }}
      sx={opts.danger ? { color: 'error.main' } : undefined}
    >
      <ListItemIcon sx={opts.danger ? { color: 'error.main' } : undefined}>{icon}</ListItemIcon>
      <ListItemText>{label}</ListItemText>
    </MenuItem>
  );

  return (
    <Box
      role="listitem"
      data-testid="attachment-row"
      data-name={a.name}
      data-role={a.role}
      data-kind={kind}
      onKeyDown={onRowKeyDown}
      sx={{
        display: 'grid',
        gridTemplateColumns: '44px minmax(0, 1fr) auto',
        gridTemplateRows: 'auto auto auto',
        columnGap: 1,
        rowGap: 0.25,
        alignItems: 'center',
        p: 0.5,
        mx: -0.5,
        borderRadius: 1,
        '&:hover, &:focus-within': { bgcolor: 'action.hover' },
        '&:hover .hlg-att-more, &:focus-within .hlg-att-more': { opacity: 1 },
      }}
    >
      <ButtonBase
        ref={openRef}
        onClick={onThumbClick}
        onKeyDown={onThumbKey}
        data-attachment-open={`${node.id}\u0000${a.name}`}
        aria-label={kind === 'audio' && !missing ? `${playing ? 'Pause' : 'Play'} ${a.name}` : `Open ${a.name}`}
        aria-describedby={descId}
        sx={(t) => ({
          gridRow: '1 / span 2',
          gridColumn: 1,
          alignSelf: 'start',
          borderRadius: 1,
          position: 'relative',
          '&.Mui-focusVisible': { outline: `2px solid ${t.palette.primary.main}`, outlineOffset: 1 },
          '&:hover .hlg-att-play': { opacity: 1 },
        })}
      >
        <AttachmentThumb attachment={a} missing={missing} />
        {kind === 'audio' && !missing && (
          <Box
            className="hlg-att-play"
            aria-hidden
            sx={(t) => ({
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: 24,
              height: 24,
              ml: '-12px',
              mt: '-12px',
              borderRadius: '50%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              bgcolor: playing ? t.palette.success.main : alpha(t.palette.hlg.editor, 0.8),
              color: playing ? t.palette.getContrastText(t.palette.success.main) : 'text.primary',
              boxShadow: '0 1px 4px rgba(0,0,0,0.3)',
              opacity: playing ? 1 : 0.9,
              transition: 'opacity 100ms, background-color 100ms',
            })}
          >
            {playing ? <PauseIcon sx={{ fontSize: 16 }} /> : <PlayArrowIcon sx={{ fontSize: 17 }} />}
          </Box>
        )}
      </ButtonBase>
      <Box sx={{ gridColumn: 2, minWidth: 0 }}>
        <CommitField
          bare
          label={`Attachment name ${a.name}`}
          value={a.name}
          validate={validateName}
          helper={a.role === 'embed' ? () => 'The app reads it by this name: ctx.attachment(name).' : undefined}
          onCommit={(text) => edit(graph, (g) => updateAttachment(g, node.id, a.name, { name: text.trim() }))}
        />
      </Box>
      <Box sx={{ gridColumn: 3, gridRow: 1, display: 'flex', alignItems: 'center' }}>
        <Tooltip title={kind === 'audio' && !missing ? 'Open in the viewer' : 'Open'}>
          <IconButton className="hlg-att-more" aria-label={`View ${a.name}`} onClick={open} sx={{ opacity: 0, transition: 'opacity 100ms' }}>
            <OpenInFullIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
        <Tooltip title="More actions">
          <IconButton aria-label={`More actions for ${a.name}`} aria-haspopup="menu" onClick={(e) => setMenu(e.currentTarget)}>
            <MoreVertIcon sx={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
      </Box>
      <Box id={descId} sx={{ gridColumn: 2, gridRow: 2, minWidth: 0, display: 'flex', alignItems: 'center', gap: 0.5, px: '6px' }}>
        {missing ? (
          <>
            <Typography variant="caption" sx={{ color: 'error.main', fontWeight: 600, whiteSpace: 'nowrap' }} data-testid="attachment-missing">
              Missing file
            </Typography>
            <Link
              component="button"
              type="button"
              variant="caption"
              underline="hover"
              onClick={() => void replace()}
              aria-label={`Replace the missing file of ${a.name}`}
              sx={{ whiteSpace: 'nowrap', fontWeight: 600 }}
            >
              Replace…
            </Link>
          </>
        ) : (
          <Typography variant="caption" title={metaLine(a, info)} sx={{ color: 'text.secondary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} data-testid="attachment-meta">
            {metaLine(a, info)}
          </Typography>
        )}
        {big && (
          <Tooltip title={`Big file (over ${formatBytes(BIG_ATTACHMENT_BYTES)}): every version stays in the project’s git history. Consider Git LFS.`}>
            <WarningAmberOutlinedIcon aria-label="Big file" sx={{ fontSize: 14, color: 'warning.main' }} />
          </Tooltip>
        )}
      </Box>
      <Box sx={{ gridColumn: 3, gridRow: 2, justifySelf: 'end' }}>
        <RoleToggle name={a.name} role={a.role} canEmbed={canEmbed} mime={a.mime} type={node.type} onChange={setRole} />
      </Box>
      <Box sx={{ gridColumn: '2 / span 2', gridRow: 3, minWidth: 0 }}>
        <DescriptionField graph={graph} nodeId={node.id} attachment={a} kind={kind} />
      </Box>
      <Menu anchorEl={menu} open={menu !== null} onClose={() => setMenu(null)} slotProps={{ list: { dense: true, 'aria-label': `Actions for ${a.name}` } }}>
        {menuItem('Open', <OpenInFullIcon sx={{ fontSize: 16 }} />, open)}
        {kind === 'sketch' && menuItem('Edit sketch', <DrawIcon sx={{ fontSize: 16 }} />, () => emitUiEvent('openSketch', { graph, nodeId: node.id, name: a.name }))}
        {kind === 'image' && !missing && menuItem('Draw over it…', <DrawIcon sx={{ fontSize: 16 }} />, () => emitUiEvent('openSketch', { graph, nodeId: node.id, name: a.name }))}
        {menuItem('Replace file…', <SwapHorizIcon sx={{ fontSize: 16 }} />, () => void replace())}
        {menuItem('Move up', <ArrowUpwardIcon sx={{ fontSize: 16 }} />, () => move(index - 1), { disabled: index === 0 })}
        {menuItem('Move down', <ArrowDownwardIcon sx={{ fontSize: 16 }} />, () => move(index + 1), { disabled: index === count - 1 })}
        {!missing && (
          <MenuItem component="a" href={url} download={originalName(a.file)} onClick={() => setMenu(null)}>
            <ListItemIcon>
              <DownloadIcon sx={{ fontSize: 16 }} />
            </ListItemIcon>
            <ListItemText>Download</ListItemText>
          </MenuItem>
        )}
        <Divider />
        {menuItem('Remove', <CloseIcon sx={{ fontSize: 16 }} />, () => void remove(), { danger: true })}
      </Menu>
    </Box>
  );
}

function RoleToggle({ name, role, canEmbed, mime, type, onChange }: { name: string; role: AttachmentRole; canEmbed: boolean; mime?: string; type: string; onChange(r: AttachmentRole): void }) {
  const embedTip = canEmbed ? ROLE_TEXT.embed.long : `A ${type} node does not use ${mime ?? 'this kind of file'} in the app — it can only guide the agent.`;
  const button = (value: AttachmentRole, label: string, aria: string, disabled = false) => (
    <ToggleButton
      value={value}
      size="small"
      selected={role === value}
      disabled={disabled}
      aria-label={aria}
      onChange={() => onChange(value)}
      sx={(t) => ({
        py: 0,
        px: 0.75,
        height: 20,
        fontSize: 10.5,
        lineHeight: 1,
        textTransform: 'none',
        fontWeight: 600,
        letterSpacing: '.02em',
        color: 'text.secondary',
        '&.Mui-selected, &.Mui-selected:hover': {
          color: value === 'embed' ? t.palette.primary.main : t.palette.text.primary,
          bgcolor: value === 'embed' ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.22 : 0.12) : t.palette.action.selected,
          borderColor: value === 'embed' ? alpha(t.palette.primary.main, 0.6) : undefined,
          zIndex: 1,
        },
        ...(value === 'reference' ? { borderTopRightRadius: 0, borderBottomRightRadius: 0 } : { borderTopLeftRadius: 0, borderBottomLeftRadius: 0, ml: '-1px' }),
      })}
    >
      {label}
    </ToggleButton>
  );
  return (
    <Box role="group" aria-label={`Role of ${name}`} sx={{ display: 'inline-flex' }} data-testid="attachment-role">
      <Tooltip title={ROLE_TEXT.reference.long}>{button('reference', 'Reference', `${name}: reference for the agent`)}</Tooltip>
      <Tooltip title={embedTip}>
        <span style={{ display: 'inline-flex' }}>{button('embed', 'Embed', `${name}: embed in the app`, !canEmbed)}</span>
      </Tooltip>
    </Box>
  );
}

function DescriptionField({ graph, nodeId, attachment: a, kind }: { graph: string; nodeId: string; attachment: Attachment; kind: string }) {
  const value = a.description ?? '';
  const set = (text: string) => edit(graph, (g) => updateAttachment(g, nodeId, a.name, { description: text === '' ? undefined : text }), `attdesc:${nodeId}:${a.name}`);
  return (
    <TextField
      value={value}
      onChange={(e) => set(e.target.value)}
      onBlur={() => {
        if (value !== value.trim()) set(value.trim());
      }}
      placeholder={kind === 'audio' ? 'Describe the sound — the agent cannot hear it' : 'What does it show? The agent reads this'}
      multiline
      minRows={1}
      maxRows={6}
      fullWidth
      slotProps={{ htmlInput: { 'aria-label': `Description of ${a.name}`, spellCheck: true } }}
      sx={{
        '& .MuiInputBase-root': { py: '2px', px: '6px', fontSize: 12, lineHeight: 1.4, color: 'text.primary', bgcolor: 'transparent' },
        '& .MuiInputBase-input::placeholder': { color: 'text.secondary', opacity: 1, fontStyle: 'italic' },
        '& .MuiOutlinedInput-root:not(:hover):not(.Mui-focused) .MuiOutlinedInput-notchedOutline': { borderColor: 'transparent' },
      }}
    />
  );
}
