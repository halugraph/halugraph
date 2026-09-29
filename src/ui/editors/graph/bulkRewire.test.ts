import type { PortRef } from '../../../shared';
import {
  DRAG_THRESHOLD_PX,
  IDLE,
  bulkRewireStep,
  isBulkActive,
  isBulkDragging,
  isValidBulkTarget,
  startsBulkGesture,
  type BulkEvent,
  type BulkState,
} from './bulkRewire';

const inA: PortRef = { node: 'a', side: 'input', index: 0 };
const inA1: PortRef = { node: 'a', side: 'input', index: 1 };
const inB: PortRef = { node: 'b', side: 'input', index: 3 };
const outB: PortRef = { node: 'b', side: 'output', index: 0 };
const outC: PortRef = { node: 'c', side: 'output', index: 2 };
const O = { x: 100, y: 100 };
const far = { x: 100 + DRAG_THRESHOLD_PX + 1, y: 100 };
const near = { x: 100 + DRAG_THRESHOLD_PX, y: 100 };

function run(events: BulkEvent[], start: BulkState = IDLE) {
  let state = start;
  const effects = [];
  for (const e of events) {
    const r = bulkRewireStep(state, e);
    state = r.state;
    effects.push(r.effect);
  }
  return { state, effects };
}

const down = (port: PortRef, button: number, shift = false, wires = 2, point = O): BulkEvent => ({ type: 'down', port, point, button, shift, wires });
const move = (point: { x: number; y: number }, target: PortRef | null = null): BulkEvent => ({ type: 'move', point, target });
const up = (point: { x: number; y: number }, target: PortRef | null = null): BulkEvent => ({ type: 'up', point, target });

describe('startsBulkGesture', () => {
  it.each([
    [2, false, true],
    [2, true, true],
    [0, true, true],
    [0, false, false],
    [1, false, false],
    [1, true, false],
    [3, true, false],
    [4, false, false],
  ])('button %i shift %s → %s', (button, shift, expected) => expect(startsBulkGesture(button, shift)).toBe(expected));
});

describe('isValidBulkTarget', () => {
  it('needs the same side and a different port', () => {
    expect(isValidBulkTarget(inA, inB)).toBe(true);
    expect(isValidBulkTarget(inA, inA1)).toBe(true); // same node, other port
    expect(isValidBulkTarget(inA, { ...inA })).toBe(false);
    expect(isValidBulkTarget(inA, outB)).toBe(false);
    expect(isValidBulkTarget(outB, outC)).toBe(true);
    expect(isValidBulkTarget(outB, null)).toBe(false);
    expect(isValidBulkTarget(outB, undefined)).toBe(false);
  });
});

