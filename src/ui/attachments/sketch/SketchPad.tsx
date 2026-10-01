/**
 * The sketch pad dialog (spec §12 "Sketch…"): opens a new sketch for a node or an existing sketch
 * attachment, lets the artist draw, and saves a PNG `<name>.sketch.png` whose iTXt chunk keeps the
 * editable strokes. Opened by SketchPadHost on the `openSketch` UI event.
 *
 * Keys (the pad's own handler on the dialog — never a global listener): tool letters (V P M E L A R O
 * T), 1–8 colours, [ ] width, Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo / redo, Ctrl+A select all, Delete
 * removes the selection, Esc deselects → closes (asks when there are unsaved changes). Ctrl+V pastes a
 * picture as the background to trace over. Ctrl+S / Ctrl+Enter save the sketch.
 *
 * Key scope: the whole dialog (root, margin, backdrop) and every popup it opens (Background menu, the
 * paper-size list, the prompts) carry `MODAL_KEYSCOPE_PROPS`, so the project's global keys (Save,
 * Compile, Quick open …) never run behind the pad; the pad also swallows those keys so the browser's own
 * meaning (reload, "Save page as", print) cannot lose the drawing. Loading and editing are ONE dialog, so
 * the focus never falls back to the page behind while the sketch loads.
 */
