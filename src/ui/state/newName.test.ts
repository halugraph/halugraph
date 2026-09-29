import { makeGraph, makeNodeType } from '../test/fixtures';
import { newNameProblem } from './newName';
import { useStore } from './store';

const initial = useStore.getState();
beforeEach(() => useStore.setState(initial, true));

describe('newNameProblem (app store)', () => {
  it('graphs: exact, case-only, folder-case and pending-delete case variants', () => {
    useStore.setState({ graphs: {}, nodeTypes: {}, pendingDeletes: { graphs: ['old'], nodes: [] } });
    useStore.getState().createGraph('main', makeGraph());
    useStore.getState().createGraph('synth/voice', makeGraph());
    expect(newNameProblem('graph', 'main')).toBe('A graph named “main” already exists.');
    expect(newNameProblem('graph', 'Main')).toMatch(/names are not case-sensitive/);
    expect(newNameProblem('graph', 'SYNTH/pad')).toMatch(/folder “SYNTH” differs only in letter case from “synth”/);
    expect(newNameProblem('graph', 'old')).toBeNull();
    expect(newNameProblem('graph', 'Old')).toMatch(/“old” already exists/);
    expect(newNameProblem('graph', 'fresh')).toBeNull();
  });

  it('node types are checked against node types only', () => {
    useStore.setState({ graphs: {}, nodeTypes: {}, pendingDeletes: { graphs: [], nodes: [] } });
    useStore.getState().createGraph('fx/reverb', makeGraph());
    useStore.getState().createNodeType('ui/button', makeNodeType());
    expect(newNameProblem('node', 'FX/reverb')).toBeNull();
    expect(newNameProblem('node', 'UI/knob')).toMatch(/node type|folder “UI”/);
  });
});