describe('bulkRewireStep', () => {
  it('ignores presses that do not start the gesture', () => {
    for (const [button, shift] of [
      [0, false],
      [1, false],
      [1, true],
    ] as const) {
      const r = bulkRewireStep(IDLE, down(inA, button, shift));
      expect(r.state).toBe(IDLE);
      expect(r.effect).toEqual({ type: 'none' });
    }
  });

  it('right press on a port captures it (pending)', () => {
    const r = bulkRewireStep(IDLE, down(inA, 2));
    expect(r.effect).toEqual({ type: 'capture' });
    expect(r.state).toEqual({ phase: 'pending', port: inA, origin: O, button: 2, wires: 2 });
    expect(isBulkActive(r.state)).toBe(true);
    expect(isBulkDragging(r.state)).toBe(false);
  });

  it('right-click without travel opens the port menu', () => {
    const { state, effects } = run([down(inA, 2), move(near), up(near)]);
    expect(state).toBe(IDLE);
    expect(effects.at(-1)).toEqual({ type: 'portMenu', port: inA, point: near });
  });

  it('shift+left click without travel does nothing', () => {
    const { state, effects } = run([down(inA, 0, true), up(O)]);
    expect(state).toBe(IDLE);
    expect(effects).toEqual([{ type: 'capture' }, { type: 'none' }]);
  });

  it('travel beyond the threshold starts dragging (no menu afterwards)', () => {
    const { state, effects } = run([down(inA, 2), move(far)]);
    expect(isBulkDragging(state)).toBe(true);
    expect(effects[1]).toEqual({ type: 'none' });
    const end = bulkRewireStep(state, up(far));
    expect(end.effect).toEqual({ type: 'cancelled' });
    expect(end.state).toBe(IDLE);
  });

  it.each([2, 0])('dropping on a port of the same side moves the wires (button %i)', (button) => {
    const { state, effects } = run([down(inA, button, button === 0), move(far, inB), up(far, inB)]);
    expect(state).toBe(IDLE);
    expect(effects.at(-1)).toEqual({ type: 'move', from: inA, to: inB });
  });

  it('works for outputs too', () => {
    const { effects } = run([down(outB, 2), move(far), move({ x: 300, y: 300 }, outC), up({ x: 300, y: 300 }, outC)]);
    expect(effects.at(-1)).toEqual({ type: 'move', from: outB, to: outC });
  });

  it('tracks the hovered target, rejecting invalid ones', () => {
    let { state } = run([down(inA, 2), move(far, inB)]);
    expect(isBulkDragging(state) && state.target).toEqual(inB);
    state = bulkRewireStep(state, move({ x: 150, y: 150 }, outB)).state;
    expect(isBulkDragging(state) && state.target).toBeNull();
    state = bulkRewireStep(state, move({ x: 160, y: 150 }, inA)).state; // itself
    expect(isBulkDragging(state) && state.target).toBeNull();
    state = bulkRewireStep(state, move({ x: 170, y: 150 }, null)).state;
    expect(isBulkDragging(state) && state.pointer).toEqual({ x: 170, y: 150 });
  });

  it('dropping on the wrong side, on itself or on nothing cancels', () => {
    for (const target of [outB, inA, null]) {
      const { state, effects } = run([down(inA, 2), move(far), up(far, target)]);
      expect(state).toBe(IDLE);
      expect(effects.at(-1)).toEqual({ type: 'cancelled' });
    }
  });

  it('the release target decides (not the last hover)', () => {
    const { effects } = run([down(inA, 2), move(far, inB), up({ x: 500, y: 500 }, null)]);
    expect(effects.at(-1)).toEqual({ type: 'cancelled' });
  });

  it('a port without wires picks up nothing: drop cancels, and the menu still needs no travel', () => {
    expect(run([down(inA, 2, false, 0), move(far, inB), up(far, inB)]).effects.at(-1)).toEqual({ type: 'cancelled' });
    expect(run([down(inA, 2, false, 0), up(O)]).effects.at(-1)).toEqual({ type: 'portMenu', port: inA, point: O });
  });

  it('a release far away without any move event in between still counts as a drag', () => {
    expect(run([down(inA, 2), up(far, inB)]).effects.at(-1)).toEqual({ type: 'move', from: inA, to: inB });
    expect(run([down(inA, 2), up(far, null)]).effects.at(-1)).toEqual({ type: 'cancelled' });
  });

  it.each(['escape', 'cancel'] as const)('%s cancels pending and dragging gestures', (type) => {
    expect(run([down(inA, 2), { type }]).effects.at(-1)).toEqual({ type: 'cancelled' });
    const r = run([down(inA, 2), move(far), { type }]);
    expect(r.state).toBe(IDLE);
    expect(r.effects.at(-1)).toEqual({ type: 'cancelled' });
    // after cancelling, the release does nothing
    expect(bulkRewireStep(r.state, up(far, inB)).effect).toEqual({ type: 'none' });
  });

  it('is inert when idle', () => {
    for (const e of [move(far, inB), up(far, inB), { type: 'escape' } as const, { type: 'cancel' } as const]) {
      const r = bulkRewireStep(IDLE, e);
      expect(r.state).toBe(IDLE);
      expect(r.effect).toEqual({ type: 'none' });
    }
  });

  it('ignores a second press while a gesture is active', () => {
    const pending = run([down(inA, 2)]).state;
    const r = bulkRewireStep(pending, down(inB, 0, true));
    expect(r.state).toBe(pending);
    expect(r.effect).toEqual({ type: 'none' });
  });

  it('ignores unknown events', () => {
    const pending = run([down(inA, 2)]).state;
    const r = bulkRewireStep(pending, { type: 'wat' } as unknown as BulkEvent);
    expect(r.state).toBe(pending);
    expect(r.effect).toEqual({ type: 'none' });
  });

  it('normalizes the wire count', () => {
    expect(run([down(inA, 2, false, -3)]).state).toMatchObject({ wires: 0 });
    expect(run([down(inA, 2, false, 2.7)]).state).toMatchObject({ wires: 2 });
  });

  it('never returns a state that lost the picked-up port while active', () => {
    // property-ish: random event sequences keep invariants
    let seed = 42;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const ports = [inA, inA1, inB, outB, outC, null];
    let state: BulkState = IDLE;
    for (let i = 0; i < 5000; i++) {
      const k = Math.floor(rnd() * 5);
      const p = { x: Math.round(rnd() * 20) + 95, y: Math.round(rnd() * 20) + 95 };
      const port = ports[Math.floor(rnd() * ports.length)];
      const ev: BulkEvent =
        k === 0
          ? down(port ?? inA, Math.floor(rnd() * 3), rnd() < 0.5, Math.floor(rnd() * 3), p)
          : k === 1
            ? move(p, port)
            : k === 2
              ? up(p, port)
              : k === 3
                ? { type: 'escape' }
                : { type: 'cancel' };
      const r = bulkRewireStep(state, ev);
      if (r.effect.type === 'move') {
        expect(r.effect.from.side).toBe(r.effect.to.side);
        expect(r.effect.from).not.toEqual(r.effect.to);
        expect(r.state).toBe(IDLE);
      }
      if (r.state.phase !== 'idle') expect(r.state.port).toBeTruthy();
      if (r.state.phase === 'dragging' && r.state.target) expect(isValidBulkTarget(r.state.port, r.state.target)).toBe(true);
      state = r.state;
    }
  });
});
