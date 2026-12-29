/**
 * *(graphs by default, spec §7.3)* The view follows what an agent changes on disk: *View → Follow the agent* (per browser,
 * on by default). A canvas pans to changed nodes when none of them is visible (GraphCanvas), and {@link installFollow}
 * opens the first changed graph when the front tab is another graph or Welcome. Never while the user works: not within
 * {@link QUIET_MS} of a touch of a canvas, nor while they type anywhere but to the agent; and never the keyboard focus.
 */
import { create } from 'zustand';
import { parseEditorId } from '../layout/panelIds';
import { onUiEvent, type UiEvents } from './events';
import { useStore } from './store';
import { graphInView, useView } from './view';
import { frontEditorPanel, workbench } from './workbench';

export const FOLLOW_STORAGE_KEY = 'halugraph.graph.follow';
/** How long after a touch of a canvas the view stays where it is (ms). */
export const QUIET_MS = 5000;

const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function read(): boolean {
  try {
    return localStorage.getItem(FOLLOW_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export const useFollow = create<{ on: boolean }>()(() => ({ on: read() }));

export function toggleFollow(): void {
  const on = !useFollow.getState().on;
  try {
    localStorage.setItem(FOLLOW_STORAGE_KEY, on ? '1' : '0');
  } catch {
    // storage blocked: it holds for this page
  }
  useFollow.setState({ on });
}

let touchedAt = -Infinity;

/** The user pressed, scrolled or typed on a canvas. */
export function noteCanvasTouched(): void {
  touchedAt = Date.now();
}

/** Whether the view may move by itself now. */
export function mayFollow(): boolean {
  if (!useFollow.getState().on || Date.now() - touchedAt < QUIET_MS) return false;
  const active = document.activeElement;
  return !active?.matches(TYPING) || active.closest('[data-tour="agent"], .xterm') !== null;
}

function follow(changed: readonly UiEvents['graphReloaded'][]): void {
  if (!mayFollow() || !useStore.getState().server?.agent.connected || !graphInView(useView.getState())) return;
  const front = frontEditorPanel();
  const editor = front === null ? null : parseEditorId(front);
  if (front !== 'welcome' && editor?.kind !== 'graph') return;
  if (changed.some((c) => c.graph === editor?.name)) return; // its canvas shows it
  workbench.followGraph(changed[0].graph, [...changed[0].added, ...changed[0].changed]);
}

/** Follow the graphs that change on disk together. Returns the uninstall function. */
export function installFollow(): () => void {
  let batch: UiEvents['graphReloaded'][] = [];
  return onUiEvent('graphReloaded', (change) => {
    batch.push(change);
    if (batch.length > 1) return;
    queueMicrotask(() => {
      const changed = batch;
      batch = [];
      follow(changed);
    });
  });
}

/** Test helper. */
export function resetFollowForTests(): void {
  touchedAt = -Infinity;
  useFollow.setState({ on: read() });
}
