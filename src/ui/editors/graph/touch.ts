/**
 * The canvas by touch (spec §7.3 *By touch*): whether it is used with a finger now, and the panels a touch opens.
 *
 * By touch is the phone form, or an editor whose last press was a finger's; before the first press, a device whose main
 * pointer is a finger. A mouse or pen press ends it, so a laptop with a touch screen has both.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useStore as useZustand } from 'zustand';
import type { StoreApi } from 'zustand/vanilla';
import type { PortRef, Side } from '../../../shared';
import { addCustomPort } from '../../state/customPorts';
import { emitUiEvent } from '../../state/events';
import { useView } from '../../state/view';
import { getDockApi, workbench } from '../../state/workbench';
import { addPortInteractive, select } from './actions';
import type { EditorUiState } from './editorContext';

export function isTouch(ui: StoreApi<EditorUiState>): boolean {
  return useView.getState().form === 'phone' || ui.getState().touch;
}

export function useTouch(ui: StoreApi<EditorUiState>): boolean {
  const phone = useView((s) => s.form === 'phone');
  return useZustand(ui, (s) => s.touch) || phone;
}

/** After a release the browser may still send the click of that press. */
const SETTLE_MS = 300;

/**
 * `value`, once no finger or button is down: what changes the size of the canvas must not slide under a press that is
 * going on, whose click would then land on it.
 */
export function useSettled(value: boolean, pressed: RefObject<boolean>): boolean {
  const [settled, setSettled] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  useEffect(() => {
    if (value === settled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!pressed.current) setSettled(latest.current);
      }, SETTLE_MS);
    };
    later();
    window.addEventListener('pointerup', later);
    window.addEventListener('pointercancel', later);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerup', later);
      window.removeEventListener('pointercancel', later);
    };
  }, [value, settled, pressed]);
  return settled;
}

/** The panel where it is on screen (a tablet's full editor), else a sheet over the graph; always a sheet on a phone. */
export function showByTouch(panel: 'inspector' | 'library'): void {
  const onScreen = useView.getState().form !== 'phone' && getDockApi()?.getPanel(panel)?.api.isVisible === true;
  if (onScreen) workbench.showPanel(panel);
  else useView.getState().openSheet(panel);
}

/** Edit a node's text where there is room for a keyboard: in the Inspector, not on the canvas. */
export function editByTouch(graph: string, nodeId: string): void {
  select(graph, [nodeId]);
  showByTouch('inspector');
  requestAnimationFrame(() => emitUiEvent('focusInspector', { field: 'action' }));
}

/** The Connect sheet for a node, starting at `port` (else at its first output). */
export function openConnect(graph: string, ui: StoreApi<EditorUiState>, nodeId: string, port: PortRef | null = null): void {
  select(graph, [nodeId]);
  ui.setState({ connect: { node: nodeId, port } });
  useView.getState().openSheet('connect');
}

/** The `+` of a node and the menus' "Add input / output": by touch the new port is named in the Inspector, not on the canvas. */
export function addPort(graph: string, ui: StoreApi<EditorUiState>, nodeId: string, side: Side): void {
  if (!isTouch(ui)) return void addPortInteractive(graph, ui, nodeId, side);
  const ref = addCustomPort(graph, nodeId, side);
  if (!ref) return;
  select(graph, [nodeId]);
  ui.setState({ freshPort: ref });
  showByTouch('inspector');
}
