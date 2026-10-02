import {
  AUTO_COLLAPSE_STORAGE_KEY,
  INITIAL_RULE_STATE,
  autoCollapseStep,
  readAutoCollapse,
  resetBottomPanelForTests,
  setAutoCollapse,
  toggleAutoCollapse,
  useBottomPanel,
  type RuleAction,
  type RuleContext,
  type RuleEvent,
  type RuleState,
} from './autoCollapse';
import { STORAGE_KEY_SCOPES, scopedKey } from '../state/storageScope';

afterEach(() => {
  vi.restoreAllMocks();
  resetBottomPanelForTests();
});

describe('the auto-collapse setting (per browser, off by default)', () => {
  it('is off without a stored value, and on only for "1"', () => {
    expect(readAutoCollapse()).toBe(false);
    for (const [raw, on] of [
      ['1', true],
      ['0', false],
      ['true', false],
      ['', false],
      ['yes', false],
    ] as const) {
      localStorage.setItem(AUTO_COLLAPSE_STORAGE_KEY, raw);
      expect(readAutoCollapse()).toBe(on);
    }
  });

  it('is remembered in this browser (a per-browser key with a recorded scope decision)', () => {
    expect(STORAGE_KEY_SCOPES[AUTO_COLLAPSE_STORAGE_KEY]).toBe('browser');
    expect(scopedKey(AUTO_COLLAPSE_STORAGE_KEY, '42.proj')).toBe(AUTO_COLLAPSE_STORAGE_KEY);
    setAutoCollapse(true);
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('1');
    toggleAutoCollapse();
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('0');
  });

  it('starts with no pin group (the controller names it); the test reset clears it', () => {
    expect(useBottomPanel.getState().pinGroup).toBeNull();
    useBottomPanel.setState({ pinGroup: '10', collapsed: true });
    resetBottomPanelForTests();
    expect(useBottomPanel.getState()).toEqual({ autoCollapse: false, collapsed: false, pinGroup: null });
  });

  it('still works for this page when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readAutoCollapse()).toBe(false);
    setAutoCollapse(true);
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
  });
});

/** Run events through the rule; returns the actions (null = nothing) and the final state. */
function play(events: RuleEvent[], ctx: Partial<RuleContext> = {}, from: RuleState = INITIAL_RULE_STATE) {
  const c: RuleContext = { on: true, collapsed: false, focusInArea: false, ...ctx };
  let state = from;
  const actions: RuleAction[] = [];
  for (const e of events) {
    const r = autoCollapseStep(state, e, c);
    state = r.state;
    actions.push(r.action);
    if (r.action === 'collapse') c.collapsed = true;
    if (r.action === 'expand') c.collapsed = false;
  }
  return { actions, state, collapsed: c.collapsed };
}

const press = (where: 'area' | 'areaHeader' | 'elsewhere' | 'neutral'): RuleEvent[] => [{ type: 'pointerdown', where }, { type: 'pointerup' }, { type: 'release' }];

