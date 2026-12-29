import { act, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { DockviewApi } from 'dockview-react';
import type { CompileState } from '../../shared/types';
import { useStore } from '../state/store';
import { getDockApi, resetWorkbenchForTests, workbench } from '../state/workbench';
import { makeCompile, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { Workbench } from './Workbench';

const dock = (): DockviewApi => getDockApi()!;
const shown = () => dock().getPanel('preview')!.group.activePanel?.id;
const compileIs = (state: CompileState, id = 'c1') => act(() => useStore.setState({ server: makeServerState({ compiles: [makeCompile(id, { state })] }) }));

beforeEach(async () => {
  localStorage.clear();
  resetWorkbenchForTests();
  useStore.setState({ server: null });
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Workbench />
    </ThemeProvider>,
  );
  await waitFor(() => expect(getDockApi()).not.toBeNull());
});

describe('a finished build brings the Preview to the front', () => {
  it.each(['explorer', 'library'] as const)('from behind %s, without activating its group', (id) => {
    act(() => workbench.showPanel(id));
    act(() => workbench.openGraph('main'));
    compileIs('running');
    expect(shown()).toBe(id);
    compileIs('succeeded');
    expect(shown()).toBe('preview');
    expect(dock().activePanel?.id).toBe('graph:main');
  });

  it('only for a compile this page saw running, and only when it succeeds', () => {
    act(() => workbench.showPanel('library'));
    compileIs('succeeded'); // the first state after a page load: an old build
    expect(shown()).toBe('library');
    for (const end of ['failed', 'cancelled'] as const) {
      compileIs('running', end);
      compileIs(end, end);
      expect(shown()).toBe('library');
    }
  });

  it('not while the keyboard focus is in the group (a search being typed)', () => {
    act(() => workbench.showPanel('library'));
    compileIs('running');
    act(() => document.querySelector<HTMLElement>('[data-tour="library"] input')!.focus());
    compileIs('succeeded');
    expect(shown()).toBe('library');
  });

  it('a closed Preview stays closed', () => {
    act(() => workbench.showPanel('library'));
    act(() => dock().getPanel('preview')!.api.close());
    compileIs('running');
    compileIs('succeeded');
    expect(dock().getPanel('preview')).toBeUndefined();
  });
});
