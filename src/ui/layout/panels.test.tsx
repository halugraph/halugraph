import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { IDockviewPanelProps } from 'dockview-react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { createAppTheme } from '../theme';
import { PANEL_IDS } from './panelIds';
import { PANEL_COMPONENTS, dockComponents, tabComponents } from './panels';

const withTheme = (ui: React.ReactNode) => render(<ThemeProvider theme={createAppTheme('dark')}>{ui}</ThemeProvider>);

/** Minimal panel props for rendering a dock component outside dockview. */
function props(id: string, params: Record<string, unknown> = {}): IDockviewPanelProps {
  return { params, api: { id } as IDockviewPanelProps['api'], containerApi: {} as IDockviewPanelProps['containerApi'] };
}

describe('panel registry', () => {
  it('registers a component for every panel id and editor kind', () => {
    for (const id of [...PANEL_IDS, 'graph', 'node', 'docs', 'terminal']) expect(dockComponents[id], id).toBeDefined();
    expect(Object.keys(tabComponents).sort()).toEqual(['editor', 'panel', 'terminal']);
  });

  it.each(PANEL_IDS)('panel "%s" renders a root with data-tour="%s"', (id) => {
    const Comp = dockComponents[id];
    const { container } = withTheme(<Comp {...props(id)} />);
    expect(container.querySelector(`[data-tour="${id}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-panel="${id}"]`)).not.toBeNull();
  });

  it.each([
    ['graph', { name: 'synth/voice' }, 'graph:synth/voice'],
    ['node', { name: 'audio/dac' }, 'node:audio/dac'],
    ['docs', { page: 'getting-started' }, 'docs:getting-started'],
    ['docs', {}, 'docs:index'],
  ])('editor "%s" %j renders data-tour="%s"', (kind, params, tour) => {
    const Comp = dockComponents[kind];
    const { container } = withTheme(<Comp {...props(tour, params)} />);
    expect(container.querySelector(`[data-tour="${tour}"]`)).not.toBeNull();
  });

  it('the terminal component without a session renders the placeholder root (data-tour="terminal")', () => {
    const Comp = dockComponents.terminal;
    const { container } = withTheme(<Comp {...props('terminal')} />);
    expect(container.querySelector('[data-tour="terminal"]')).not.toBeNull();
    expect(container.querySelector('[data-panel="terminal"]')).not.toBeNull();
  });

  it('panel components are the named exports of panels/*', () => {
    expect(PANEL_COMPONENTS.explorer.name).toBe('Explorer');
    expect(PANEL_COMPONENTS.agent.name).toBe('AgentPanel');
    expect(PANEL_COMPONENTS.welcome.name).toBe('WelcomePanel');
  });
});

describe('ErrorBoundary', () => {
  it('isolates a crashing panel and can retry', async () => {
    const user = userEvent.setup();
    let crash = true;
    function Boom() {
      if (crash) throw new Error('kaboom');
      return <div>recovered</div>;
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    withTheme(
      <ErrorBoundary label="Inspector">
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Inspector crashed');
    expect(screen.getByRole('alert')).toHaveTextContent('kaboom');
    crash = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('recovered')).toBeInTheDocument();
    spy.mockRestore();
  });
});
