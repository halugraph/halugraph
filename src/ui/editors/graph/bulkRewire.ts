/**
 * Bulk rewire gesture (spec §7.3): Shift+left-drag or right-drag starting ON a port picks up ALL of its
 * wires; dropping on another port of the same side (any node) moves them there (`moveConnections`).
 * A right-click on a port without moving opens the port's context menu instead. Esc or a drop anywhere
 * else cancels.
 *
 * This module is the pure state machine; GraphCanvas feeds it pointer events and performs the effects.
 */
import type { PortRef } from '../../../shared';

/** Pointer travel (px) that turns a press into a drag (and suppresses the context menu). */
export const DRAG_THRESHOLD_PX = 4;

export interface Point {
  x: number;
  y: number;
}

export type BulkButton = 0 | 2;

export type BulkState =
  | { phase: 'idle' }
  | { phase: 'pending'; port: PortRef; origin: Point; button: BulkButton; wires: number }
  | { phase: 'dragging'; port: PortRef; origin: Point; pointer: Point; button: BulkButton; wires: number; target: PortRef | null };

export type BulkEvent =
  | { type: 'down'; port: PortRef; point: Point; button: number; shift: boolean; wires: number }
  | { type: 'move'; point: Point; target: PortRef | null }
  | { type: 'up'; point: Point; target: PortRef | null }
  | { type: 'escape' }
  | { type: 'cancel' };

export type BulkEffect =
  | { type: 'none' }
  /** The press starts a gesture: swallow it so xyflow does not start a connection or a pan. */
  | { type: 'capture' }
  | { type: 'move'; from: PortRef; to: PortRef }
  | { type: 'portMenu'; port: PortRef; point: Point }
  | { type: 'cancelled' };

export const IDLE: BulkState = { phase: 'idle' };

const NONE: BulkEffect = { type: 'none' };

/** True when a press with this button / modifier on a port starts the gesture. */
export function startsBulkGesture(button: number, shift: boolean): button is BulkButton {
  return button === 2 || (button === 0 && shift);
}

/** A valid drop target: same side as `from`, and not `from` itself. */
export function isValidBulkTarget(from: PortRef, to: PortRef | null | undefined): to is PortRef {
  return !!to && to.side === from.side && !(to.node === from.node && to.index === from.index);
}

function travelled(a: Point, b: Point): boolean {
  return Math.hypot(b.x - a.x, b.y - a.y) > DRAG_THRESHOLD_PX;
}

/** One transition: the next state and the effect to perform. Never throws; unknown input = no-op. */
export function bulkRewireStep(state: BulkState, event: BulkEvent): { state: BulkState; effect: BulkEffect } {
  switch (event.type) {
    case 'down': {
      if (state.phase !== 'idle') return { state, effect: NONE };
      if (!startsBulkGesture(event.button, event.shift)) return { state, effect: NONE };
      return {
        state: { phase: 'pending', port: event.port, origin: event.point, button: event.button, wires: Math.max(0, event.wires | 0) },
        effect: { type: 'capture' },
      };
    }
    case 'move': {
      if (state.phase === 'pending') {
        if (!travelled(state.origin, event.point)) return { state, effect: NONE };
        return {
          state: { ...state, phase: 'dragging', pointer: event.point, target: isValidBulkTarget(state.port, event.target) ? event.target : null },
          effect: NONE,
        };
      }
      if (state.phase === 'dragging') {
        return { state: { ...state, pointer: event.point, target: isValidBulkTarget(state.port, event.target) ? event.target : null }, effect: NONE };
      }
      return { state, effect: NONE };
    }
    case 'up': {
      if (state.phase === 'pending') {
        if (travelled(state.origin, event.point)) {
          // moved between the last move event and the release: treat as a drop
          return drop(state.port, state.wires, event.target);
        }
        if (state.button === 2) return { state: IDLE, effect: { type: 'portMenu', port: state.port, point: event.point } };
        return { state: IDLE, effect: NONE };
      }
      if (state.phase === 'dragging') return drop(state.port, state.wires, event.target);
      return { state, effect: NONE };
    }
    case 'escape':
    case 'cancel':
      if (state.phase === 'idle') return { state, effect: NONE };
      return { state: IDLE, effect: { type: 'cancelled' } };
    default:
      return { state, effect: NONE };
  }
}

function drop(from: PortRef, wires: number, target: PortRef | null): { state: BulkState; effect: BulkEffect } {
  if (wires > 0 && isValidBulkTarget(from, target)) return { state: IDLE, effect: { type: 'move', from, to: target } };
  return { state: IDLE, effect: { type: 'cancelled' } };
}

/** True while a gesture owns the pointer (pending or dragging). */
export function isBulkActive(state: BulkState): boolean {
  return state.phase !== 'idle';
}

/** True once the pointer travelled far enough to show ghost wires. */
export function isBulkDragging(state: BulkState): state is Extract<BulkState, { phase: 'dragging' }> {
  return state.phase === 'dragging';
}
