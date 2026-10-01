/**
 * useBulkRewire: the pointer side of the bulk rewire gesture. The decisions are unit-tested in
 * bulkRewire.test.ts; here: the gesture owns the whole press — the `click` the browser fires after a
 * Shift+left-drag (or Shift+click) on a port must not reach xyflow's node click handler, which would
 * otherwise add the node to the selection (Shift = multi-select).
 */
import { act, renderHook } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { useStore } from '../../state/store';
import type { EditorUiState } from './editorContext';
import { gnode, port, seedStore } from './test-utils';
import { useBulkRewire } from './useBulkRewire';

const GRAPH = {
  description: '',
  nodes: [
    gnode('s1', 'ui/slider', { outputs: [port('value'), port('element', ['app.content'])] }),
    gnode('app', 'output', { inputs: [port('content', ['s1.element']), port('title'), port('style')], outputs: [] }),
  ],
};

let root: HTMLDivElement;
let nodeEl: HTMLDivElement;
let from: HTMLDivElement;
let to: HTMLDivElement;
let nodeClicks: number;

function handleEl(node: string, id: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'react-flow__handle';
  el.setAttribute('data-nodeid', node);
  el.setAttribute('data-handleid', id);
  return el;
}

function fire(type: string, x: number, y: number, init: MouseEventInit = {}) {
  window.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, ...init }));
}

function setup() {
  const ui = createStore<EditorUiState>(() => ({}) as EditorUiState);
  const onMoved = vi.fn();
  const onRightUp = vi.fn();
  const rootRef = { current: root };
  const hook = renderHook(() => useBulkRewire({ graph: 'g', rootRef, ui, onPortMenu: vi.fn(), onMoved, onRightUp }));
  return { hook, onMoved, onRightUp };
}

function press(hook: ReturnType<typeof setup>['hook'], handle: Element, init: { button: number; shiftKey: boolean }): boolean {
  let captured = false;
  act(() => {
    captured = hook.result.current.begin({ clientX: 10, clientY: 10, ...init } as unknown as ReactPointerEvent, handle);
  });
  return captured;
}

beforeEach(() => {
  seedStore({ g: GRAPH });
  root = document.createElement('div');
  nodeEl = document.createElement('div');
  from = handleEl('app', 'in:0');
  to = handleEl('app', 'in:1');
  nodeEl.append(from, to);
  root.append(nodeEl);
  document.body.append(root);
  nodeClicks = 0;
  nodeEl.addEventListener('click', () => nodeClicks++);
  // jsdom has no layout: the pointer is "over" the target handle
  document.elementsFromPoint = vi.fn(() => [to]);
});

afterEach(() => {
  root.remove();
});

describe('useBulkRewire', () => {
  it('a Shift+left-drag moves the wires and swallows the click that follows (no node selection)', () => {
    const { hook, onMoved } = setup();
    expect(press(hook, from, { button: 0, shiftKey: true })).toBe(true);
    act(() => {
      fire('pointermove', 60, 40, { shiftKey: true });
      fire('pointerup', 60, 40, { button: 0, shiftKey: true });
    });
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(useStore.getState().graphs.g.doc.nodes.find((n) => n.id === 'app')!.inputs[1].connection).toEqual(['s1.element']);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true });
    nodeEl.dispatchEvent(click);
    expect(nodeClicks).toBe(0);
    expect(click.defaultPrevented).toBe(true);
  });

  it('a Shift+click on a port (no travel) does not reach the node either', () => {
    const { hook } = setup();
    press(hook, from, { button: 0, shiftKey: true });
    act(() => fire('pointerup', 10, 10, { button: 0, shiftKey: true }));
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
    expect(nodeClicks).toBe(0);
  });

  it('only that one click is swallowed: later clicks reach the node again', async () => {
    const { hook } = setup();
    press(hook, from, { button: 0, shiftKey: true });
    act(() => {
      fire('pointermove', 60, 40);
      fire('pointerup', 60, 40, { button: 0 });
    });
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(nodeClicks).toBe(1);
    await new Promise((r) => setTimeout(r, 5));
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(nodeClicks).toBe(2);
  });

  it('when no click follows the release (drop elsewhere), the next unrelated click is not swallowed', async () => {
    const { hook } = setup();
    press(hook, from, { button: 0, shiftKey: true });
    act(() => {
      fire('pointermove', 60, 40);
      fire('pointerup', 60, 40, { button: 0 });
    });
    await new Promise((r) => setTimeout(r, 5)); // the browser fired no click (pointer left the node)
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(nodeClicks).toBe(1);
  });

  it('a right-drag installs no click trap (right buttons fire no click)', () => {
    const { hook } = setup();
    press(hook, from, { button: 2, shiftKey: false });
    act(() => {
      fire('pointermove', 60, 40, { button: 2 });
      fire('pointerup', 60, 40, { button: 2 });
    });
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(nodeClicks).toBe(1);
  });

  // Windows fires `contextmenu` on the RELEASE of the right button: after Esc ended the drag, that release
  // must still count as the end of a right-drag (onRightUp: the canvas ignores the contextmenu that follows),
  // or the canvas menu opened (found by the e2e suite on real Windows, when the test ran slower than usual)
  it('Esc during a right-drag: the release of that button still ends the gesture (onRightUp) — once', () => {
    const { hook, onMoved, onRightUp } = setup();
    press(hook, from, { button: 2, shiftKey: false });
    act(() => fire('pointermove', 60, 40, { button: 2 }));
    expect(hook.result.current.isActive()).toBe(true);
    let cancelled = false;
    act(() => {
      cancelled = hook.result.current.cancel();
    });
    expect(cancelled).toBe(true);
    expect(hook.result.current.isActive()).toBe(false);
    expect(onRightUp).not.toHaveBeenCalled(); // still down
    act(() => fire('pointerup', 60, 40, { button: 0 })); // another button's release is not it
    expect(onRightUp).not.toHaveBeenCalled();
    act(() => fire('pointerup', 60, 40, { button: 2 }));
    expect(onRightUp).toHaveBeenCalledTimes(1);
    expect(onMoved).not.toHaveBeenCalled(); // cancelled: nothing moved
    act(() => fire('pointerup', 70, 40, { button: 2 })); // a later, unrelated release
    expect(onRightUp).toHaveBeenCalledTimes(1);
  });

  it('Esc during a Shift+left-drag waits for no right release', () => {
    const { hook, onRightUp } = setup();
    press(hook, from, { button: 0, shiftKey: true });
    act(() => fire('pointermove', 60, 40, { button: 0, shiftKey: true }));
    act(() => void hook.result.current.cancel());
    act(() => fire('pointerup', 60, 40, { button: 2 }));
    expect(onRightUp).not.toHaveBeenCalled();
  });

  it('a press the gesture does not capture (plain left) leaves clicks alone', () => {
    const { hook } = setup();
    expect(press(hook, from, { button: 0, shiftKey: false })).toBe(false);
    fire('pointerup', 10, 10, { button: 0 });
    nodeEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(nodeClicks).toBe(1);
  });
});
