import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { __resetCommandsForTests } from '../commands/registry';
import { installGlobalKeybindings } from '../commands/keybindings';
import { useStore } from '../state/store';
import { resetTerminalShellForTests } from '../state/terminalShell';
import { resetUiForTests, useUi, type ThemeMode } from '../state/ui';
import { resetViewForTests, useView } from '../state/view';
import { resetWorkbenchForTests, workbench } from '../state/workbench';
import { createAppTheme } from '../theme';
import { TUTORIAL_GRAPH } from './checks';
import { ADVANCE_DELAY_MS, __resetTutorialForTests, skipStep as skipStepForTest, startTutorial, useTutorial } from './controller';
import { PROGRESS_KEY } from './engine';
import { CARD_GAP, intersectRect, intersects } from './geometry';
import { stepIndex, TUTORIAL_STEPS } from './steps';
import { DEFAULT_SPOTLIGHT_PADDING, TutorialOverlay } from './TutorialOverlay';
import { loadProject } from './testing';
import { onUiEvent, type UiEvents } from '../state/events';
import { saveChoice } from '../launcher/model';
import { resetLauncherForTests, setLauncherFetchForTests } from '../launcher/state';
import { resetTerminalsForTests, setTerminalDepsForTests } from '../terminal/terminals';
import type { AgentCli } from '../../shared/types';

const initial = useStore.getState();
const extra: HTMLElement[] = [];

beforeEach(() => {
  vi.useRealTimers();
  useStore.setState(initial, true);
  resetUiForTests();
  resetWorkbenchForTests();
  resetViewForTests();
  __resetCommandsForTests();
  __resetTutorialForTests();
  resetTerminalShellForTests();
});

afterEach(() => {
  __resetTutorialForTests();
  for (const el of extra.splice(0)) el.remove();
  vi.restoreAllMocks();
});

function renderOverlay(mode: ThemeMode = 'dark') {
  return render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <TutorialOverlay />
    </ThemeProvider>,
  );
}

/** Add an element with `data-tour` and a fake on-screen rect. */
function target(tour: string, rect: { x: number; y: number; width: number; height: number }, parent: HTMLElement = document.body): HTMLElement {
  const el = document.createElement('div');
  el.setAttribute('data-tour', tour);
  el.getBoundingClientRect = () => new DOMRect(rect.x, rect.y, rect.width, rect.height);
  parent.appendChild(el);
  if (parent === document.body) extra.push(el);
  return el;
}

function goTo(id: string) {
  act(() => startTutorial(stepIndex(id)));
}

const card = () => screen.getByTestId('tutorial-card');
const cutouts = () => screen.queryAllByTestId('tutorial-cutout');

/** An xyflow-like node element inside `editor`. */
function node(editor: HTMLElement, id: string, rect: { x: number; y: number; width: number; height: number }): HTMLElement {
  const el = document.createElement('div');
  el.className = 'react-flow__node';
  el.setAttribute('data-id', id);
  el.getBoundingClientRect = () => new DOMRect(rect.x, rect.y, rect.width, rect.height);
  editor.appendChild(el);
  return el;
}

/** An element's (mocked) rect with a margin of 10 px — what the card keeps clear of. */
function padded(el: Element) {
  const r = el.getBoundingClientRect();
  return { x: r.left - 10, y: r.top - 10, width: r.width + 20, height: r.height + 20 };
}

/** The card's rect as the overlay placed it (jsdom has no layout: width from the style, fallback height). */
function cardBox() {
  const c = card();
  return { x: parseFloat(c.style.left), y: parseFloat(c.style.top), width: 340, height: 260 };
}

/** Put nodes of the given types into the scratch graph (ids button1, label1; the App node is `app`). */
function addNodes(...types: string[]) {
  act(() =>
    useStore.getState().updateGraph(TUTORIAL_GRAPH, (g) => ({
      ...g,
      nodes: [
        ...g.nodes,
        ...types.map((type) => ({ id: `${type.split('/')[1]}1`, type, action: '', inputs: [], outputs: [] })),
      ],
    })),
  );
}

/** The terminal feature's `POST /api/agents/launch`, faked: records the request, answers `terminal`. */
function fakeLaunch(terminalId = 't-new') {
  const launchAgent = vi.fn((req: { agent: AgentCli }) =>
    Promise.resolve({ terminal: { id: terminalId, title: req.agent, kind: 'agent' as const, agent: req.agent, shell: 'default' as const, cols: 80, rows: 24, running: true, createdAt: '2026-09-30T12:00:00.000Z' } }),
  );
  setTerminalDepsForTests({ api: { launchAgent, createTerminal: vi.fn(), deleteTerminal: vi.fn() } });
  return launchAgent;
}

