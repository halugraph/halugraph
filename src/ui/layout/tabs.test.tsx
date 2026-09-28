import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { useStore } from '../state/store';
import { makeGraph } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { EditorTab, PanelTab } from './tabs';

function fakeApi(id: string, title: string) {
  const listeners = new Set<(e: { title: string }) => void>();
  const api = {
    id,
    title,
    close: vi.fn(),
    onDidTitleChange: (fn: (e: { title: string }) => void) => {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    },
  };
  return { api, setTitle: (t: string) => listeners.forEach((l) => l({ title: t })) };
}

function renderTab(Tab: typeof EditorTab, id: string, title: string) {
  const f = fakeApi(id, title);
  const props = { api: f.api, containerApi: {}, params: {} } as unknown as IDockviewPanelHeaderProps;
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Tab {...props} />
    </ThemeProvider>,
  );
  return f;
}

const initial = useStore.getState();
beforeEach(() => useStore.setState(initial, true));

describe('EditorTab', () => {
  it('shows the title and a dirty dot for unsaved graphs', () => {
    useStore.getState().createGraph('synth/voice', makeGraph());
    renderTab(EditorTab, 'graph:synth/voice', 'voice');
    expect(screen.getByText('voice')).toBeInTheDocument();
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });

  it('shows no dot for clean docs and a conflict dot for conflicts', () => {
    useStore.getState().createGraph('g', makeGraph());
    useStore.setState((s) => ({ graphs: { ...s.graphs, g: { ...s.graphs.g, dirty: false } } }));
    renderTab(EditorTab, 'graph:g', 'g');
    expect(screen.queryByLabelText('unsaved changes')).toBeNull();
    act(() => useStore.setState((s) => ({ graphs: { ...s.graphs, g: { ...s.graphs.g, dirty: true, conflict: true } } })));
    expect(screen.getByLabelText('changed on disk')).toBeInTheDocument();
  });

  it('closes via the close button and middle click; follows title changes', () => {
    const f = renderTab(EditorTab, 'docs:index', 'Documentation');
    fireEvent.click(screen.getByRole('button', { name: 'Close Documentation' }));
    expect(f.api.close).toHaveBeenCalledTimes(1);
    fireEvent.mouseUp(screen.getByText('Documentation'), { button: 1 });
    expect(f.api.close).toHaveBeenCalledTimes(2);
    act(() => f.setTitle('Docs'));
    expect(screen.getByText('Docs')).toBeInTheDocument();
  });
});

describe('PanelTab', () => {
  it('renders a compact title (no close button); middle-click closes', () => {
    const f = renderTab(PanelTab, 'problems', 'Problems');
    expect(screen.getByText('Problems')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    fireEvent.mouseUp(screen.getByText('Problems'), { button: 1 });
    expect(f.api.close).toHaveBeenCalled();
    fireEvent.mouseUp(screen.getByText('Problems'), { button: 0 });
    expect(f.api.close).toHaveBeenCalledTimes(1);
  });
});
