import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi, DockviewGroupPanel } from 'dockview-react';
import { createAppTheme } from '../theme';
import { useStore } from '../state/store';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { AUTO_COLLAPSE_STORAGE_KEY, resetBottomPanelForTests, setAutoCollapse, useBottomPanel } from './autoCollapse';
import { findBottomArea, type GridNode } from './bottomArea';
import { BOTTOM_STATE_ATTR, COLLAPSED_CLASS, GROUP_MIN_HEIGHT, STRIP_FALLBACK_PX, installBottomPanel } from './bottomPanel';
import { PIN_LABEL } from './BottomPanelPin';
import { readLayout } from './persistence';
import { panelOptions } from './placement';
import { Workbench } from './Workbench';

function renderWorkbench() {
  return render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Workbench />
    </ThemeProvider>,
  );
}

const api = (): DockviewApi => {
  const a = getDockApi();
  if (!a) throw new Error('workbench not ready');
  return a;
};
const bottom = (): DockviewGroupPanel => api().getPanel('problems')!.group;
const height = () => bottom().api.height;
const editorHeight = () => api().getPanel('welcome')!.group.api.height;
const root = () => screen.getByTestId('workbench');
const tabs = () => [...bottom().element.querySelectorAll('[role="tab"]')];
const tabOf = (title: string) => tabs().find((t) => t.textContent?.includes(title))!;
const welcome = () => document.querySelector('[data-tour="welcome"]')!;