describe('first-visit invitation', () => {
  it('appears once the project is loaded when there is no progress yet', async () => {
    renderOverlay();
    expect(screen.queryByTestId('tutorial-invitation')).toBeNull();
    act(() => loadProject());
    const inv = await screen.findByRole('region', { name: 'New to halugraph?' });
    expect(inv).toHaveTextContent('Start by telling the AI what to make');
    // non-modal: no dialog role, nothing focused
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(inv.contains(document.activeElement)).toBe(false);
  });

  it('(chat first) Show me starts the guide in the chat: the simple view, no card of the tour, no graph', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    await user.click(screen.getByRole('button', { name: 'Show me' }));
    expect(screen.queryByTestId('tutorial-invitation')).toBeNull();
    expect(screen.queryByTestId('tutorial-card')).toBeNull();
    expect(useTutorial.getState()).toMatchObject({ status: 'running', chapter: 'chat' });
    expect(useView.getState().view).toBe('simple');
    expect(useStore.getState().graphs[TUTORIAL_GRAPH]).toBeUndefined();
  });

  it('the tour begins at its first step', () => {
    loadProject();
    renderOverlay();
    act(() => startTutorial());
    expect(within(card()).getByText('1 / 13')).toBeInTheDocument();
    expect(within(card()).getByRole('heading', { name: 'Welcome to halugraph' })).toBeInTheDocument();
    expect(useStore.getState().graphs[TUTORIAL_GRAPH]).toBeDefined();
  });

  it('Not now dismisses it for good', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    await user.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByTestId('tutorial-invitation')).toBeNull();
    expect(localStorage.getItem(PROGRESS_KEY)).toBe('dismissed');
  });

  it('is not shown after the tutorial was done or dismissed', () => {
    localStorage.setItem(PROGRESS_KEY, 'done');
    loadProject();
    renderOverlay();
    expect(screen.queryByTestId('tutorial-invitation')).toBeNull();
    expect(screen.queryByTestId('tutorial-card')).toBeNull();
  });

  it('resumes the stored step after a reload instead', () => {
    localStorage.setItem(PROGRESS_KEY, 'explorer');
    loadProject();
    renderOverlay();
    expect(screen.queryByTestId('tutorial-invitation')).toBeNull();
    expect(card()).toHaveAttribute('data-step', 'explorer');
    expect(within(card()).getByText('2 / 13')).toBeInTheDocument();
  });
});

describe('toasts keep clear of the tutorial', () => {
  it('publishes the card and spotlight rects for the toast stack while running, and clears them after', () => {
    target('explorer', { x: 0, y: 40, width: 260, height: 600 });
    loadProject();
    const r = renderOverlay();
    goTo('explorer');
    const avoid = useUi.getState().toastAvoid;
    expect(avoid.length).toBeGreaterThanOrEqual(2);
    // the spotlight hole and the card (beside it)
    expect(avoid).toContainEqual(expect.objectContaining({ x: 0, width: 260 + DEFAULT_SPOTLIGHT_PADDING }));
    expect(avoid.some((a) => a.x === 260 + DEFAULT_SPOTLIGHT_PADDING + CARD_GAP)).toBe(true);
    act(() => __resetTutorialForTests());
    expect(useUi.getState().toastAvoid).toEqual([]);
    r.unmount();
  });
});

