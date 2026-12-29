/**
 * Clipboard of the canvas (spec §7.3): the browser's copy / cut / paste ClipboardEvents (fired for
 * Ctrl/Cmd+C/X/V while the canvas has focus) read and write the system clipboard as YAML without a
 * permission prompt; the in-memory clipboard is the fallback (and what a paste of empty text uses).
 * Menus and the palette go through the async Clipboard API instead.
 *
 * *(M3, spec §12)* Files / images on the clipboard (a screenshot) that are not halugraph nodes go to
 * `pasteFiles` (attach to the one selected node, or a new sticky); it answers false when it does not take
 * them (several nodes selected): then a hint explains what to select — the in-memory clipboard is NOT
 * pasted, because files on the system clipboard mean it was overwritten after the last copy in halugraph
 * (its nodes are stale). Pasted files are named like the Inspector names them (`namePastedFile`:
 * "image.png" → "screenshot.png").
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';
import type { ClipboardData } from '../../../shared';
import { namePastedFile } from '../../attachments/model';
import { isTextInputTarget } from '../../commands/keybindings';
import { filesFromDataTransfer } from '../../state/attachments';
import { notify } from '../../state/ui';
import { copySelection, deleteSelection } from './actions';
import { clipboardImageFiles } from './attachmentActions';
import { clipboardToText, getInternalClipboard, parseClipboardText, setInternalClipboard } from './clipboard';
import { say } from '../../brand';

/** How long a Ctrl+X / Ctrl+V keydown waits for its ClipboardEvent before using the fallback. */
export const CLIPBOARD_FALLBACK_MS = 120;

export interface CanvasClipboard {
  /** Keydown Ctrl+C: fill the in-memory clipboard (the copy event adds the system clipboard). */
  keyCopy(): void;
  /** Keydown Ctrl+X: copy now, delete when no cut event follows (it deletes otherwise). */
  keyCut(): void;
  /** Keydown Ctrl+V: paste the in-memory clipboard when no paste event follows. */
  keyPaste(): void;
  /** Menus / palette: copy through the Clipboard API. */
  copyViaApi(): void;
  /** Menus / palette: paste through the Clipboard API (falls back to the in-memory clipboard). */
  pasteViaApi(): Promise<void>;
}

/** Pasted files nobody took (several nodes selected): say what to select. */
function hintFilePaste(): void {
  notify('Select one node to attach the pasted file to it, or nothing to paste it as a sticky note.', 'info', { title: 'Paste' });
}

/** Pasted files the canvas takes (true) or not (false: several nodes selected — the caller shows a hint). */
export type PasteFiles = (files: File[]) => boolean;

/** Clipboard wiring of one canvas; `paste` places pasted data (pointer / offset); `pasteFiles` takes pasted files. */
export function useCanvasClipboard(graph: string, rootRef: RefObject<HTMLElement | null>, paste: (data: ClipboardData | null) => void, pasteFiles?: PasteFiles): CanvasClipboard {
  const pasteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cutTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pasteRef = useRef(paste);
  pasteRef.current = paste;
  const pasteFilesRef = useRef(pasteFiles);
  pasteFilesRef.current = pasteFiles;

  useEffect(() => {
    const focused = () => {
      const root = rootRef.current;
      const active = document.activeElement;
      return !!root && !!active && root.contains(active) && !isTextInputTarget(active);
    };
    const write = (e: ClipboardEvent): boolean => {
      const data = copySelection(graph);
      if (!data) return false;
      setInternalClipboard(data);
      e.clipboardData?.setData('text/plain', clipboardToText(data));
      e.preventDefault();
      return true;
    };
    const onCopy = (e: ClipboardEvent) => {
      if (focused()) write(e);
    };
    const onCut = (e: ClipboardEvent) => {
      if (!focused()) return;
      if (cutTimer.current) clearTimeout(cutTimer.current);
      cutTimer.current = null;
      if (write(e)) deleteSelection(graph);
    };
    const onPaste = (e: ClipboardEvent) => {
      if (!focused()) return;
      if (pasteTimer.current) clearTimeout(pasteTimer.current);
      pasteTimer.current = null;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      e.preventDefault();
      const nodes = parseClipboardText(text);
      if (nodes) {
        pasteRef.current(nodes);
        return;
      }
      // a screenshot / files (and no halugraph nodes): attach, or a sticky holding it
      const files = filesFromDataTransfer(e.clipboardData).map(namePastedFile);
      if (files.length) {
        if (!pasteFilesRef.current?.(files)) hintFilePaste();
        return;
      }
      const data = text.trim() === '' ? getInternalClipboard() : null;
      if (!data) {
        notify(say('The clipboard does not contain halugraph nodes.'), 'info', { title: 'Paste' });
        return;
      }
      pasteRef.current(data);
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCut);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('cut', onCut);
      document.removeEventListener('paste', onPaste);
    };
  }, [graph, rootRef]);

  useEffect(
    () => () => {
      if (pasteTimer.current) clearTimeout(pasteTimer.current);
      if (cutTimer.current) clearTimeout(cutTimer.current);
    },
    [],
  );

  const keyCopy = useCallback(() => {
    const data = copySelection(graph);
    if (data) setInternalClipboard(data);
  }, [graph]);

  const keyCut = useCallback(() => {
    const data = copySelection(graph);
    if (!data) return;
    setInternalClipboard(data);
    if (cutTimer.current) clearTimeout(cutTimer.current);
    cutTimer.current = setTimeout(() => {
      cutTimer.current = null;
      deleteSelection(graph);
    }, CLIPBOARD_FALLBACK_MS);
  }, [graph]);

  const keyPaste = useCallback(() => {
    if (pasteTimer.current) clearTimeout(pasteTimer.current);
    pasteTimer.current = setTimeout(() => {
      pasteTimer.current = null;
      pasteRef.current(getInternalClipboard());
    }, CLIPBOARD_FALLBACK_MS);
  }, []);

  const copyViaApi = useCallback(() => {
    const data = copySelection(graph);
    if (!data) return;
    setInternalClipboard(data);
    navigator.clipboard?.writeText(clipboardToText(data)).catch(() => {
      // no permission: the in-memory clipboard still works inside halugraph
    });
  }, [graph]);

  const pasteViaApi = useCallback(async () => {
    let data: ClipboardData | null = null;
    try {
      data = parseClipboardText(await navigator.clipboard?.readText());
    } catch {
      // permission denied / unsupported
    }
    if (!data && pasteFilesRef.current) {
      const clip = navigator.clipboard;
      const files = await clipboardImageFiles(clip?.read ? () => clip.read() : undefined);
      if (files.length) {
        if (!pasteFilesRef.current(files)) hintFilePaste();
        return;
      }
    }
    pasteRef.current(data ?? getInternalClipboard());
  }, []);

  return { keyCopy, keyCut, keyPaste, copyViaApi, pasteViaApi };
}