describe('autoCollapseStep: when the bottom panel collapses', () => {
  it('a click in the editor area, the canvas or the side bars collapses it — after the click, never at the press', () => {
    const r = play(press('elsewhere'));
    expect(r.actions).toEqual([null, null, 'collapse']);
  });

  it('nothing collapses while the setting is off', () => {
    expect(play(press('elsewhere'), { on: false }).actions).toEqual([null, null, null]);
    expect(play([{ type: 'keydown' }, { type: 'focusin', where: 'elsewhere' }], { on: false }).actions).toEqual([null, null]);
  });

  it('clicks in the panel itself, on its tabs, the menu bar, status bar, dialogs or a splitter change nothing', () => {
    for (const where of ['area', 'areaHeader', 'neutral'] as const) expect(play(press(where)).actions).toEqual([null, null, null]);
  });

  it('stays open while the focus is inside it (a press that kept the terminal focused)', () => {
    expect(play(press('elsewhere'), { focusInArea: true }).actions).toEqual([null, null, null]);
  });

  it('never in the middle of a drag: a drag that started elsewhere collapses when it ends', () => {
    const r = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'dragstart' }, { type: 'focusin', where: 'elsewhere' }, { type: 'dragend' }]);
    expect(r.actions).toEqual([null, null, null, 'collapse']);
  });

  it('never in the middle of a native drag, whose press Chromium cancels right after dragstart (pointercancel)', () => {
    // pointercancel is fed as 'pointerup', then 'release' a moment later — while the drag still runs
    const r = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'dragstart' }, { type: 'pointerup' }, { type: 'release' }, { type: 'dragend' }]);
    expect(r.actions).toEqual([null, null, null, null, 'collapse']);
    // a tab dragged out of the collapsed strip: still collapsed after the cancelled press and the drop
    const strip = play([{ type: 'pointerdown', where: 'areaHeader' }, { type: 'dragstart' }, { type: 'pointerup' }, { type: 'release' }, { type: 'dragend' }], { collapsed: true });
    expect(strip.actions).toEqual([null, null, null, null, null]);
    expect(strip.collapsed).toBe(true);
  });

  it('never while a press (a splitter drag, a box selection) is still down', () => {
    const r = play([{ type: 'pointerdown', where: 'neutral' }, { type: 'focusin', where: 'elsewhere' }]);
    expect(r.actions).toEqual([null, null]);
  });

  it('focus moving elsewhere from the keyboard collapses it (Tab, Ctrl+` back to the editor)', () => {
    expect(play([{ type: 'keydown' }, { type: 'focusin', where: 'elsewhere' }]).actions).toEqual([null, 'collapse']);
    expect(play([{ type: 'focusin', where: 'elsewhere' }]).actions).toEqual(['collapse']);
  });

  it('focus that a click in the panel sent elsewhere (a Problems row reveals its node) keeps it open', () => {
    const r = play([...press('area'), { type: 'focusin', where: 'elsewhere' }]);
    expect(r.actions).toEqual([null, null, null, null]);
    // … until the user works elsewhere
    expect(play([{ type: 'keydown' }, { type: 'focusin', where: 'elsewhere' }], {}, r.state).actions).toEqual([null, 'collapse']);
    expect(play(press('elsewhere'), {}, r.state).actions).toEqual([null, null, 'collapse']);
  });

  it('a click elsewhere whose command shows a bottom panel keeps it open (no collapse and expand flicker)', () => {
    const r = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'pointerup' }, { type: 'show' }, { type: 'release' }]);
    expect(r.actions).toEqual([null, null, null, null]);
    const viaActivate = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'pointerup' }, { type: 'activate', inArea: true }, { type: 'release' }]);
    expect(viaActivate.actions).toEqual([null, null, null, null]);
    const viaFocus = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'pointerup' }, { type: 'focusin', where: 'area' }, { type: 'release' }]);
    expect(viaFocus.actions).toEqual([null, null, null, null]);
  });

  it('a release after a newer press is ignored (the newer press decides)', () => {
    const r = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'pointerup' }, { type: 'pointerdown', where: 'area' }, { type: 'release' }]);
    expect(r.actions).toEqual([null, null, null, null]);
    // … also when the newer press is elsewhere too (it may become a drag): it decides when it ends
    const late = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'pointerup' }, { type: 'pointerdown', where: 'elsewhere' }, { type: 'release' }, { type: 'pointerup' }, { type: 'release' }]);
    expect(late.actions).toEqual([null, null, null, null, null, 'collapse']);
  });

  it('a lost dragend (the dragged tab left the page) does not block later collapses', () => {
    const stuck = play([{ type: 'pointerdown', where: 'areaHeader' }, { type: 'dragstart' }]).state;
    expect(stuck.dragging).toBe(true);
    expect(play(press('elsewhere'), {}, stuck).actions).toEqual([null, null, 'collapse']);
  });

  it('never collapses twice', () => {
    expect(play([...press('elsewhere'), ...press('elsewhere'), { type: 'focusin', where: 'elsewhere' }]).actions).toEqual([null, null, 'collapse', null, null, null, null]);
  });
});