describe('spotlight', () => {
  it('cuts a padded rounded hole around the target and never blocks the pointer', () => {
    target('explorer', { x: 0, y: 40, width: 260, height: 600 });
    loadProject();
    renderOverlay();
    goTo('explorer');
    const svg = screen.getByTestId('tutorial-spotlight');
    expect(getComputedStyle(svg).pointerEvents).toBe('none');
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    const [hole] = cutouts();
    const p = DEFAULT_SPOTLIGHT_PADDING;
    expect(hole).toHaveAttribute('x', '0'); // clamped at the viewport edge
    expect(hole).toHaveAttribute('y', String(40 - p));
    expect(hole).toHaveAttribute('width', String(260 + p));
    expect(hole).toHaveAttribute('height', String(600 + 2 * p));
    expect(hole).toHaveAttribute('rx', '8');
    expect(screen.getAllByTestId('tutorial-ring')).toHaveLength(1);
    expect(screen.getByTestId('tutorial-dim')).toBeInTheDocument();
  });

  it('puts the card beside the target without covering it', () => {
    target('explorer', { x: 0, y: 40, width: 260, height: 600 });
    loadProject();
    renderOverlay();
    goTo('explorer');
    expect(card()).toHaveAttribute('data-side', 'right');
    expect(card().style.left).toBe(`${260 + DEFAULT_SPOTLIGHT_PADDING + CARD_GAP}px`);
  });

  it('spotlights several targets (library + canvas while adding nodes)', () => {
    target('library', { x: 0, y: 40, width: 260, height: 600 });
    target(`graph:${TUTORIAL_GRAPH}`, { x: 262, y: 40, width: 500, height: 500 });
    loadProject();
    renderOverlay();
    goTo('add-button');
    expect(cutouts()).toHaveLength(2);
    // right of the library would cover the canvas: the card takes the corner covering the least of both
    expect(card()).toHaveAttribute('data-side', 'corner');
    expect(intersects(cardBox(), { x: 0, y: 40, width: 260, height: 600 })).toBe(false);
    const covered = intersectRect(cardBox(), { x: 262, y: 40, width: 500, height: 500 });
    expect((covered?.width ?? 0) * (covered?.height ?? 0)).toBeLessThan(340 * 260 * 0.1);
  });

  it('centers the card and offers "Show me" when the target is not in the DOM', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('agent');
    const show = vi.spyOn(workbench, 'showPanel');
    expect(card()).toHaveAttribute('data-side', 'center');
    expect(cutouts()).toHaveLength(0);
    await user.click(within(card()).getByRole('button', { name: 'Show me' }));
    expect(show).toHaveBeenCalledWith('agent');
  });

  it('follows a target that appears later (panel opened)', async () => {
    loadProject();
    renderOverlay();
    goTo('agent');
    expect(cutouts()).toHaveLength(0);
    act(() => void target('agent', { x: 300, y: 500, width: 400, height: 200 }));
    await waitFor(() => expect(cutouts()).toHaveLength(1));
    expect(card()).not.toHaveAttribute('data-side', 'center');
    expect(within(card()).queryByRole('button', { name: 'Show me' })).toBeNull();
  });

  it('follows a target that moves or resizes', async () => {
    const el = target('explorer', { x: 0, y: 40, width: 260, height: 600 });
    loadProject();
    renderOverlay();
    goTo('explorer');
    el.getBoundingClientRect = () => new DOMRect(0, 40, 300, 600);
    act(() => void window.dispatchEvent(new Event('resize')));
    await waitFor(() => expect(cutouts()[0]).toHaveAttribute('width', String(300 + DEFAULT_SPOTLIGHT_PADDING)));
  });

  it('stays put while its spot beside the target is still good (no jumping), follows when it is not', async () => {
    // the card has a real size (jsdom has no layout; a guessed size is never kept)
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-tutorial-card') ? new DOMRect(0, 0, 340, 240) : original.call(this);
    });
    const el = target('explorer', { x: 0, y: 40, width: 260, height: 600 });
    loadProject();
    renderOverlay();
    goTo('explorer');
    // centered on the target with its measured height (the card mounts a render late, in a Portal)
    const top = card().style.top;
    expect(top).toBe(`${40 + 300 - 120}px`);
    el.getBoundingClientRect = () => new DOMRect(0, 40, 260, 500); // shorter: a fresh placement would center lower
    act(() => void window.dispatchEvent(new Event('resize')));
    await waitFor(() => expect(cutouts()[0]).toHaveAttribute('height', String(500 + 2 * DEFAULT_SPOTLIGHT_PADDING)));
    expect(card().style.top).toBe(top);
    el.getBoundingClientRect = () => new DOMRect(0, 40, 400, 500); // wider: the old spot would cover it
    act(() => void window.dispatchEvent(new Event('resize')));
    await waitFor(() => expect(card().style.left).toBe(`${400 + DEFAULT_SPOTLIGHT_PADDING + CARD_GAP}px`));
  });

  it('treats zero-sized (hidden) targets as missing', () => {
    target('explorer', { x: 0, y: 0, width: 0, height: 0 });
    loadProject();
    renderOverlay();
    goTo('explorer');
    expect(cutouts()).toHaveLength(0);
    expect(card()).toHaveAttribute('data-side', 'center');
  });

  it('centered steps (welcome) dim everything without a cutout', () => {
    loadProject();
    renderOverlay();
    goTo('welcome');
    expect(cutouts()).toHaveLength(0);
    expect(screen.getByTestId('tutorial-dim')).toBeInTheDocument();
    expect(card()).toHaveAttribute('data-side', 'center');
  });

  it('spotlights the Inspector action field once the label is selected', () => {
    const inspector = target('inspector', { x: 700, y: 40, width: 300, height: 500 });
    target('inspector-action', { x: 710, y: 200, width: 280, height: 90 }, inspector);
    loadProject();
    renderOverlay();
    goTo('label-action');
    act(() => {
      useStore.getState().updateGraph(TUTORIAL_GRAPH, (g) => ({
        ...g,
        nodes: [...g.nodes, { id: 'label1', type: 'ui/label', action: '', inputs: [], outputs: [] }],
      }));
    });
    // not selected yet: the Inspector panel (no canvas in this test)
    expect(cutouts()).toHaveLength(1);
    expect(cutouts()[0]).toHaveAttribute('height', String(500 + 2 * DEFAULT_SPOTLIGHT_PADDING));
    act(() => useStore.getState().setSelection({ graph: TUTORIAL_GRAPH, nodes: ['label1'], edges: [] }));
    return waitFor(() => expect(cutouts()[0]).toHaveAttribute('height', String(90 + 2 * DEFAULT_SPOTLIGHT_PADDING)));
  });

  it('keeps the card off the nodes being wired (it would otherwise sit in the canvas corner)', async () => {
    const canvas = target(`graph:${TUTORIAL_GRAPH}`, { x: 262, y: 60, width: 1008, height: 700 });
    // jsdom viewport is 1024x768: the canvas fills it, so the card has to go inside
    const nodes = [node(canvas, 'button1', { x: 640, y: 470, width: 240, height: 130 }), node(canvas, 'label1', { x: 700, y: 610, width: 240, height: 90 })];
    loadProject();
    renderOverlay();
    goTo('wire-click');
    addNodes('ui/button', 'ui/label');
    await waitFor(() => expect(cutouts()).toHaveLength(3)); // the canvas + a ring around each node to wire
    for (const n of nodes) expect(intersects(cardBox(), n.getBoundingClientRect() as unknown as { x: number; y: number; width: number; height: number })).toBe(false);
  });

  it('keeps the card off nodes that are not spotlighted too (keep-clear)', async () => {
    const canvas = target(`graph:${TUTORIAL_GRAPH}`, { x: 262, y: 60, width: 1008, height: 700 });
    // the one free-ish corner of the (1024x768) screen is top-left — where this node sits
    const app = node(canvas, 'app', { x: 270, y: 70, width: 200, height: 150 });
    loadProject();
    renderOverlay();
    goTo('rewire-tip');
    await waitFor(() => expect(cutouts()).toHaveLength(1)); // just the canvas
    expect(intersects(cardBox(), padded(app))).toBe(false);
  });

  it('rings only the visible part of a node panned half out of the canvas', async () => {
    const canvas = target(`graph:${TUTORIAL_GRAPH}`, { x: 262, y: 60, width: 700, height: 400 });
    canvas.style.overflow = 'hidden';
    node(canvas, 'button1', { x: 300, y: 100, width: 200, height: 100 });
    node(canvas, 'label1', { x: 600, y: 400, width: 200, height: 120 }); // bottom 520, canvas ends at 460
    loadProject();
    renderOverlay();
    goTo('wire-click');
    addNodes('ui/button', 'ui/label');
    await waitFor(() => expect(cutouts()).toHaveLength(3));
    const p = DEFAULT_SPOTLIGHT_PADDING;
    expect(cutouts()[2]).toHaveAttribute('y', String(400 - p));
    expect(cutouts()[2]).toHaveAttribute('height', String(60 + 2 * p));
  });

  it('scrolls the Inspector to show the action field when it is cut off', async () => {
    const inspector = target('inspector', { x: 700, y: 40, width: 300, height: 300 });
    inspector.style.overflowY = 'auto';
    Object.defineProperty(inspector, 'scrollHeight', { value: 900 });
    Object.defineProperty(inspector, 'clientHeight', { value: 300 });
    target('inspector-action', { x: 710, y: 280, width: 280, height: 120 }, inspector); // bottom 400 > 340
    loadProject();
    renderOverlay();
    goTo('label-action');
    addNodes('ui/label');
    act(() => useStore.getState().setSelection({ graph: TUTORIAL_GRAPH, nodes: ['label1'], edges: [] }));
    await waitFor(() => expect(inspector.scrollTop).toBe(400 - 340 + 8));
  });

  it('scrolls the Library to show the node type to add, and rings it', async () => {
    const library = target('library', { x: 0, y: 40, width: 260, height: 400 });
    library.style.overflowY = 'auto';
    Object.defineProperty(library, 'scrollHeight', { value: 1200 });
    Object.defineProperty(library, 'clientHeight', { value: 400 });
    target(`graph:${TUTORIAL_GRAPH}`, { x: 262, y: 40, width: 700, height: 600 });
    let rowTop = 600; // below the Library's bottom (440): scrolled out of sight
    const row = document.createElement('div');
    row.setAttribute('data-item', 'e:cat:ui:ui/button');
    row.getBoundingClientRect = () => new DOMRect(0, rowTop - library.scrollTop, 250, 40);
    library.appendChild(row);
    loadProject();
    renderOverlay();
    goTo('add-button');
    await waitFor(() => expect(library.scrollTop).toBe(600 + 40 - 440 + 8));
    rowTop = 600; // (the mock follows scrollTop) → now at 392..432: visible, ringed
    act(() => window.dispatchEvent(new Event('resize')));
    await waitFor(() => expect(cutouts()).toHaveLength(3));
    expect(Number(cutouts()[2].getAttribute('y'))).toBe(600 - 208 - DEFAULT_SPOTLIGHT_PADDING);
    // the user scrolls away: the tutorial does not fight them
    library.scrollTop = 0;
    act(() => window.dispatchEvent(new Event('resize')));
    await waitFor(() => expect(cutouts()).toHaveLength(2));
    expect(library.scrollTop).toBe(0);
  });

  it('respects prefers-reduced-motion', () => {
    const original = window.matchMedia;
    window.matchMedia = (query: string) => ({ ...original(query), matches: query.includes('reduce') });
    try {
      target('explorer', { x: 0, y: 40, width: 260, height: 600 });
      loadProject();
      renderOverlay();
      goTo('explorer');
      expect(cutouts()[0].style.transition).toBe('none');
      expect(card().style.transition === '' || card().style.transition === 'none').toBe(true);
    } finally {
      window.matchMedia = original;
    }
  });

  it('renders in the light theme', () => {
    target('explorer', { x: 0, y: 40, width: 260, height: 600 });
    loadProject();
    renderOverlay('light');
    goTo('explorer');
    expect(screen.getByTestId('tutorial-dim').getAttribute('fill')).toMatch(/rgba\(15, 23, 42/);
  });
});

