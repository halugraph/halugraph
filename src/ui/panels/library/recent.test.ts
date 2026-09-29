import { emitUiEvent } from '../../state/events';
import { MAX_RECENT, RECENT_KEY, clearRecentTypes, recordRecentType, reloadRecentTypesForTests, renameRecentType, useRecentTypes } from './recent';

beforeEach(() => reloadRecentTypesForTests());
afterEach(() => vi.restoreAllMocks());

describe('recent node types', () => {
  it('starts empty', () => {
    expect(useRecentTypes.getState().recent).toEqual([]);
  });

  it('records newest first without duplicates and persists', () => {
    recordRecentType('ui/button');
    recordRecentType('ui/label');
    recordRecentType('ui/button');
    expect(useRecentTypes.getState().recent).toEqual(['ui/button', 'ui/label']);
    expect(JSON.parse(localStorage.getItem(RECENT_KEY) ?? '')).toEqual(['ui/button', 'ui/label']);
  });

  it(`keeps at most ${MAX_RECENT}`, () => {
    for (let i = 0; i < 12; i++) recordRecentType(`t${i}`);
    expect(useRecentTypes.getState().recent).toEqual(['t11', 't10', 't9', 't8', 't7', 't6', 't5', 't4']);
  });

  it('ignores empty types', () => {
    recordRecentType('');
    expect(useRecentTypes.getState().recent).toEqual([]);
  });

  it('reads what was stored, tolerating garbage', () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify(['a', 1, 'b', 'a', null, '']));
    reloadRecentTypesForTests();
    expect(useRecentTypes.getState().recent).toEqual(['a', 'b']);
    localStorage.setItem(RECENT_KEY, '{nope');
    reloadRecentTypesForTests();
    expect(useRecentTypes.getState().recent).toEqual([]);
    localStorage.setItem(RECENT_KEY, '{"a":1}');
    reloadRecentTypesForTests();
    expect(useRecentTypes.getState().recent).toEqual([]);
  });

  it('clears', () => {
    recordRecentType('x');
    clearRecentTypes();
    expect(useRecentTypes.getState().recent).toEqual([]);
  });

  it('works without storage', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    recordRecentType('x');
    expect(useRecentTypes.getState().recent).toEqual(['x']);
  });

  it('follows renames in place (and drops a name that became a duplicate)', () => {
    recordRecentType('a');
    recordRecentType('ui/button');
    recordRecentType('b');
    renameRecentType('ui/button', 'ui/push');
    expect(useRecentTypes.getState().recent).toEqual(['b', 'ui/push', 'a']);
    expect(JSON.parse(localStorage.getItem(RECENT_KEY) ?? '')).toEqual(['b', 'ui/push', 'a']);
    renameRecentType('a', 'b');
    expect(useRecentTypes.getState().recent).toEqual(['b', 'ui/push']);
    const before = useRecentTypes.getState().recent;
    renameRecentType('nope', 'x');
    expect(useRecentTypes.getState().recent).toBe(before);
  });

  it('follows node type renames anywhere in the app (docRenamed), not graph renames', () => {
    recordRecentType('ui/button');
    emitUiEvent('docRenamed', { kind: 'graph', from: 'ui/button', to: 'other' });
    expect(useRecentTypes.getState().recent).toEqual(['ui/button']);
    emitUiEvent('docRenamed', { kind: 'node', from: 'ui/button', to: 'ui/push' });
    expect(useRecentTypes.getState().recent).toEqual(['ui/push']);
  });
});
