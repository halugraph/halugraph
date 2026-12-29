import { TerminalGesture, type GestureAction } from './gesture';

const STEP = 25;
/** Feed `[ms, y, x?]` points of one finger; returns everything the gesture asked for. */
function swipe(points: [number, number, number?][], scrolls = false): GestureAction[] {
  const g = new TerminalGesture({ step: () => STEP, scrolls: () => scrolls });
  const [first, ...rest] = points;
  g.start([{ x: first[2] ?? 100, y: first[1] }], first[0]);
  const out = rest.flatMap(([t, y, x]) => g.move([{ x: x ?? 100, y }], t));
  const last = g.end(0);
  return last ? [...out, last] : out;
}
const up = { type: 'key', key: 'up' } as const;
const down = { type: 'key', key: 'down' } as const;

describe('one finger', () => {
  it('up is Up, down is Down, and a flick is one key however far it goes', () => {
    expect(swipe([[0, 300], [30, 285], [60, 240], [90, 180], [120, 120]])).toEqual([up]);
    expect(swipe([[0, 100], [40, 130], [80, 220]])).toEqual([down]);
  });

  it('a slow short swipe is one key, dragging on sends one per further step', () => {
    expect(swipe([[0, 300], [150, 288], [300, 280]])).toEqual([up]);
    expect(swipe([[0, 300], [150, 288], [300, 263], [400, 238], [500, 213]])).toEqual([up, up, up, up]);
    expect(swipe([[0, 300], [150, 288], [900, 288 - 3 * STEP]])).toEqual([up, up, up, up]); // one late event for all of it
  });

  it('turns with the finger', () => {
    expect(swipe([[0, 300], [150, 288], [300, 262], [400, 288]])).toEqual([up, up, down]);
  });

  it('decides for one direction once: sideways sends nothing, also when it turns up later', () => {
    expect(swipe([[0, 300, 100], [100, 302, 140], [300, 200, 140]])).toEqual([]);
    expect(swipe([[0, 300, 100], [100, 280, 112], [300, 279, 300]])).toEqual([up]); // mostly upwards
  });

  it('a tap is a tap, trembling too', () => {
    expect(swipe([[0, 300], [60, 304]])).toEqual([{ type: 'tap', at: { x: 100, y: 300 } }]);
  });

  it('scrolls while the switch is on, and sends nothing', () => {
    expect(swipe([[0, 300], [50, 320], [100, 350], [150, 340]], true)).toEqual([{ type: 'scroll', by: 20 }, { type: 'scroll', by: 30 }, { type: 'scroll', by: -10 }]);
  });
});

describe('more fingers, holding, cancelling', () => {
  const make = () => new TerminalGesture({ step: () => STEP, scrolls: () => false });
  const two = (y: number) => [{ x: 80, y }, { x: 160, y: y + 10 }];

  it('two fingers scroll and send nothing', () => {
    const g = make();
    g.start([{ x: 80, y: 100 }], 0);
    g.start(two(100), 20);
    expect(g.move(two(130), 60)).toEqual([{ type: 'scroll', by: 30 }]);
    expect(g.end(1)).toBeNull();
    expect(g.move([{ x: 80, y: 300 }], 400)).toEqual([]); // the finger that stays does nothing
    expect(g.end(0)).toBeNull();
  });

  it('a second finger in the middle of a swipe ends the keys', () => {
    const g = make();
    g.start([{ x: 80, y: 300 }], 0);
    expect(g.move([{ x: 80, y: 280 }], 250)).toEqual([up]);
    g.start(two(280), 300);
    expect(g.move(two(200), 500)).toEqual([{ type: 'scroll', by: -80 }]);
  });

  it('hold: only for a finger that rests; what follows does nothing', () => {
    const g = make();
    g.start([{ x: 80, y: 300 }], 0);
    expect(g.hold()).toEqual({ x: 80, y: 300 });
    expect(g.move([{ x: 80, y: 100 }], 900)).toEqual([]);
    expect(g.end(0)).toBeNull();
    g.start([{ x: 80, y: 300 }], 1000);
    g.move([{ x: 80, y: 250 }], 1050);
    expect(g.hold()).toBeNull();
  });

  it('a cancelled touch leaves nothing behind', () => {
    const g = make();
    g.start([{ x: 80, y: 300 }], 0);
    g.cancel();
    expect(g.move([{ x: 80, y: 100 }], 300)).toEqual([]);
    expect(g.end(0)).toBeNull();
    g.start([{ x: 80, y: 300 }], 400);
    expect(g.move([{ x: 80, y: 320 }], 440)).toEqual([down]);
  });
});