/** A click: press, release, and the moment after it (when the click and what it ran are done). */
async function click(el: Element) {
  await act(async () => {
    el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    el.dispatchEvent(new Event('pointerup', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
}

let reduced = true;
beforeEach(() => {
  localStorage.clear();
  resetWorkbenchForTests();
  resetBottomPanelForTests();
  useStore.setState({ activeGraph: null, selection: { graph: null, nodes: [], edges: [] } });
  reduced = true;
  // every mount lays out at 1280 × 740 (jsdom has no layout: dockview reads its container's client size)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(740);
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) => ({ matches: query.includes('reduced-motion') && reduced, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) as MediaQueryList,
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** A workbench at 1280 × 740 with the default layout (bottom group 320 px). */
async function ready() {
  const r = renderWorkbench();
  await waitFor(() => expect(getDockApi()).not.toBeNull());
  act(() => api().layout(1280, 740));
  act(() => workbench.resetLayout());
  expect(height()).toBe(320);
  return r;
}

describe('auto-collapse is off by default', () => {
  it('a click in the editor area changes nothing; no aria-expanded on the tabs', async () => {
    await ready();
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    await click(welcome());
    expect(height()).toBe(320);
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'expanded');
    for (const t of tabs()) expect(t).not.toHaveAttribute('aria-expanded');
  });
});

describe('with auto-collapse on', () => {
  beforeEach(() => setAutoCollapse(true));

  it('a click in the editor area collapses the bottom group to its tab strip, after the click', async () => {
    await ready();
    for (const t of tabs()) expect(t).toHaveAttribute('aria-expanded', 'true');
    await act(async () => welcome().dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(height()).toBe(320); // never at the press: it may be a drag
    await act(async () => {
      welcome().dispatchEvent(new Event('pointerup', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(height()).toBe(STRIP_FALLBACK_PX);
    expect(editorHeight()).toBe(740 - STRIP_FALLBACK_PX);
    expect(useBottomPanel.getState().collapsed).toBe(true);
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'collapsed');
    expect(bottom().element).toHaveClass(COLLAPSED_CLASS);
    for (const t of tabs()) expect(t).toHaveAttribute('aria-expanded', 'false');
    // held there: a window resize or a splitter cannot pull it open
    act(() => api().layout(1280, 900));
    expect(height()).toBe(STRIP_FALLBACK_PX);
  });

  it('a click on one of its tabs expands it to the last expanded height (never the strip)', async () => {
    await ready();
    act(() => bottom().api.setSize({ height: 250 }));
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    await click(tabOf('Compiles'));
    expect(height()).toBe(250);
    expect(useBottomPanel.getState().collapsed).toBe(false);
    for (const t of tabs()) expect(t).toHaveAttribute('aria-expanded', 'true');
    expect(bottom().element).not.toHaveClass(COLLAPSED_CLASS);
    // the user can resize it again (dockview's own minimum is back)
    act(() => bottom().api.setSize({ height: 60 }));
    expect(height()).toBe(GROUP_MIN_HEIGHT);
  });

  it('a click on the empty part of its tab strip expands it too', async () => {
    await ready();
    await click(welcome());
    const strip = bottom().element.querySelector(':scope > .dv-tabs-and-actions-container')!;
    await click(strip);
    expect(height()).toBe(320);
  });

  it('clicks in its own panels, on a splitter or outside the workbench (menu bar, dialogs) do not collapse it', async () => {
    await ready();
    await click(document.querySelector('[data-tour="problems"]')!);
    expect(height()).toBe(320);
    const sash = document.querySelector('.dv-sash');
    expect(sash).not.toBeNull();
    await click(sash!);
    expect(height()).toBe(320);
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    await click(outside);
    expect(height()).toBe(320);
    outside.remove();
  });

  it('stays open while the focus is inside it (typing in a terminal)', async () => {
    await ready();
    const field = document.createElement('input');
    document.querySelector('[data-tour="problems"]')!.appendChild(field);
    act(() => field.focus());
    await click(welcome()); // jsdom moves no focus on a press: the field keeps it, like a press that keeps the terminal focused
    expect(height()).toBe(320);
    field.remove();
  });

  it('focus moving into the editor area from the keyboard collapses it; focus moving into it expands it', async () => {
    await ready();
    const editorField = document.createElement('input');
    welcome().appendChild(editorField);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      editorField.focus();
    });
    expect(height()).toBe(STRIP_FALLBACK_PX);
    act(() => (tabOf('Problems') as HTMLElement).focus());
    expect(height()).toBe(320);
    editorField.remove();
  });

  it('focus a click in the panel sent elsewhere (a Problems row revealing its node) keeps it open', async () => {
    await ready();
    const editorField = document.createElement('input');
    welcome().appendChild(editorField);
    await click(document.querySelector('[data-tour="problems"]')!);
    act(() => editorField.focus());
    expect(height()).toBe(320);
    editorField.remove();
  });

  it('showing a bottom panel from code or a key (workbench.showPanel, setActive) expands it', async () => {
    await ready();
    await click(welcome());
    act(() => workbench.showPanel('compiles'));
    expect(height()).toBe(320);
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    act(() => api().getPanel('agent')!.api.setActive());
    expect(height()).toBe(320);
    // showing a panel elsewhere does not
    await click(welcome());
    act(() => workbench.showPanel('inspector'));
    expect(height()).toBe(STRIP_FALLBACK_PX);
  });

  it('never in the middle of a drag: a drag that started elsewhere collapses it when it ends', async () => {
    await ready();
    await act(async () => {
      welcome().dispatchEvent(new Event('pointerdown', { bubbles: true }));
      welcome().dispatchEvent(new Event('dragstart', { bubbles: true }));
    });
    expect(height()).toBe(320);
    // Chromium cancels the press right after dragstart: the drag still runs
    await act(async () => {
      welcome().dispatchEvent(new Event('pointercancel', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(height()).toBe(320);
    await act(async () => welcome().dispatchEvent(new Event('dragend', { bubbles: true })));
    expect(height()).toBe(STRIP_FALLBACK_PX);
  });

  it('is saved at its expanded height and starts collapsed after a reload; the saved format is unchanged', async () => {
    const r = await ready();
    act(() => bottom().api.setSize({ height: 280 }));
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    r.unmount(); // flushes the layout
    const saved = readLayout()!;
    const area = findBottomArea(saved.grid)!;
    expect(area.height).toBe(280);
    const middle = (saved.grid.root.data as GridNode[])[1].data as GridNode[];
    expect(middle[0].size! + middle[1].size!).toBe(740);
    expect(useBottomPanel.getState().collapsed).toBe(false);
    // the next page
    renderWorkbench();
    await waitFor(() => expect(getDockApi()).not.toBeNull());
    expect(useBottomPanel.getState().collapsed).toBe(true);
    // a page that starts collapsed keeps the contents at their saved size too (a restored terminal fits once)
    expect(api().getPanel('problems')!.view.content.element.style.height).toBe(`${280 - STRIP_FALLBACK_PX}px`);
    await click(tabOf('Problems'));
    expect(height()).toBe(280);
    expect(api().getPanel('problems')!.view.content.element.style.height).toBe('100%');
  });

  it('turning it off expands at once; turning it on waits until the user works elsewhere', async () => {
    await ready();
    await click(welcome());
    act(() => setAutoCollapse(false));
    expect(height()).toBe(320);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('0');
    for (const t of tabs()) expect(t).not.toHaveAttribute('aria-expanded');
    await click(welcome());
    expect(height()).toBe(320);
    act(() => setAutoCollapse(true));
    expect(height()).toBe(320);
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
  });

  it('Reset layout while collapsed gives the new default, expanded and resizable', async () => {
    await ready();
    act(() => bottom().api.setSize({ height: 200 }));
    await click(welcome());
    act(() => workbench.resetLayout());
    await act(async () => {});
    expect(height()).toBe(320);
    expect(useBottomPanel.getState().collapsed).toBe(false);
    act(() => bottom().api.setSize({ height: 400 }));
    expect(height()).toBe(400);
  });

  it('a collapsed strip whose groups change (a tab split off beside it) expands', async () => {
    await ready();
    await click(welcome());
    await act(async () => {
      api().getPanel('history')!.api.moveTo({ group: bottom(), position: 'right' });
    });
    expect(useBottomPanel.getState().collapsed).toBe(false);
    expect(height()).toBe(320);
    expect(api().getPanel('history')!.group.api.height).toBe(320);
  });

  it('a collapsed strip that gains a group beside it without any activation (an inactive panel split off) expands', async () => {
    await ready();
    await click(welcome());
    await act(async () => api().getPanel('history')!.api.close());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    const active = api().activePanel?.id;
    await act(async () => {
      api().addPanel({ ...panelOptions('history'), position: { referenceGroup: bottom(), direction: 'right' }, inactive: true });
    });
    expect(api().activePanel?.id).toBe(active); // nothing was shown: only the area's shape changed
    expect(useBottomPanel.getState().collapsed).toBe(false);
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'expanded');
    expect(height()).toBe(320);
    expect(api().getPanel('history')!.group.api.height).toBe(320);
    expect(api().getPanel('problems')!.view.content.element.style.height).toBe('100%'); // no longer pinned
  });

  it('a collapsed area that goes away (all its panels closed) leaves no collapsed state behind', async () => {
    await ready();
    await click(welcome());
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'collapsed');
    await act(async () => {
      for (const id of ['problems', 'agent', 'compiles', 'history']) api().getPanel(id)!.api.close();
    });
    expect(useBottomPanel.getState().collapsed).toBe(false);
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'expanded');
  });

  it('a click elsewhere whose command shows a bottom panel never collapses it (decided after the click ran: no flicker)', async () => {
    await ready();
    const button = document.createElement('button');
    button.addEventListener('click', () => workbench.showPanel('compiles'));
    welcome().appendChild(button);
    const seen: boolean[] = [];
    const off = useBottomPanel.subscribe((s) => seen.push(s.collapsed));
    await act(async () => {
      button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      button.dispatchEvent(new Event('pointerup', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    off();
    expect(seen).not.toContain(true);
    expect(height()).toBe(320);
    button.remove();
  });

  it('a press the browser cancels (pointercancel: a touch scroll) ends the press: a later keyboard focus move still collapses it', async () => {
    await ready();
    const problems = document.querySelector('[data-tour="problems"]')!;
    await act(async () => {
      problems.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      problems.dispatchEvent(new Event('pointercancel', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(height()).toBe(320);
    const editorField = document.createElement('input');
    welcome().appendChild(editorField);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      editorField.focus();
    });
    expect(height()).toBe(STRIP_FALLBACK_PX);
    editorField.remove();
  });

  it('a closed tab or a new one in the collapsed group keeps it collapsed', async () => {
    await ready();
    await click(welcome());
    await act(async () => api().getPanel('history')!.api.close());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    expect(tabs()).toHaveLength(3);
    for (const t of tabs()) expect(t).toHaveAttribute('aria-expanded', 'false');
  });

  it('an empty main area (its last tab closed) keeps the bottom area under it; nothing collapses without a bottom area or while a group is maximized', async () => {
    await ready();
    act(() => api().getPanel('welcome')!.api.close());
    await click(document.querySelector('[data-tour="explorer"]')!);
    expect(useBottomPanel.getState().collapsed).toBe(true); // the placeholder is the main area above it
    act(() => workbench.resetLayout());
    // the bottom panels moved into the right column: no bottom area
    act(() => {
      for (const id of ['problems', 'agent', 'compiles', 'history']) api().getPanel(id)!.api.moveTo({ group: api().getPanel('inspector')!.group });
    });
    await click(document.querySelector('[data-tour="explorer"]')!);
    expect(useBottomPanel.getState().collapsed).toBe(false);
    act(() => workbench.resetLayout());
    act(() => api().getPanel('welcome')!.group.api.maximize());
    await click(welcome());
    expect(useBottomPanel.getState().collapsed).toBe(false);
  });

  it('moves smoothly (eased frames) and keeps the visible contents at their size while it moves', async () => {
    reduced = false;
    setAutoCollapse(false);
    await ready();
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    const content = api().getPanel('problems')!.view.content.element;
    expect(content.style.height).toBe('100%');
    act(() => {
      installBottomPanel(api(), root(), { durationMs: 100, afterRelease: (fn) => fn() });
      setAutoCollapse(true);
    });
    act(() => {
      welcome().dispatchEvent(new Event('pointerdown', { bubbles: true }));
      welcome().dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) {
      act(() => vi.advanceTimersByTime(16));
      seen.push(height());
      if (i === 2) expect(content.style.height).toBe(`${320 - STRIP_FALLBACK_PX}px`); // jsdom has no layout: the strip is the fallback
    }
    expect(seen.some((h) => h > STRIP_FALLBACK_PX && h < 320)).toBe(true);
    expect([...seen].sort((a, b) => b - a)).toEqual(seen); // only down
    expect(height()).toBe(STRIP_FALLBACK_PX);
    // collapsed, they keep that size (clipped): a terminal is never fitted to the strip (its shell would get 1 row)
    expect(content.style.height).toBe(`${320 - STRIP_FALLBACK_PX}px`);
    // expanding pins the contents at their final size from the first frame (a terminal fits once)
    act(() => workbench.showPanel('problems'));
    act(() => vi.advanceTimersByTime(16));
    expect(content.style.height).toBe(`${320 - STRIP_FALLBACK_PX}px`);
    for (let i = 0; i < 12; i++) act(() => vi.advanceTimersByTime(16));
    expect(height()).toBe(320);
    expect(content.style.height).toBe('100%');
    // a collapse in the middle of an expand never takes the in-between height for the expanded one
    act(() => {
      welcome().dispatchEvent(new Event('pointerdown', { bubbles: true }));
      welcome().dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    for (let i = 0; i < 12; i++) act(() => vi.advanceTimersByTime(16));
    act(() => workbench.showPanel('problems'));
    act(() => vi.advanceTimersByTime(48));
    expect(height()).toBeGreaterThan(STRIP_FALLBACK_PX);
    expect(height()).toBeLessThan(320);
    act(() => {
      welcome().dispatchEvent(new Event('pointerdown', { bubbles: true }));
      welcome().dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    // … and keeps the contents at their expanded size (a terminal sees no in-between size)
    expect(content.style.height).toBe(`${320 - STRIP_FALLBACK_PX}px`);
    for (let i = 0; i < 12; i++) act(() => vi.advanceTimersByTime(16));
    expect(height()).toBe(STRIP_FALLBACK_PX);
    act(() => workbench.showPanel('problems'));
    for (let i = 0; i < 12; i++) act(() => vi.advanceTimersByTime(16));
    expect(height()).toBe(320);
  });

  it('with reduced motion it jumps (no frames); collapsed, the contents keep their size; expanded, they follow it again', async () => {
    await ready();
    const content = api().getPanel('problems')!.view.content.element;
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    expect(content.style.height).toBe(`${320 - STRIP_FALLBACK_PX}px`);
    act(() => workbench.showPanel('problems'));
    expect(height()).toBe(320);
    expect(content.style.height).toBe('100%');
  });
});

describe('the pin at the far right of the bottom strip (Visual Studio: pinned = it stays open = auto-collapse off)', () => {
  const pins = () => screen.queryAllByRole('button', { name: PIN_LABEL });
  const pin = () => {
    const all = pins();
    expect(all).toHaveLength(1);
    return all[0];
  };
  /** A real click on the pin (press, mousedown, release, click) and the moment after it. */
  async function clickPin() {
    await userEvent.setup().click(pin());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }

  it('sits in the right header-actions slot of the bottom group only: not on the editor group or the side bars', async () => {
    await ready();
    const strip = bottom().element.querySelector(':scope > .dv-tabs-and-actions-container')!;
    const right = strip.querySelector(':scope > .dv-right-actions-container')!;
    expect(right).toContainElement(pin());
    expect(strip.lastElementChild).toBe(right); // after the tabs and the empty part: the far right
    for (const g of api().groups) {
      if (g !== bottom()) expect(g.element.querySelector(':scope > .dv-tabs-and-actions-container > .dv-right-actions-container button')).toBeNull();
    }
    expect(useBottomPanel.getState().pinGroup).toBe(bottom().id);
    expect(pin()).toHaveAttribute('aria-pressed', 'true'); // off by default = pinned
  });

  it('a bottom area of groups side by side has one pin, on the rightmost group; without a bottom area there is none', async () => {
    await ready();
    await act(async () => {
      api().getPanel('history')!.api.moveTo({ group: bottom(), position: 'right' });
    });
    const history = () => api().getPanel('history')!.group;
    expect(history()).not.toBe(bottom());
    expect(history().element).toContainElement(pin());
    await act(async () => {
      api().getPanel('history')!.api.moveTo({ group: bottom(), position: 'left' });
    });
    expect(history()).not.toBe(bottom());
    expect(bottom().element).toContainElement(pin());
    await act(async () => api().getPanel('welcome')!.api.close());
    expect(bottom().element).toContainElement(pin()); // an empty main area still has the bottom area under it
    await act(async () => {
      for (const id of ['problems', 'agent', 'compiles', 'history']) api().getPanel(id)!.api.moveTo({ group: api().getPanel('inspector')!.group });
    });
    expect(pins()).toHaveLength(0);
    expect(useBottomPanel.getState().pinGroup).toBeNull();
    act(() => workbench.resetLayout());
    await act(async () => {});
    expect(bottom().element).toContainElement(pin());
  });

  it('a click only changes the setting: it never collapses or expands the panel by itself', async () => {
    await ready();
    // pinned → auto-hide: it stays open until the user works elsewhere
    await clickPin();
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    expect(localStorage.getItem(AUTO_COLLAPSE_STORAGE_KEY)).toBe('1');
    expect(pin()).toHaveAttribute('aria-pressed', 'false');
    expect(height()).toBe(320);
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'expanded');
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    // open and auto-hide → pinned: stays open, and stays open after a click elsewhere
    act(() => workbench.showPanel('problems'));
    expect(height()).toBe(320);
    await clickPin();
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    expect(height()).toBe(320);
    await click(welcome());
    expect(height()).toBe(320);
  });

  it('the collapsed strip still shows the pin: a click on it pins the panel open again (turning the setting off expands it)', async () => {
    setAutoCollapse(true);
    await ready();
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    expect(bottom().element).toContainElement(pin());
    expect(pin()).toHaveAttribute('aria-pressed', 'false');
    expect(pin()).not.toHaveAttribute('aria-expanded'); // a toggle button, not a tab
    await clickPin();
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    expect(height()).toBe(320);
    expect(root()).toHaveAttribute(BOTTOM_STATE_ATTR, 'expanded');
    expect(pin()).toHaveAttribute('aria-pressed', 'true');
    await click(welcome());
    expect(height()).toBe(320);
  });

  it('follows View → Auto-collapse bottom panel (one setting)', async () => {
    await ready();
    act(() => setAutoCollapse(true));
    expect(pin()).toHaveAttribute('aria-pressed', 'false');
    act(() => setAutoCollapse(false));
    expect(pin()).toHaveAttribute('aria-pressed', 'true');
  });

  it('a click leaves the keyboard in the panel (a terminal keeps it); auto-hide then waits while the focus is there', async () => {
    await ready();
    const field = document.createElement('input');
    document.querySelector('[data-tour="problems"]')!.appendChild(field);
    act(() => field.focus());
    await clickPin();
    expect(useBottomPanel.getState().autoCollapse).toBe(true);
    expect(field).toHaveFocus();
    await click(welcome()); // jsdom moves no focus on a press: the field keeps it
    expect(height()).toBe(320);
    field.remove();
  });

  it('keyboard: Tab onto the pin of a collapsed strip expands it (like its tabs); Space pins it open', async () => {
    setAutoCollapse(true);
    await ready();
    await click(welcome());
    expect(height()).toBe(STRIP_FALLBACK_PX);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
      pin().focus();
    });
    expect(height()).toBe(320);
    await userEvent.setup().keyboard(' ');
    expect(useBottomPanel.getState().autoCollapse).toBe(false);
    expect(pin()).toHaveFocus();
    expect(height()).toBe(320);
  });

  it('unmounting the workbench forgets the pin group', async () => {
    const r = await ready();
    expect(useBottomPanel.getState().pinGroup).not.toBeNull();
    r.unmount();
    expect(useBottomPanel.getState().pinGroup).toBeNull();
  });
});

it('unmounting the workbench removes its listeners and marks', async () => {
  setAutoCollapse(true);
  const r = await ready();
  const tab = tabs()[0];
  const removed = vi.spyOn(document, 'removeEventListener');
  r.unmount();
  for (const type of ['pointerdown', 'pointerup', 'pointercancel', 'keydown', 'focusin', 'dragstart', 'dragend', 'drop']) {
    expect(removed).toHaveBeenCalledWith(type, expect.any(Function), true);
  }
  expect(tab).not.toHaveAttribute('aria-expanded');
  expect(useBottomPanel.getState().collapsed).toBe(false);
  // a press after the unmount does nothing (no error, no state)
  const el = document.createElement('div');
  document.body.appendChild(el);
  await click(el);
  expect(useBottomPanel.getState().collapsed).toBe(false);
  el.remove();
});