describe('card', () => {
  it('shows the counter, title, markdown body and progress dots', () => {
    loadProject();
    renderOverlay();
    goTo('add-button');
    expect(within(card()).getByText('3 / 13')).toHaveAttribute('aria-label', 'Step 3 of 13');
    expect(within(card()).getByRole('heading', { name: 'Add a Button' })).toBeInTheDocument();
    expect(within(card()).getByText('Library').tagName).toBe('STRONG');
    const dots = screen.getAllByTestId('tutorial-dot');
    expect(dots).toHaveLength(TUTORIAL_STEPS.length);
    expect(dots[2]).toHaveAttribute('data-state', 'current');
    expect(dots[0]).toHaveAttribute('data-state', 'done');
    expect(dots[5]).toHaveAttribute('data-state', 'todo');
    expect(card()).toHaveAttribute('aria-modal', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('Tutorial step 3 of 13: Add a Button.');
  });

  it('Next is disabled on an action step, with the hint, "Do it for me" and "Skip this step"', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('add-button');
    expect(within(card()).getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(within(card()).getByTestId('tutorial-hint')).toHaveTextContent('Do it to continue');
    await user.click(within(card()).getByRole('button', { name: 'Skip this step' }));
    expect(card()).toHaveAttribute('data-step', 'add-label');
  });

  it('"Do it for me" and "Skip this step" are visibly separated (not one run of link text)', () => {
    loadProject();
    renderOverlay();
    goTo('add-button');
    const doIt = within(card()).getByRole('button', { name: 'Do it for me' });
    const skip = within(card()).getByRole('button', { name: 'Skip this step' });
    const sep = doIt.nextElementSibling as HTMLElement;
    expect(sep).not.toBe(skip);
    expect(sep).toHaveAttribute('aria-hidden', 'true');
    expect(sep).toHaveTextContent('·');
    expect(sep.nextElementSibling).toBe(skip);
  });

  it('Do it for me performs the step, shows the done text and moves on', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('add-button');
    await user.click(within(card()).getByRole('button', { name: 'Do it for me' }));
    expect(within(card()).getByTestId('tutorial-done')).toHaveTextContent('Button added!');
    expect(within(card()).queryByTestId('tutorial-hint')).toBeNull();
    expect(within(card()).getByRole('button', { name: 'Next' })).toBeEnabled();
    await waitFor(() => expect(card()).toHaveAttribute('data-step', 'add-label'), { timeout: ADVANCE_DELAY_MS + 1000 });
  });

  it('Back and Next navigate; the first step offers "No thanks" and "Let\'s go"', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('welcome');
    expect(within(card()).queryByRole('button', { name: 'Back' })).toBeNull();
    await user.click(within(card()).getByRole('button', { name: "Let's go" }));
    expect(card()).toHaveAttribute('data-step', 'explorer');
    await user.click(within(card()).getByRole('button', { name: 'Back' }));
    expect(card()).toHaveAttribute('data-step', 'welcome');
    await user.click(within(card()).getByRole('button', { name: 'No thanks' }));
    expect(screen.queryByTestId('tutorial-card')).toBeNull();
    expect(localStorage.getItem(PROGRESS_KEY)).toBe('dismissed');
  });

  it('the ✕ skips the whole tutorial', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('save');
    await user.click(within(card()).getByRole('button', { name: 'Skip tutorial' }));
    expect(screen.queryByTestId('tutorial-card')).toBeNull();
    expect(useTutorial.getState().status).toBe('idle');
  });

  it('Esc in the card dismisses without asking', () => {
    loadProject();
    renderOverlay();
    goTo('explorer');
    fireEvent.keyDown(card(), { key: 'Escape' });
    expect(screen.queryByTestId('tutorial-card')).toBeNull();
    expect(localStorage.getItem(PROGRESS_KEY)).toBe('dismissed');
  });

  it('Esc from the page (global keybinding) dismisses; Esc in the canvas does not', () => {
    const off = installGlobalKeybindings(window, { isMac: false });
    try {
      const canvas = target(`graph:${TUTORIAL_GRAPH}`, { x: 0, y: 0, width: 10, height: 10 });
      canvas.tabIndex = 0;
      loadProject();
      renderOverlay();
      goTo('explorer');
      canvas.focus();
      fireEvent.keyDown(canvas, { key: 'Escape', code: 'Escape' });
      expect(useTutorial.getState().status).toBe('running');
      canvas.blur();
      fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
      expect(useTutorial.getState().status).toBe('idle');
    } finally {
      off();
    }
  });

  it('moves keyboard focus into the card when started by the user', async () => {
    loadProject();
    renderOverlay();
    act(() => startTutorial());
    await waitFor(() => expect(document.activeElement).toBe(card()));
  });

  it('collapses to its header (per step) so it never hides the canvas', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('add-button');
    await user.click(within(card()).getByRole('button', { name: 'Collapse the tutorial card' }));
    expect(within(card()).queryByRole('heading', { name: 'Add a Button' })).toBeNull();
    expect(within(card()).queryByText(/holds every node type/)).toBeNull();
    expect(card()).toHaveTextContent('3 / 13Add a Button');
    expect(card()).toHaveAccessibleName('Tutorial: Add a Button');
    const expand = within(card()).getByRole('button', { name: 'Expand the tutorial card' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    await user.click(expand);
    expect(within(card()).getByRole('heading', { name: 'Add a Button' })).toBeInTheDocument();
    // a new step always opens expanded
    await user.click(within(card()).getByRole('button', { name: 'Collapse the tutorial card' }));
    act(() => skipStepForTest());
    expect(within(card()).getByRole('heading', { name: 'Add a Label' })).toBeInTheDocument();
  });

  it('keeps keyboard focus in the card when entering a step opens an editor that grabs it', async () => {
    const user = userEvent.setup();
    const canvas = target(`graph:${TUTORIAL_GRAPH}`, { x: 300, y: 60, width: 600, height: 500 });
    canvas.tabIndex = 0;
    const grabbed = vi.fn();
    canvas.addEventListener('focus', grabbed);
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => void window.setTimeout(() => canvas.focus(), 60));
    loadProject();
    renderOverlay();
    goTo('explorer');
    const next = within(card()).getByRole('button', { name: 'Next' });
    await user.click(next);
    expect(card()).toHaveAttribute('data-step', 'add-button');
    await waitFor(() => expect(grabbed).toHaveBeenCalled(), { timeout: 3000 });
    await waitFor(() => expect(card().contains(document.activeElement)).toBe(true), { timeout: 3000 });
  });

  it('keeps keyboard focus in the card when Next becomes disabled on the new step', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('explorer');
    const next = within(card()).getByRole('button', { name: 'Next' });
    next.focus();
    await user.keyboard('{Enter}');
    expect(card()).toHaveAttribute('data-step', 'add-button');
    expect(within(card()).getByRole('button', { name: 'Next' })).toBeDisabled();
    await waitFor(() => expect(document.activeElement).toBe(card()));
  });

  it('the compile step offers "Compile this graph" as its main (contained) button', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('compile');
    const run = vi.spyOn(workbench, 'openGraph');
    const button = within(card()).getByRole('button', { name: 'Compile this graph' });
    expect(button.className).toMatch(/MuiButton-contained/);
    await user.click(button);
    expect(run).toHaveBeenCalledWith(TUTORIAL_GRAPH);
    expect(useStore.getState().activeGraph).toBe(TUTORIAL_GRAPH);
  });

  it('shows a checklist for multi-part steps', () => {
    loadProject();
    renderOverlay();
    goTo('wire-app');
    const list = within(card()).getByRole('list', { name: 'To do' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((i) => i.getAttribute('data-done'))).toEqual(['false', 'false']);
    expect(items[0]).toHaveTextContent('Button element → App content');
  });

  it('the agent step shows how to start the agent in the project folder', () => {
    loadProject();
    renderOverlay();
    goTo('agent');
    expect(card().querySelector('pre')?.textContent).toBe("cd '/tmp/my project'\nclaude\n");
    expect(card()).toHaveTextContent('Read AGENTS.md and strictly follow it.');
    expect(within(card()).getByRole('button', { name: 'Next' })).toBeEnabled();
    expect(within(card()).getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
  });

  it('the agent step on a Windows server: the chosen shell, switchable from the card', async () => {
    const user = userEvent.setup();
    loadProject();
    const server = useStore.getState().server!; // loadProject sets it
    useStore.setState({ server: { ...server, project: { ...server.project, root: 'C:\\Users\\Ada\\my synth', platform: 'win32' } } });
    renderOverlay();
    goTo('agent');
    expect(card()).toHaveTextContent('In PowerShell:');
    expect(card().querySelector('pre')?.textContent).toBe("Set-Location -LiteralPath 'C:\\Users\\Ada\\my synth'\nclaude\n");
    await user.click(within(card()).getByRole('button', { name: 'Use Command Prompt' }));
    expect(card().querySelector('pre')?.textContent).toBe('cd /d "C:\\Users\\Ada\\my synth"\nclaude\n');
    expect(within(card()).queryByRole('button', { name: 'Use Command Prompt' })).toBeNull();
    expect(within(card()).getByRole('button', { name: 'Use PowerShell' })).toBeInTheDocument();
  });

  it('*(M5)* the agent step with terminals: points at the launcher, "Do it for me" starts the remembered agent', async () => {
    const user = userEvent.setup();
    loadProject();
    const server = useStore.getState().server!;
    useStore.setState({ server: { ...server, project: { ...server.project, terminal: { available: true } } } });
    saveChoice(server.project.root, 'codex');
    setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'claude', found: true }, { id: 'codex', found: true, version: '0.159.2' }] }))));
    resetTerminalsForTests();
    const launch = fakeLaunch();
    try {
      renderOverlay();
      goTo('agent');
      expect(card()).toHaveTextContent('press Start');
      expect(card()).toHaveTextContent('Read AGENTS.md and strictly follow it.');
      // the one-time trust question: what it is and that "yes" is fine (it is their own project)
      expect(card()).toHaveTextContent(/first time only/i);
      expect(card()).toHaveTextContent(/trust this folder\. It is your project, so choose yes/);
      // (OpenCode) the three agents; OpenCode's first-time note is about the model, not trust
      expect(card()).toHaveTextContent('Claude Code, Codex or OpenCode');
      expect(card()).toHaveTextContent(/OpenCode asks nothing, but it needs a model/);
      expect(card().querySelector('pre')).toBeNull();
      expect(within(card()).queryByRole('button', { name: 'Copy command' })).toBeNull();
      await user.click(within(card()).getByRole('button', { name: 'Do it for me' }));
      await waitFor(() => expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'codex' })));
    } finally {
      resetTerminalsForTests();
      setLauncherFetchForTests(null);
      resetLauncherForTests();
    }
  });

  it('*(M7, zip; spec §11.6)* hosted: once the server reports imported agent files, step 10 sends the user to the Agent panel’s note — and "Do it for me" still starts the agent', async () => {
    const user = userEvent.setup();
    const { makeHosted } = await import('../test/fixtures');
    const { useLauncher } = await import('../launcher/state');
    loadProject();
    const server = useStore.getState().server!;
    useStore.setState({ server: { ...server, project: { ...server.project, terminal: { available: true }, hosted: makeHosted() } } });
    let files: unknown = undefined;
    setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'claude', found: true, version: '2.1.285' }], ...(files ? { agentFiles: files } : {}) }))));
    resetTerminalsForTests();
    const launch = fakeLaunch();
    try {
      renderOverlay();
      goTo('agent');
      expect(card()).toHaveTextContent(/whether you trust this folder — it is your project, so choose yes\./);
      // the record shows up with a later check: the card follows without any other change of the store
      files = { changed: ['.claude/settings.json'], count: 1, source: 'upload' };
      await act(async () => {
        const { refreshAgents } = await import('../launcher/state');
        await refreshAgents({ force: true });
      });
      expect(useLauncher.getState().agentFiles).not.toBeNull();
      expect(card()).toHaveTextContent("whether you trust this folder — this project was imported with agent files that differ from halugraph's own: read the Agent panel's note before you choose yes.");
      expect(card()).not.toHaveTextContent(/it is your project/i);
      await user.click(within(card()).getByRole('button', { name: 'Do it for me' }));
      await waitFor(() => expect(launch).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude' })));
    } finally {
      resetTerminalsForTests();
      setLauncherFetchForTests(null);
      resetLauncherForTests();
    }
  });

  it('*(halugraph AI, spec §13.17)* hosted: once /me brings this user\u2019s halugraph AI, step 10 names it — without any other change of the store', async () => {
    const { makeCloudMe, makeHosted } = await import('../test/fixtures');
    const { resetCloudMeForTests, useCloudMe } = await import('../cloud/usage');
    loadProject();
    const server = useStore.getState().server!;
    useStore.setState({ server: { ...server, project: { ...server.project, terminal: { available: true }, hosted: makeHosted() } } });
    setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'opencode', found: true, version: '1.18.34', halugraphAi: { model: 'gemini-3.8-flash' } }] }))));
    resetCloudMeForTests();
    try {
      renderOverlay();
      goTo('agent');
      expect(card()).toHaveTextContent(/OpenCode asks nothing, but it needs a model/);
      act(() => useCloudMe.setState({ me: makeCloudMe({ ai: { model: 'gemini-3.8-flash', usedMicroUsd: 0, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' } }) }));
      expect(card()).toHaveTextContent(/choose halugraph AI in the Agent panel \(no sign-in; Gemini paid for by .+, up to \$5\.00 a day\)/);
      expect(card()).not.toHaveTextContent(/OpenCode asks nothing/);
      // the launcher's agent check of this step ends inside this test
      const { refreshAgents } = await import('../launcher/state');
      await act(async () => {
        await refreshAgents();
      });
    } finally {
      resetCloudMeForTests();
      setLauncherFetchForTests(null);
      resetLauncherForTests();
    }
  });

  it('*(M5)* "Do it for me" when the agent cannot start by itself (not installed): says so instead of doing nothing', async () => {
    const user = userEvent.setup();
    loadProject();
    const server = useStore.getState().server!;
    useStore.setState({ server: { ...server, project: { ...server.project, terminal: { available: true } } } });
    setLauncherFetchForTests(() => Promise.resolve(new Response(JSON.stringify({ agents: [{ id: 'claude', found: false }, { id: 'codex', found: false }] }))));
    resetTerminalsForTests();
    const launch = fakeLaunch();
    try {
      renderOverlay();
      goTo('agent');
      await user.click(within(card()).getByRole('button', { name: 'Do it for me' }));
      await waitFor(() => expect(useUi.getState().notifications.at(-1)?.message).toMatch(/Claude Code is not installed yet.*Agent panel/s));
      expect(launch).not.toHaveBeenCalled();
    } finally {
      resetTerminalsForTests();
      setLauncherFetchForTests(null);
      resetLauncherForTests();
    }
  });

  it('*(M5)* the agent step without terminals keeps the manual commands and has no "Do it for me"', () => {
    loadProject();
    const server = useStore.getState().server!;
    useStore.setState({ server: { ...server, project: { ...server.project, terminal: { available: false, reason: 'off' } } } });
    renderOverlay();
    goTo('agent');
    expect(card().querySelector('pre')?.textContent).toBe("cd '/tmp/my project'\nclaude\n");
    expect(within(card()).queryByRole('button', { name: 'Do it for me' })).toBeNull();
    expect(within(card()).getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
  });

  it('the last step offers Keep / Delete instead of Next, plus docs and shortcuts links', async () => {
    const user = userEvent.setup();
    loadProject();
    renderOverlay();
    goTo('finish');
    expect(within(card()).queryByRole('button', { name: /^(Next|Finish)$/ })).toBeNull();
    expect(within(card()).getByRole('button', { name: 'Documentation' })).toBeInTheDocument();
    expect(within(card()).getByRole('button', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    expect(within(card()).getByRole('button', { name: 'Delete it' })).toBeInTheDocument();
    await user.click(within(card()).getByRole('button', { name: 'Keep the tutorial graph' }));
    expect(screen.queryByTestId('tutorial-card')).toBeNull();
    expect(localStorage.getItem(PROGRESS_KEY)).toBe('done');
    expect(useStore.getState().graphs[TUTORIAL_GRAPH]).toBeDefined();
  });

  it('on the last step Keep / Delete take the room of the progress dots (13 / 13 says it all)', () => {
    loadProject();
    renderOverlay();
    goTo('watch');
    expect(screen.getAllByTestId('tutorial-dot')).toHaveLength(TUTORIAL_STEPS.length);
    goTo('finish');
    expect(within(card()).getByRole('button', { name: 'Keep the tutorial graph' })).toBeInTheDocument();
    expect(screen.queryAllByTestId('tutorial-dot')).toHaveLength(0);
    act(() => useStore.getState().deleteGraph(TUTORIAL_GRAPH)); // just "Finish": room enough again
    expect(screen.getAllByTestId('tutorial-dot')).toHaveLength(TUTORIAL_STEPS.length);
  });

  it('the last step shows Finish when the tutorial graph is already gone', () => {
    loadProject();
    renderOverlay();
    goTo('finish');
    act(() => useStore.getState().deleteGraph(TUTORIAL_GRAPH));
    expect(within(card()).getByRole('button', { name: 'Finish' })).toBeEnabled();
    expect(within(card()).queryByRole('button', { name: 'Delete it' })).toBeNull();
  });

  it('renders nothing when idle and not inviting', () => {
    localStorage.setItem(PROGRESS_KEY, 'dismissed');
    loadProject();
    const { container } = renderOverlay();
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('tutorial-spotlight')).toBeNull();
  });
});