import { MODAL_KEYSCOPE_PROPS, findCommandForEvent } from '../../commands/keybindings';
import {
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  ListItemIcon,
  ListItemText,
  ListSubheader,
  Menu,
  MenuItem,
  Select,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import { useShallow } from 'zustand/react/shallow';
import AspectRatioIcon from '@mui/icons-material/AspectRatio';
import CloseIcon from '@mui/icons-material/Close';
import DrawIcon from '@mui/icons-material/Draw';
import ImageIcon from '@mui/icons-material/ImageOutlined';
import LayersClearIcon from '@mui/icons-material/LayersClear';
import UploadIcon from '@mui/icons-material/FileUploadOutlined';
import WallpaperIcon from '@mui/icons-material/Wallpaper';
import ContentPasteIcon from '@mui/icons-material/ContentPaste';
import type { Attachment } from '../../../shared/types';
import { isTextInputTarget } from '../../commands/keybindings';
import { IS_MAC, matchKeybinding, parseKeybinding } from '../../commands/registry';
import { assetUrl } from '../../state/attachments';
import { useStore } from '../../state/store';
import { notify } from '../../state/ui';
import { blobToImage, exportSketchPng, imageToBackground, loadImage, naturalSize, type BackgroundSource } from './dom';
import { currentSketch, editorReducer, initialEditorState, isDirty, type EditorState } from './editorState';
import { PALETTE, PAPER_COLORS, SIZE_PRESETS, presetOf, type Paper, type Sketch } from './model';
import { defaultSessionDeps, findNode, openSketch, saveSketch, sketchNameProblem, type OpenedSketch, type SessionDeps, type SketchTarget } from './session';
import { SketchStage } from './SketchStage';
import { BrushBar, TOOL_BY_KEY, ToolRail } from './tools';

/** Replaceable I/O (tests inject fakes; jsdom cannot encode PNGs or decode images). */
export interface SketchPadIo {
  session: SessionDeps;
  /** The finished file: pixels + JSON chunk. */
  exportPng: (sketch: Sketch, background: CanvasImageSource | null) => Promise<Uint8Array>;
  /** A pasted / dropped / picked / attached picture → a self-contained background. */
  toBackground: (blob: Blob) => Promise<BackgroundSource>;
  /** Decode the background for drawing. */
  decodeImage: (src: string) => Promise<CanvasImageSource>;
}

export const defaultPadIo: SketchPadIo = {
  session: defaultSessionDeps,
  exportPng: (sketch, bg) => exportSketchPng(sketch, bg),
  toBackground: async (blob) => imageToBackground(await blobToImage(blob)),
  decodeImage: (src) => loadImage(src),
};

export interface SketchPadProps {
  target: SketchTarget;
  /** The pad is done. `saved`: it attached / saved the sketch (the graph changed), else it was closed. */
  onClose: (saved?: boolean) => void;
  io?: SketchPadIo;
}

/** The loading / error state: a small dialog (the same Dialog grows into the pad when ready). */
const SMALL_PAPER_SX = { width: 'min(444px, calc(100vw - 32px))', maxWidth: 'none', m: 0 } as const;

const PAPER_SX = {
  width: 'min(1480px, calc(100vw - 32px))',
  height: 'min(980px, calc(100vh - 32px))',
  maxWidth: 'none',
  maxHeight: 'none',
  m: 0,
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
} as const;

/** What the editor plugs into the one pad Dialog (keys, paste, close requests). */
interface PadHandlers {
  onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  onPaste: (e: ReactClipboardEvent<HTMLElement>) => void;
  onClose: (reason: 'escapeKeyDown' | 'backdropClick') => void;
}

/**
 * Global commands (Save, Compile, Quick open …) must neither run behind the pad (the key scope sees to
 * that) nor fall through to the browser (F5 reload, Ctrl+S "Save page as", Ctrl+P print). Returns true
 * when the key was swallowed.
 */
function swallowGlobalKey(e: ReactKeyboardEvent<HTMLElement>): boolean {
  if (e.defaultPrevented || !findCommandForEvent(e, { isMac: IS_MAC, inTextInput: isTextInputTarget(e.target) })) return false;
  e.preventDefault();
  return true;
}

/** Loads the requested sketch, then shows the editor (or why it cannot open) — in ONE Dialog. */
export function SketchPad({ target, onClose, io = defaultPadIo }: SketchPadProps) {
  const [phase, setPhase] = useState<{ kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; opened: OpenedSketch }>({ kind: 'loading' });
  const titleId = useId();
  const handlers = useRef<PadHandlers | null>(null);

  useEffect(() => {
    let alive = true;
    openSketch(target, io.session).then(
      (opened) => alive && setPhase({ kind: 'ready', opened }),
      (e: unknown) => alive && setPhase({ kind: 'error', message: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      alive = false;
    };
    // The target is fixed for the pad's lifetime (the host remounts it with a new key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ready = phase.kind === 'ready';
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (handlers.current) handlers.current.onKeyDown(e);
    else swallowGlobalKey(e);
  };
  const onPaste = (e: ReactClipboardEvent<HTMLElement>) => handlers.current?.onPaste(e);
  const onPadClose = (_e: unknown, reason: 'escapeKeyDown' | 'backdropClick') => {
    if (handlers.current) handlers.current.onClose(reason);
    else onClose();
  };

  return (
    <Dialog
      open
      onClose={onPadClose}
      aria-labelledby={titleId}
      maxWidth={false}
      slotProps={{ root: { ...MODAL_KEYSCOPE_PROPS, onKeyDown, onPaste }, paper: { sx: ready ? PAPER_SX : SMALL_PAPER_SX } }}
    >
      {phase.kind === 'ready' ? (
        <SketchEditor target={target} opened={phase.opened} onClose={onClose} io={io} titleId={titleId} handlersRef={handlers} />
      ) : (
        <>
          <DialogTitle id={titleId} sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 15 }}>
            <DrawIcon sx={{ fontSize: 20, color: 'primary.main' }} /> {phase.kind === 'loading' ? 'Opening the sketch pad…' : 'The sketch cannot be opened'}
          </DialogTitle>
          <DialogContent>
            {phase.kind === 'loading' ? (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 2 }} role="status">
                <CircularProgress size={20} />
                <Typography sx={{ fontSize: 13 }}>Opening the sketch…</Typography>
              </Box>
            ) : (
              <Alert severity="error" sx={{ fontSize: 13 }}>
                {phase.message}
              </Alert>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => onClose()}>Close</Button>
          </DialogActions>
        </>
      )}
    </Dialog>
  );
}

/** The decoded background image for the current background src (null while decoding / none). */
function useBackgroundImage(src: string | undefined, decode: SketchPadIo['decodeImage']): CanvasImageSource | null {
  const [img, setImg] = useState<{ src: string; image: CanvasImageSource } | null>(null);
  useEffect(() => {
    if (!src || img?.src === src) return;
    let alive = true;
    decode(src).then(
      (image) => alive && setImg({ src, image }),
      () => alive && notify('The background picture could not be shown.', 'warning', { title: 'Sketch' }),
    );
    return () => {
      alive = false;
    };
  }, [src, decode, img?.src]);
  return src && img?.src === src ? img.image : null;
}

const isImageAttachment = (a: Attachment) => (a.mime ?? '').startsWith('image/') || /\.(png|jpe?g|gif|webp|svg)$/i.test(a.file);

/**
 * The pad key of an event, lower-case: `e.key` when it is one of the pad's keys (a Latin letter, a
 * digit, [ or ]), else the physical key (`e.code`) — so tools, colours and widths also work on Cyrillic /
 * Greek layouts, AZERTY digits and the German [ ] keys. A typed Latin letter always wins (QWERTZ "z").
 */
export function padKey(e: { key: string; code?: string }): string {
  if (/^[a-z0-9[\]]$/i.test(e.key)) return e.key.toLowerCase();
  const code = e.code ?? '';
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (code === 'BracketLeft') return '[';
  if (code === 'BracketRight') return ']';
  return e.key;
}

const KEYS = {
  undo: parseKeybinding('Ctrl+Z')!,
  redo: [parseKeybinding('Ctrl+Shift+Z')!, parseKeybinding('Ctrl+Y')!],
  selectAll: parseKeybinding('Ctrl+A')!,
  save: [parseKeybinding('Ctrl+S')!, parseKeybinding('Ctrl+Enter')!],
};

type Confirm = null | 'close' | 'clear';

interface SketchEditorProps {
  target: SketchTarget;
  opened: OpenedSketch;
  onClose: (saved?: boolean) => void;
  io: SketchPadIo;
  /** Id of the pad Dialog's accessible name (the h2 below). */
  titleId: string;
  /** Where the editor plugs its key / paste / close handlers into the pad Dialog. */
  handlersRef: MutableRefObject<PadHandlers | null>;
}

function SketchEditor({ target, opened, onClose, io, titleId, handlersRef }: SketchEditorProps) {
  const [state, dispatch] = useReducer(editorReducer, opened.sketch, initialEditorState);
  const stateRef = useRef<EditorState>(state);
  stateRef.current = state;
  const sketch = currentSketch(state);
  const editing = opened.editing !== null;
  const [name, setName] = useState(opened.name);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState(opened.warnings);
  const [bgMenu, setBgMenu] = useState<HTMLElement | null>(null);
  const [bgBusy, setBgBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const opacityDrag = useRef(false);
  const gestureBusy = useRef(false);
  const background = useBackgroundImage(sketch.background?.src, io.decodeImage);

  const nodeLabel = useStore((s) => {
    const n = s.graphs[target.graph]?.doc.nodes.find((x) => x.id === target.nodeId);
    return n ? n.label?.trim() || n.id : null;
  });
  const imageAttachments = useStore(
    useShallow((s) => s.graphs[target.graph]?.doc.nodes.find((x) => x.id === target.nodeId)?.attachments?.filter(isImageAttachment) ?? []),
  );
  const nameProblem = editing ? null : sketchNameProblem(findNode(target.graph, target.nodeId), name);
  const dirty = isDirty(state) || (!!state.text && state.text.text.trim() !== '');
  const empty = sketch.strokes.length === 0 && !sketch.background && !(state.text && state.text.text.trim());
  const canSave = !saving && !nameProblem && nodeLabel !== null && (editing ? dirty : !empty);

  // ---- background ----------------------------------------------------------------------------
  const addBackground = async (blob: Blob) => {
    setBgBusy(true);
    try {
      const bg = await io.toBackground(blob);
      const doc = currentSketch(stateRef.current);
      dispatch({
        type: 'background',
        background: { src: bg.src, x: 0, y: 0, width: bg.width, height: bg.height, opacity: doc.background?.opacity ?? 0.5 },
        natural: { width: bg.width, height: bg.height },
        // A fresh sketch takes the picture's shape, so a screenshot is traced 1:1.
        fitPaper: doc.strokes.length === 0 && !doc.background,
      });
    } catch {
      notify('That picture could not be read.', 'error', { title: 'Sketch background' });
    } finally {
      setBgBusy(false);
    }
  };

  const addAttachmentBackground = async (a: Attachment) => {
    setBgMenu(null);
    try {
      const bytes = await io.session.fetchBytes(assetUrl(a.file));
      await addBackground(new Blob([bytes as BlobPart], { type: a.mime ?? 'image/png' }));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e), 'error', { title: 'Sketch background' });
    }
  };

  const fitPaperToBackground = () => {
    setBgMenu(null);
    const bg = sketch.background;
    if (!bg) return;
    const natural = background ? naturalSize(background) : { width: bg.width, height: bg.height };
    dispatch({ type: 'background', background: bg, natural, fitPaper: true });
  };

  const onOpacity = (value: number, committed: boolean) => {
    dispatch({ type: 'backgroundOpacity', opacity: value, amend: opacityDrag.current });
    opacityDrag.current = !committed;
  };

  // ---- closing / saving -------------------------------------------------------------------------
  const requestClose = () => {
    if (saving) return;
    const after = editorReducer(stateRef.current, { type: 'textCommit' });
    if (after !== stateRef.current) dispatch({ type: 'textCommit' });
    if (isDirty(after) && !(currentSketch(after).strokes.length === 0 && !currentSketch(after).background && !editing)) setConfirm('close');
    else onClose();
  };

  const save = async () => {
    if (saving) return;
    const final = editorReducer(stateRef.current, { type: 'textCommit' });
    if (final !== stateRef.current) dispatch({ type: 'textCommit' });
    const doc = currentSketch(final);
    setConfirm(null);
    setSaving(true);
    setSaveError(null);
    try {
      const bg = doc.background ? (background ?? (await io.decodeImage(doc.background.src))) : null;
      const png = await io.exportPng(doc, bg);
      const att = await saveSketch(target, editing ? opened.name : name.trim(), png, editing);
      dispatch({ type: 'saved', sketch: doc });
      notify(`${editing ? 'Updated' : 'Attached'} the sketch “${att.name}”${nodeLabel ? ` on ${nodeLabel}` : ''}.`, 'success', { title: 'Sketch' });
      onClose(true);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  };

  // An unsaved drawing asks before the page goes away (closing the tab, a reload).
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ''; // older browsers need it set
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  // ---- keys / paste ------------------------------------------------------------------------------
  // On the Dialog root: keys from the paper, the margin (focused after a click beside the paper) and —
  // through React portals — the pad's popups and prompts all arrive here.
  const onKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    if (KEYS.save.some((b) => matchKeybinding(b, e, IS_MAC))) {
      e.preventDefault();
      e.stopPropagation();
      if (!saving && !gestureBusy.current && canSave) void save();
      return;
    }
    // A popup or prompt of the pad (portaled out of the dialog's element) keeps its own keys.
    const inside = e.target instanceof Node && e.currentTarget.contains(e.target);
    if (!inside || saving || confirm || gestureBusy.current || isTextInputTarget(e.target)) {
      swallowGlobalKey(e);
      return;
    }
    const k = padKey(e);
    const handled = (() => {
      if (matchKeybinding(KEYS.undo, e, IS_MAC)) return dispatch({ type: 'undo' }), true;
      if (KEYS.redo.some((b) => matchKeybinding(b, e, IS_MAC))) return dispatch({ type: 'redo' }), true;
      if (matchKeybinding(KEYS.selectAll, e, IS_MAC)) return dispatch({ type: 'selectAll' }), true;
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      if (k === 'Delete' || k === 'Backspace') return dispatch({ type: 'deleteSelection' }), true;
      if (k === '[' || k === ']') return dispatch({ type: 'widthStep', delta: k === ']' ? 1 : -1 }), true;
      if (/^[1-8]$/.test(k)) return dispatch({ type: 'color', color: PALETTE[Number(k) - 1].value }), true;
      const tool = TOOL_BY_KEY.get(k);
      if (tool && !e.shiftKey) return dispatch({ type: 'tool', tool }), true;
      return false;
    })();
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    } else swallowGlobalKey(e);
  };

  const onPaste = (e: ReactClipboardEvent<HTMLElement>) => {
    if (isTextInputTarget(e.target) || confirm || saving) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const file = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile() ?? Array.from(e.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
    e.preventDefault();
    e.stopPropagation(); // never reaches the canvas / Inspector paste handlers behind the dialog
    if (file) void addBackground(file);
    else notify('The clipboard has no picture. Copy a screenshot first, then press Ctrl+V here.', 'info', { title: 'Sketch' });
  };

  const onDialogClose = (reason: 'escapeKeyDown' | 'backdropClick') => {
    if (reason === 'backdropClick') return; // never lose a drawing to a stray click
    if (gestureBusy.current) return; // Esc mid-stroke: finish the stroke first
    if (stateRef.current.selection.length > 0) {
      dispatch({ type: 'select', ids: [] });
      return;
    }
    requestClose();
  };

  handlersRef.current = { onKeyDown, onPaste, onClose: onDialogClose };
  useEffect(
    () => () => {
      handlersRef.current = null;
    },
    [handlersRef],
  );

  // ---- header controls -------------------------------------------------------------------------
  const preset = presetOf(sketch.width, sketch.height);
  const sizeValue = preset?.id ?? 'custom';
  const papers: { id: Paper; label: string }[] = [
    { id: 'white', label: 'White paper' },
    { id: 'dark', label: 'Dark paper' },
    { id: 'transparent', label: 'Transparent (checkerboard)' },
  ];

  const backgroundControl = (
    <>
      <Tooltip title="A picture to trace over: from this node, a file, or paste one (Ctrl+V)" describeChild>
        <Button
          size="small"
          color="inherit"
          startIcon={bgBusy ? <CircularProgress size={14} /> : <WallpaperIcon sx={{ fontSize: 16 }} />}
          onClick={(e) => setBgMenu(e.currentTarget)}
          aria-haspopup="menu"
          sx={{ fontSize: 12.5, textTransform: 'none', whiteSpace: 'nowrap', color: 'text.secondary', flexShrink: 0 }}
        >
          Background
        </Button>
      </Tooltip>
      <Menu anchorEl={bgMenu} open={!!bgMenu} onClose={() => setBgMenu(null)} slotProps={{ root: MODAL_KEYSCOPE_PROPS, paper: { sx: { minWidth: 260, maxWidth: 360 } } }}>
        {imageAttachments.length > 0 && <ListSubheader sx={{ lineHeight: '28px', fontSize: 11.5, bgcolor: 'transparent' }}>From this node</ListSubheader>}
        {imageAttachments.map((a) => (
          <MenuItem key={a.file + a.name} onClick={() => void addAttachmentBackground(a)} sx={{ gap: 1 }}>
            <Box component="img" src={assetUrl(a.file)} alt="" sx={{ width: 36, height: 26, objectFit: 'cover', borderRadius: 0.5, border: 1, borderColor: 'divider', flexShrink: 0 }} />
            <ListItemText primary={a.name} slotProps={{ primary: { noWrap: true, sx: { fontSize: 13 } } }} />
          </MenuItem>
        ))}
        {imageAttachments.length > 0 && <Divider />}
        <MenuItem
          onClick={() => {
            setBgMenu(null);
            fileRef.current?.click();
          }}
        >
          <ListItemIcon>
            <UploadIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText primary="Choose a picture…" slotProps={{ primary: { sx: { fontSize: 13 } } }} />
        </MenuItem>
        <MenuItem disabled>
          <ListItemIcon>
            <ContentPasteIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText primary="Paste a screenshot" secondary={`${IS_MAC ? '⌘' : 'Ctrl+'}V anywhere in the pad`} slotProps={{ primary: { sx: { fontSize: 13 } } }} />
        </MenuItem>
        {sketch.background && <Divider />}
        {sketch.background && (
          <MenuItem onClick={fitPaperToBackground}>
            <ListItemIcon>
              <AspectRatioIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText primary="Fit the paper to the picture" slotProps={{ primary: { sx: { fontSize: 13 } } }} />
          </MenuItem>
        )}
        {sketch.background && (
          <MenuItem
            onClick={() => {
              setBgMenu(null);
              dispatch({ type: 'background', background: null });
            }}
          >
            <ListItemIcon>
              <LayersClearIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText primary="Remove the background" slotProps={{ primary: { sx: { fontSize: 13 } } }} />
          </MenuItem>
        )}
      </Menu>
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        hidden
        aria-hidden
        data-testid="sketch-background-file"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void addBackground(f);
        }}
      />
    </>
  );

  const footerNote = saveError ? (
    <Alert severity="error" sx={{ py: 0, fontSize: 12.5 }} onClose={() => setSaveError(null)}>
      {saveError}
    </Alert>
  ) : warnings.length > 0 ? (
    <Alert severity="info" sx={{ py: 0, fontSize: 12.5 }} onClose={() => setWarnings([])}>
      {warnings.join(' ')}
    </Alert>
  ) : nodeLabel === null ? (
    <Alert severity="warning" sx={{ py: 0, fontSize: 12.5 }}>
      The node was removed; this sketch cannot be attached any more.
    </Alert>
  ) : (
    <Typography sx={{ fontSize: 12, color: 'text.secondary' }} noWrap>
      Saved as a PNG the agent can look at · Shift keeps shapes straight · Ctrl+V traces a screenshot
    </Typography>
  );

  return (
    <>
      {/* Narrow screens (phones): title + close on the first row, name / size / paper wrap below. */}
      <DialogTitle
        id={`${titleId}-header`}
        component="div"
        sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1.5, rowGap: 1, px: 1.5, py: 1, borderBottom: 1, borderColor: 'divider', minHeight: 52 }}
      >
        <Box sx={{ width: 30, height: 30, borderRadius: 2, display: 'grid', placeItems: 'center', background: 'linear-gradient(135deg, #f76b15, #e5484d 45%, #8e4ec6)', color: '#fff', flexShrink: 0 }}>
          <DrawIcon sx={{ fontSize: 18 }} />
        </Box>
        <Box sx={{ minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 1, flex: { xs: 1, sm: '0 1 auto' } }}>
          <Typography id={titleId} component="h2" sx={{ fontSize: 15, fontWeight: 600, whiteSpace: 'nowrap' }}>
            {editing ? 'Edit sketch' : opened.drawingOver !== undefined ? 'Draw over picture' : 'New sketch'}
          </Typography>
          {nodeLabel !== null && (
            <Typography sx={{ fontSize: 12.5, color: 'text.secondary', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>on {nodeLabel}</Typography>
          )}
        </Box>
        {editing ? (
          <Typography sx={{ fontSize: 13, fontWeight: 500, px: 1, py: 0.25, borderRadius: 1, bgcolor: 'hlg.hover', maxWidth: 260, order: { xs: 2, sm: 0 } }} noWrap title={opened.name}>
            {opened.name}
          </Typography>
        ) : (
          <TextField
            size="small"
            label="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            error={!!nameProblem}
            helperText={nameProblem ?? undefined}
            slotProps={{ htmlInput: { 'data-native-undo': true, maxLength: 120, spellCheck: false }, formHelperText: { sx: { position: 'absolute', top: '100%', m: 0, whiteSpace: 'nowrap' } } }}
            sx={{ width: { xs: 150, sm: 220 }, order: { xs: 2, sm: 0 }, '& .MuiInputBase-input': { fontSize: 13, py: 0.6 } }}
          />
        )}
        <Box sx={{ flex: 1, display: { xs: 'none', sm: 'block' } }} />
        <Select
          size="small"
          value={sizeValue}
          aria-label="Paper size"
          onChange={(e) => {
            const p = SIZE_PRESETS.find((x) => x.id === e.target.value);
            if (p) dispatch({ type: 'size', width: p.width, height: p.height });
          }}
          MenuProps={{ slotProps: { root: MODAL_KEYSCOPE_PROPS } }}
          renderValue={() => (preset ? `${preset.label} · ${preset.width}×${preset.height}` : `${sketch.width}×${sketch.height}`)}
          sx={{ fontSize: 12.5, minWidth: { xs: 0, sm: 190 }, maxWidth: '100%', order: { xs: 2, sm: 0 }, '& .MuiSelect-select': { py: 0.6 } }}
        >
          {SIZE_PRESETS.map((p) => (
            <MenuItem key={p.id} value={p.id} sx={{ fontSize: 13, gap: 1.5 }}>
              <Box sx={{ width: 18, height: 18, display: 'grid', placeItems: 'center' }}>
                <Box sx={{ width: (18 * p.width) / Math.max(p.width, p.height), height: (18 * p.height) / Math.max(p.width, p.height), border: 1.5, borderColor: 'text.secondary', borderRadius: 0.4 }} />
              </Box>
              {p.label}
              <Typography component="span" sx={{ ml: 'auto', pl: 2, fontSize: 12, color: 'text.secondary' }}>
                {p.width}×{p.height}
              </Typography>
            </MenuItem>
          ))}
          {!preset && (
            <MenuItem value="custom" sx={{ fontSize: 13 }} disabled>
              Current · {sketch.width}×{sketch.height}
            </MenuItem>
          )}
        </Select>
        <ToggleButtonGroup
          size="small"
          exclusive
          value={sketch.paper}
          aria-label="Paper"
          onChange={(_e, v: Paper | null) => v && dispatch({ type: 'paper', paper: v })}
          sx={{ order: { xs: 2, sm: 0 }, '& .MuiToggleButton-root': { width: 32, height: 30, p: 0 } }}
        >
          {papers.map((p) => (
            <ToggleButton key={p.id} value={p.id} aria-label={p.label}>
              <Tooltip title={p.label} describeChild>
                <Box
                  sx={{
                    width: 16,
                    height: 16,
                    borderRadius: '4px',
                    border: '1px solid rgba(127,127,127,0.6)',
                    ...(p.id === 'transparent'
                      ? { background: 'conic-gradient(#bbb 25%, #fff 0 50%, #bbb 0 75%, #fff 0)', backgroundSize: '8px 8px' }
                      : { bgcolor: PAPER_COLORS[p.id] }),
                  }}
                />
              </Tooltip>
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <Tooltip title="Close (Esc)" describeChild>
          <IconButton aria-label="Close the sketch pad" onClick={requestClose} size="small" disabled={saving} sx={{ order: { xs: 1, sm: 0 } }}>
            <CloseIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Tooltip>
      </DialogTitle>

      <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
        <ToolRail tool={state.tool} dispatch={dispatch} />
        <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <BrushBar state={state} dispatch={dispatch} backgroundControl={backgroundControl} onClear={() => setConfirm('clear')} onOpacity={onOpacity} />
          <SketchStage state={state} dispatch={dispatch} background={background} onDropImages={(files) => void addBackground(files[0])} busyRef={gestureBusy} />
        </Box>
      </Box>

      <DialogActions sx={{ px: 1.5, py: 1, gap: 1, borderTop: 1, borderColor: 'divider', bgcolor: 'hlg.sidebar' }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>{footerNote}</Box>
        <Button onClick={requestClose} disabled={saving} sx={{ textTransform: 'none' }}>
          Cancel
        </Button>
        <Button
          variant="contained"
          disableElevation
          onClick={() => void save()}
          disabled={!canSave}
          startIcon={saving ? <CircularProgress size={14} color="inherit" /> : <ImageIcon sx={{ fontSize: 18 }} />}
          sx={{ textTransform: 'none', minWidth: 140 }}
        >
          {saving ? 'Saving…' : editing ? 'Save changes' : 'Attach sketch'}
        </Button>
      </DialogActions>

      <ConfirmDialog
        open={confirm === 'close'}
        title="Keep this sketch?"
        body={editing ? 'Your changes to this sketch are not saved yet.' : 'This sketch is not attached to the node yet.'}
        onCancel={() => setConfirm(null)}
        actions={[
          { label: 'Discard', color: 'error', onClick: () => onClose() },
          { label: editing ? 'Save changes' : 'Attach sketch', primary: true, onClick: () => void save(), disabled: !canSave },
        ]}
        cancelLabel="Keep drawing"
      />
      <ConfirmDialog
        open={confirm === 'clear'}
        title="Clear the sketch?"
        body="Every stroke goes; the background stays. You can undo this."
        onCancel={() => setConfirm(null)}
        actions={[
          {
            label: 'Clear',
            color: 'error',
            primary: true,
            onClick: () => {
              setConfirm(null);
              dispatch({ type: 'clear' });
            },
          },
        ]}
        cancelLabel="Cancel"
      />
    </>
  );
}

interface ConfirmAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
  color?: 'error' | 'primary';
  disabled?: boolean;
}

function ConfirmDialog(props: { open: boolean; title: string; body: string; actions: ConfirmAction[]; cancelLabel: string; onCancel: () => void }) {
  const id = useId();
  const actions = props.actions;
  return (
    <Dialog open={props.open} onClose={props.onCancel} aria-labelledby={id} maxWidth="xs" fullWidth slotProps={{ root: MODAL_KEYSCOPE_PROPS }}>
      <DialogTitle id={id} sx={{ fontSize: 15, pb: 1 }}>
        {props.title}
      </DialogTitle>
      <DialogContent>
        <Typography sx={{ fontSize: 13 }}>{props.body}</Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={props.onCancel} sx={{ textTransform: 'none' }} autoFocus>
          {props.cancelLabel}
        </Button>
        {actions.map((a) => (
          <Button key={a.label} onClick={a.onClick} color={a.color ?? 'primary'} variant={a.primary ? 'contained' : 'text'} disableElevation disabled={a.disabled} sx={{ textTransform: 'none' }}>
            {a.label}
          </Button>
        ))}
      </DialogActions>
    </Dialog>
  );
}