describe('autoCollapseStep: when it expands again', () => {
  it('a click on its tab strip expands it when the press ends (a press may start a tab drag)', () => {
    const r = play([{ type: 'pointerdown', where: 'areaHeader' }, { type: 'activate', inArea: true }, { type: 'focusin', where: 'areaHeader' }, { type: 'pointerup' }, { type: 'release' }], { collapsed: true });
    expect(r.actions).toEqual([null, null, null, null, 'expand']);
  });

  it('dragging a tab out of (or along) the collapsed strip keeps it collapsed', () => {
    const r = play([{ type: 'pointerdown', where: 'areaHeader' }, { type: 'dragstart' }, { type: 'activate', inArea: true }, { type: 'dragend' }], { collapsed: true });
    expect(r.actions).toEqual([null, null, null, null]);
    expect(r.collapsed).toBe(true);
  });

  it('a command or event that shows a bottom panel (showPanel, Ctrl+`, Ctrl+Shift+M) expands it at once', () => {
    expect(play([{ type: 'keydown' }, { type: 'show' }], { collapsed: true }).actions).toEqual([null, 'expand']);
    expect(play([{ type: 'activate', inArea: true }], { collapsed: true }).actions).toEqual(['expand']);
    expect(play([{ type: 'activate', inArea: false }], { collapsed: true }).actions).toEqual([null]);
  });

  it('focus moving into it (Tab to its tabs, a terminal taking the keyboard) expands it', () => {
    expect(play([{ type: 'keydown' }, { type: 'focusin', where: 'areaHeader' }], { collapsed: true }).actions).toEqual([null, 'expand']);
    expect(play([{ type: 'focusin', where: 'area' }], { collapsed: true }).actions).toEqual(['expand']);
  });

  it('a panel dropped into the collapsed strip from elsewhere expands it', () => {
    const r = play([{ type: 'pointerdown', where: 'elsewhere' }, { type: 'dragstart' }, { type: 'activate', inArea: true }, { type: 'dragend' }], { collapsed: true });
    expect(r.actions).toEqual([null, null, 'expand', null]);
  });

  it('expands even with the setting off (turning it off must never leave a strip behind)', () => {
    expect(play([{ type: 'show' }], { on: false, collapsed: true }).actions).toEqual(['expand']);
  });

  it('nothing to expand when it is open', () => {
    expect(play([{ type: 'show' }, { type: 'activate', inArea: true }, { type: 'focusin', where: 'area' }, ...press('areaHeader')]).actions.every((a) => a === null)).toBe(true);
  });
});

describe('autoCollapseStep is total', () => {
  it('every event in every state gives a state and at most one action, and never mutates the input', () => {
    const wheres = ['area', 'areaHeader', 'elsewhere', 'neutral'] as const;
    const events: RuleEvent[] = [
      ...wheres.map((where) => ({ type: 'pointerdown', where }) as const),
      ...wheres.map((where) => ({ type: 'focusin', where }) as const),
      { type: 'pointerup' },
      { type: 'release' },
      { type: 'keydown' },
      { type: 'dragstart' },
      { type: 'dragend' },
      { type: 'activate', inArea: true },
      { type: 'activate', inArea: false },
      { type: 'show' },
    ];
    for (const first of events) {
      for (const on of [true, false]) {
        for (const collapsed of [true, false]) {
          const s0 = autoCollapseStep(INITIAL_RULE_STATE, first, { on, collapsed, focusInArea: false }).state;
          const frozen = Object.freeze({ ...s0 });
          for (const e of events) {
            const r = autoCollapseStep(frozen, e, { on, collapsed, focusInArea: false });
            expect([null, 'collapse', 'expand']).toContain(r.action);
            if (r.action === 'collapse') expect(on && !collapsed).toBe(true);
            if (r.action === 'expand') expect(collapsed).toBe(true);
          }
        }
      }
    }
  });
});
