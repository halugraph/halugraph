import { KNOWN_COMPONENTS, PANEL_IDS, PANEL_META, editorId, editorTitle, isEditorAreaId, isPanelId, parseEditorId } from './panelIds';

describe('panel ids', () => {
  it('has the spec panel ids with metadata', () => {
    expect([...PANEL_IDS].sort()).toEqual(['agent', 'compiles', 'explorer', 'history', 'inspector', 'library', 'preview', 'problems', 'welcome']);
    for (const id of PANEL_IDS) expect(PANEL_META[id].title).toBeTruthy();
    expect(isPanelId('explorer')).toBe(true);
    expect(isPanelId('graph:main')).toBe(false);
  });

  it('knows all dockview components', () => {
    for (const c of [...PANEL_IDS, 'graph', 'node', 'docs']) expect(KNOWN_COMPONENTS.has(c)).toBe(true);
    expect(KNOWN_COMPONENTS.has('nope')).toBe(false);
  });
});

describe('editor ids', () => {
  it('round-trips names with slashes, spaces, colons and unicode', () => {
    for (const name of ['main', 'synth/voice', 'a b', 'x:y', 'Grüße✨']) {
      expect(parseEditorId(editorId('graph', name))).toEqual({ kind: 'graph', name });
    }
    expect(parseEditorId(editorId('docs', 'getting-started'))).toEqual({ kind: 'docs', name: 'getting-started' });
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
  });

  it('isEditorAreaId', () => {
    expect(isEditorAreaId('welcome')).toBe(true);
    expect(isEditorAreaId('graph:main')).toBe(true);
    expect(isEditorAreaId('problems')).toBe(false);
  });
});
