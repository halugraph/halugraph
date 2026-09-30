/**
 * Keyboard focus when a graph tab is opened or activated from code (M3 finish): Explorer Enter, quick
 * open, Problems / reveal all call `workbench.openGraph`. Re-opening the ACTIVE graph re-renders its
 * dockview panel (focus falls to <body>) without an activation event — canvas keys (Ctrl+Z) then did
 * nothing until a click. Real Workbench (dockview in jsdom) + real GraphEditor.
 */
import { act, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { getDockApi, resetWorkbenchForTests, workbench } from '../../state/workbench';
import { Workbench } from '../../layout/Workbench';
import { resetGraphEditorsForTests } from './commands';
import { gnode, seedStore } from './test-utils';

const canvasOf = (name: string) => document.querySelector<HTMLElement>(`[data-tour="graph:${name}"] [data-testid="graph-canvas"]`);
const frames = () => act(async () => new Promise((r) => setTimeout(r, 60)));

beforeEach(() => {
  localStorage.clear();
  resetWorkbenchForTests();
  resetGraphEditorsForTests();
  seedStore({ main: { description: '', nodes: [gnode('a')] }, other: { description: '', nodes: [gnode('b')] } });
});
afterEach(() => resetGraphEditorsForTests());

async function openMain() {
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Workbench />
    </ThemeProvider>,
  );
  await waitFor(() => expect(getDockApi()).not.toBeNull());
  act(() => workbench.openGraph('main'));
  await waitFor(() => expect(canvasOf('main')).not.toBeNull());
  await frames();
  await waitFor(() => expect(document.activeElement).toBe(canvasOf('main')));
}

describe('graph tabs opened from code focus their canvas', () => {
  it('opening a graph focuses its canvas; opening another one focuses that one', async () => {
    await openMain();
    act(() => workbench.openGraph('other'));
    await waitFor(() => expect(canvasOf('other')).not.toBeNull());
    await frames();
    await waitFor(() => expect(document.activeElement).toBe(canvasOf('other')));
  });

  it('opening the graph that is ALREADY active (reveal, Explorer Enter on it) keeps / gives the canvas the focus', async () => {
    await openMain();
    // focus somewhere outside the editor that is not a text field (e.g. the Explorer tree / a Problems row)
    const row = document.createElement('div');
    row.tabIndex = 0;
    document.body.appendChild(row);
    act(() => row.focus());
    expect(document.activeElement).toBe(row);
    act(() => workbench.openGraph('main'));
    await frames();
    expect(document.activeElement).toBe(canvasOf('main'));
    act(() => workbench.revealNode('main', 'a'));
    await frames();
    expect(document.activeElement).toBe(canvasOf('main'));
    row.remove();
  });

  it('never steals the focus from a text field elsewhere (the Explorer inline rename) or an open dialog / menu', async () => {
    await openMain();
    const input = document.createElement('input');
    input.setAttribute('aria-label', 'Rename graph main');
    document.body.appendChild(input);
    act(() => input.focus());
    act(() => workbench.openGraph('main'));
    await frames();
    expect(document.activeElement).toBe(input);
    input.remove();

    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const item = document.createElement('div');
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
    menu.appendChild(item);
    document.body.appendChild(menu);
    act(() => item.focus());
    act(() => workbench.openGraph('other'));
    await waitFor(() => expect(canvasOf('other')).not.toBeNull());
    await frames();
    expect(document.activeElement).toBe(item);
    menu.remove();
  });
});
