import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { EditorView } from '@uiw/react-codemirror';
import { highlightingFor } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { serializeGraphYaml, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { createAppTheme } from '../../theme';
import { parseSource } from './sourceModel';
import { SourceView } from './SourceView';
import { docNow, gnode, seedStore } from './test-utils';

const doc = (): GraphDoc => ({ description: 'demo ✨', nodes: [gnode('s1')] });

function setup(mode: 'dark' | 'light' = 'dark') {
  seedStore({ main: doc() });
  const utils = render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <div style={{ height: 500 }}>
        <SourceView graph="main" />
      </div>
    </ThemeProvider>,
  );
  const view = () => EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement)!;
  const setText = (text: string) => act(() => view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: text } }));
  const text = () => view().state.doc.toString();
  return { ...utils, view, setText, text, user: userEvent.setup() };
}

describe('parseSource', () => {
  it('returns a normalized doc for valid YAML', () => {
    const r = parseSource('description: x\nnodes:\n  - id: a\n    type: t\n    outputs:\n      - name: o\n        connection: b.i\n  - id: b\n    type: t\n    inputs:\n      - name: i\n', 'g');
    expect(r.doc?.nodes[1].inputs[0].connection).toEqual(['a.o']); // back-link added
  });
  it('returns null with diagnostics for broken YAML', () => {
    const r = parseSource('nodes: [', 'g');
    expect(r.doc).toBeNull();
    expect(r.diagnostics[0].severity).toBe('error');
  });
});

describe('SourceView', () => {
  it('shows the serialized YAML of the in-memory graph', () => {
    const { text } = setup();
    expect(text()).toBe(serializeGraphYaml(doc()));
    expect(screen.getByText(/graphs\/main\.yml/)).toBeInTheDocument();
  });

  it('says "unsaved changes" in the header only when the graph has unsaved changes', () => {
    setup();
    expect(screen.getByText('graphs/main.yml')).toBeInTheDocument();
    expect(screen.queryByText(/unsaved/)).toBeNull();
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'changed' })));
    expect(screen.getByText('graphs/main.yml · includes unsaved changes')).toBeInTheDocument();
  });

  it('follows changes of the graph while it has no local edits', () => {
    const { text } = setup();
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'changed' })));
    expect(text()).toContain('description: changed');
  });

  it('applies valid edits with the Apply button as one undo step', async () => {
    const { setText, user } = setup();
    setText(serializeGraphYaml(doc()).replace('demo ✨', 'new description'));
    expect(screen.getByText(/Edited/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(docNow().description).toBe('new description');
    expect(useStore.getState().graphs.main.past.length).toBe(1);
    expect(screen.getByText('Applied ✓')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
  });

  it('applies pending text before a Save / Compile (store flush), so Ctrl+S saves the edited YAML', () => {
    const { setText, text, unmount } = setup();
    setText(serializeGraphYaml(doc()).replace('demo ✨', 'saved from the source'));
    act(() => useStore.getState().flushPendingEdits());
    expect(docNow().description).toBe('saved from the source');
    expect(text()).toContain('saved from the source');
    // broken text is not applied (the problems bar says why); an unmounted view no longer flushes
    setText('nodes: [');
    act(() => useStore.getState().flushPendingEdits());
    expect(docNow().description).toBe('saved from the source');
    expect(screen.getByRole('alert', { name: 'YAML problems' })).toBeInTheDocument();
    unmount();
    expect(() => useStore.getState().flushPendingEdits()).not.toThrow();
  });

  it('applies on Ctrl+Enter and on blur', () => {
    const { setText, view } = setup();
    setText(serializeGraphYaml(doc()).replace('demo ✨', 'via keys'));
    fireEvent.keyDown(view().contentDOM, { key: 'Enter', code: 'Enter', ctrlKey: true, keyCode: 13 });
    expect(docNow().description).toBe('via keys');
    setText(serializeGraphYaml(docNow()).replace('via keys', 'via blur'));
    fireEvent.blur(view().contentDOM);
    expect(docNow().description).toBe('via blur');
  });

  it('reports parse errors with line numbers and does not apply', async () => {
    const { setText, user } = setup();
    setText('description: x\nnodes: [\n');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    const alert = screen.getByRole('alert', { name: 'YAML problems' });
    expect(alert).toHaveTextContent(/Not applied/);
    expect(alert.textContent).toMatch(/\d+:\d+/);
    expect(docNow().description).toBe('demo ✨');
    await user.click(screen.getByRole('button', { name: 'Discard edits' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps local edits when the graph changes meanwhile, and says so', () => {
    const { setText, text } = setup();
    setText('description: mine\nnodes: []\n');
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'theirs' })));
    expect(text()).toBe('description: mine\nnodes: []\n');
    expect(screen.getByText('The graph changed meanwhile.')).toBeInTheDocument();
  });

  it('shows warnings but still applies', async () => {
    const { setText, user } = setup();
    setText('description: w\nnodes: []\nextra: !!weird 1\n');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(docNow().description).toBe('w');
  });

  it('renders in the light theme', () => {
    const { text } = setup('light');
    expect(text()).toContain('demo');
  });

  /** CSS text of every mounted stylesheet (CodeMirror's StyleModule mounts its rules there). */
  function allCss(): string {
    const fromTags = [...document.querySelectorAll('style')].map((el) => el.textContent ?? '');
    const adopted = [...(document.adoptedStyleSheets ?? [])].flatMap((sheet) => [...sheet.cssRules].map((r) => r.cssText));
    return [...fromTags, ...adopted].join('\n');
  }

  it.each([
    ['dark', '#9cdcfe', '#ce9178'],
    ['light', '#0451a5', '#a31515'],
  ] as const)('highlights YAML with colors readable on the %s editor background', (mode, key, string) => {
    const { view } = setup(mode);
    const css = allCss();
    const ruleOf = (cls: string | null) => {
      expect(cls, 'a highlight class').toBeTruthy();
      return cls!.split(' ').map((c) => new RegExp(`\\.${c}\\s*\\{[^}]*\\}`).exec(css)?.[0] ?? '').join(' ');
    };
    expect(ruleOf(highlightingFor(view().state, [tags.definition(tags.propertyName)]))).toContain(key);
    expect(ruleOf(highlightingFor(view().state, [tags.string]))).toContain(string);
  });
});
