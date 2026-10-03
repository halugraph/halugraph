import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { AgentPresence } from '../../../shared/types';
import { createAppTheme } from '../../theme';
import { TRANSPORT_TEXT, TransportNote, shownTransport, transportExplanation, transportSentence } from './transport';

const renderNote = (agent: AgentPresence | null | undefined, mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <TransportNote agent={agent} />
    </ThemeProvider>,
  );

describe('shownTransport', () => {
  it.each<[string, AgentPresence | null | undefined, 'mcp' | 'cli' | null]>([
    ['no presence at all', undefined, null],
    ['null presence', null, null],
    ['no agent, never greeted', { connected: false, waiting: false }, null],
    ['waiting over MCP', { connected: true, waiting: true, transport: 'mcp' }, 'mcp'],
    ['working over MCP', { connected: true, waiting: false, transport: 'mcp' }, 'mcp'],
    ['waiting over the client', { connected: true, waiting: true, transport: 'cli' }, 'cli'],
    ['working over the client', { connected: true, waiting: false, transport: 'cli' }, 'cli'],
    // a dropped agent keeps its last transport on the server: nothing is shown for "no agent"
    ['dropped MCP agent', { connected: false, waiting: false, name: 'Claude Code', transport: 'mcp' }, null],
    ['dropped client agent', { connected: false, waiting: false, transport: 'cli' }, null],
    // an older server (M5) never sends it
    ['connected, transport unknown (older server)', { connected: true, waiting: true }, null],
  ])('%s', (_label, agent, expected) => {
    expect(shownTransport(agent)).toBe(expected);
  });

  it('ignores values a newer server might add (shows nothing rather than a raw value)', () => {
    // a value outside the contract — e.g. a future transport — must not reach the UI as text
    const agent = JSON.parse('{"connected":true,"waiting":true,"transport":"http"}') as AgentPresence;
    expect(shownTransport(agent)).toBeNull();
    const proto = JSON.parse('{"connected":true,"waiting":true,"transport":"__proto__"}') as AgentPresence;
    expect(shownTransport(proto)).toBeNull();
  });
});

describe('wording', () => {
  it('names the transport the way the spec asks', () => {
    expect(TRANSPORT_TEXT).toEqual({ mcp: 'via MCP', cli: 'via the command-line client' });
  });

  it('a sentence per transport, with the agent name', () => {
    expect(transportSentence('mcp', 'Claude Code')).toBe('Claude Code is connected via MCP.');
    expect(transportSentence('cli', 'Codex')).toBe('Codex is connected via the command-line client.');
  });

  it('explains both in plain words for artists (no protocol jargon beyond the name MCP)', () => {
    const mcp = transportExplanation('mcp', 'Claude Code');
    const cli = transportExplanation('cli', 'Codex');
    expect(mcp).toMatch(/^Claude Code is connected via MCP/);
    expect(cli).toMatch(/^Codex is connected via the command-line client/);
    // what it means for the artist, not how it works
    expect(mcp).toMatch(/built into/i);
    // (OpenCode) the three agents halugraph sets up MCP for
    expect(mcp).toContain('built into Claude Code, Codex and OpenCode');
    expect(mcp).toMatch(/reference pictures/);
    expect(cli).toContain('tools/cmd/halugraph-client');
    expect(cli).toMatch(/works just the same/i);
    for (const text of [mcp, cli]) {
      expect(text).not.toMatch(/JSON|RPC|stdio|socket|protocol|HTTP/i);
      expect(text.length).toBeLessThan(260); // a tooltip, not a manual
    }
  });

  it('a blank or missing name reads "The agent"', () => {
    expect(transportSentence('mcp', '')).toBe('The agent is connected via MCP.');
    expect(transportSentence('mcp', '   ')).toBe('The agent is connected via MCP.');
    expect(transportExplanation('cli', undefined)).toMatch(/^The agent is connected via the command-line client/);
  });

  it('keeps unicode names intact', () => {
    expect(transportSentence('mcp', 'Fake MCP agent ✨')).toBe('Fake MCP agent ✨ is connected via MCP.');
  });
});

describe('TransportNote', () => {
  it('renders nothing without a connected agent with a known transport', () => {
    const { container } = renderNote({ connected: false, waiting: false, transport: 'mcp' });
    expect(container).toBeEmptyDOMElement();
    renderNote({ connected: true, waiting: true });
    expect(screen.queryByTestId('agent-transport')).toBeNull();
  });

  it.each([
    ['mcp', 'Connected via MCP'],
    ['cli', 'Connected via the command-line client'],
  ] as const)('%s: a subtle line with data-transport', (transport, text) => {
    renderNote({ connected: true, waiting: true, name: 'Claude Code', transport });
    const note = screen.getByTestId('agent-transport');
    expect(note).toHaveTextContent(text);
    expect(note).toHaveAttribute('data-transport', transport);
  });

  it('the explanation is a tooltip that keyboard users reach too (focusable, described — the text stays the name)', async () => {
    const user = userEvent.setup();
    renderNote({ connected: true, waiting: false, name: 'Codex', transport: 'mcp' });
    const note = screen.getByTestId('agent-transport');
    expect(note).toHaveAttribute('tabindex', '0');
    expect(note).toHaveAttribute('role', 'note');
    // describeChild: the visible words stay the accessible name, the explanation is its description
    expect(note).toHaveAccessibleName('Connected via MCP');
    await user.tab();
    expect(note).toHaveFocus(); // (MUI opens it on :focus-visible, which jsdom does not report — hover below)
    await user.hover(note);
    const tip = await screen.findByRole('tooltip', {}, { timeout: 2000 });
    expect(tip).toHaveTextContent(transportExplanation('mcp', 'Codex'));
    expect(note).toHaveAccessibleDescription(transportExplanation('mcp', 'Codex'));
    expect(note).toHaveAccessibleName('Connected via MCP');
    await act(async () => {
      await user.unhover(note);
    });
  });

  it('renders in the light theme as well', () => {
    renderNote({ connected: true, waiting: true, name: 'Claude Code', transport: 'cli' }, 'light');
    expect(screen.getByTestId('agent-transport')).toHaveTextContent('Connected via the command-line client');
  });
});
