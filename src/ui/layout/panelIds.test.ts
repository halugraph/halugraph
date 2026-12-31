import {
  KNOWN_COMPONENTS,
  PANEL_IDS,
  PANEL_META,
  TERMINAL_PLACEHOLDER_ID,
  editorId,
  editorTitle,
  isEditorAreaId,
  isPanelId,
  isTerminalPanelId,
  parseEditorId,
  parseTerminalPanelId,
  terminalPanelId,
} from './panelIds';

describe('panel ids', () => {
  it('has the spec panel ids with metadata', () => {
    expect([...PANEL_IDS].sort()).toEqual(['agent', 'compiles', 'explorer', 'history', 'inspector', 'library', 'preview', 'problems', 'welcome']);
    for (const id of PANEL_IDS) expect(PANEL_META[id].title).toBeTruthy();
    expect(isPanelId('explorer')).toBe(true);
    expect(isPanelId('graph:main')).toBe(false);
  });

  it('knows all dockview components', () => {
    for (const c of [...PANEL_IDS, 'graph', 'node', 'docs', 'atto', 'terminal']) expect(KNOWN_COMPONENTS.has(c)).toBe(true);
    expect(KNOWN_COMPONENTS.has('nope')).toBe(false);
  });
});

describe('editor ids', () => {
  it('round-trips names with slashes, spaces, colons and unicode', () => {
    for (const name of ['main', 'synth/voice', 'a b', 'x:y', 'Grüße✨']) {
      expect(parseEditorId(editorId('graph', name))).toEqual({ kind: 'graph', name });
    }
    expect(parseEditorId(editorId('docs', 'getting-started'))).toEqual({ kind: 'docs', name: 'getting-started' });
    expect(parseEditorId('atto:example:same#main')).toEqual({ kind: 'atto', name: 'example:same#main' });
  });

  it('rejects non-editor ids', () => {
    for (const id of ['explorer', 'graph:', ':x', 'file:main', '']) expect(parseEditorId(id)).toBeNull();
  });

  it('titles use the last segment', () => {
    expect(editorTitle('graph', 'synth/voice')).toBe('voice');
    expect(editorTitle('node', 'audio/dac')).toBe('dac');
    expect(editorTitle('graph', 'main')).toBe('main');
    expect(editorTitle('docs', 'index')).toBe('Documentation');
    expect(editorTitle('docs', 'shortcuts')).toBe('shortcuts');
    expect(['env', 'audio/env', 'audio/env#average', 'example:same', 'example:same#same'].map((n) => editorTitle('atto', n))).toEqual(['env', 'env', 'average', 'same', 'same']);
  });

  it('isEditorAreaId', () => {
    expect(isEditorAreaId('welcome')).toBe(true);
    expect(isEditorAreaId('graph:main')).toBe(true);
    expect(isEditorAreaId('problems')).toBe(false);
  });
});

describe('terminal ids (M5)', () => {
  it('round-trips session ids', () => {
    for (const id of ['t1', 't42', 'a-b_c', 'x:y']) expect(parseTerminalPanelId(terminalPanelId(id))).toBe(id);
    expect(terminalPanelId('t3')).toBe('terminal:t3');
  });

  it('the bare placeholder is a terminal panel without a session', () => {
    expect(TERMINAL_PLACEHOLDER_ID).toBe('terminal');
    expect(parseTerminalPanelId('terminal')).toBeNull();
    expect(isTerminalPanelId('terminal')).toBe(true);
    expect(isTerminalPanelId('terminal:t1')).toBe(true);
  });

  it('other ids are not terminals', () => {
    for (const id of ['terminal:', 'terminals', 'graph:terminal', 'agent', '', 'xterminal:t1']) {
      expect(parseTerminalPanelId(id), id).toBeNull();
      expect(isTerminalPanelId(id), id).toBe(false);
    }
    expect(isEditorAreaId('terminal:t1')).toBe(false);
    expect(isPanelId('terminal')).toBe(false);
  });

  it('the Agent panel moved to Ctrl+Shift+Y (Ctrl+` is the terminal, spec §7.7)', () => {
    expect(PANEL_META.agent.keys).toBe('Ctrl+Shift+Y');
    for (const id of PANEL_IDS) expect(PANEL_META[id].keys).not.toBe('Ctrl+`');
  });
});
