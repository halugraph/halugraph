import { Orientation, type SerializedDockview } from 'dockview-react';
import { LAYOUT_STORAGE_KEY, clearLayout, isValidLayout, readLayout, writeLayout } from './persistence';

const valid: SerializedDockview = {
  grid: { root: { type: 'leaf', data: { views: ['explorer'], id: '1' } }, height: 10, width: 10, orientation: Orientation.HORIZONTAL },
  panels: { explorer: { id: 'explorer', contentComponent: 'explorer' } },
};

afterEach(() => vi.restoreAllMocks());

describe('layout persistence', () => {
  it('writes, reads and clears', () => {
    writeLayout(valid);
    expect(localStorage.getItem(LAYOUT_STORAGE_KEY)).toContain('explorer');
    expect(readLayout()).toEqual(valid);
    clearLayout();
    expect(readLayout()).toBeNull();
  });

  it('returns null for missing, malformed or invalid data', () => {
    expect(readLayout()).toBeNull();
    localStorage.setItem(LAYOUT_STORAGE_KEY, '{');
    expect(readLayout()).toBeNull();
    localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({ ...valid, panels: { x: { id: 'x', contentComponent: 'x' } } }));
    expect(readLayout()).toBeNull();
  });

  it('tolerates storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readLayout()).toBeNull();
    expect(() => writeLayout(valid)).not.toThrow();
    expect(() => clearLayout()).not.toThrow();
  });
});

describe('terminal tabs in saved layouts (M5)', () => {
  const withPanels = (panels: Record<string, string>): SerializedDockview => ({
    ...valid,
    panels: Object.fromEntries(Object.entries(panels).map(([id, contentComponent]) => [id, { id, contentComponent }])),
  });

  it('accepts terminal:<id> tabs and the terminal placeholder with the terminal component', () => {
    expect(isValidLayout(withPanels({ explorer: 'explorer', 'terminal:t1': 'terminal', 'terminal:t22': 'terminal', terminal: 'terminal' }))).toBe(true);
  });

  it('rejects a terminal component under another id, and a terminal id with another component', () => {
    expect(isValidLayout(withPanels({ explorer: 'terminal' }))).toBe(false);
    expect(isValidLayout(withPanels({ 'graph:x': 'terminal' }))).toBe(false);
    expect(isValidLayout(withPanels({ 'terminal:t1': 'graph' }))).toBe(false);
    expect(isValidLayout(withPanels({ terminal: 'explorer' }))).toBe(false);
    expect(isValidLayout(withPanels({ 'terminal:': 'terminal' }))).toBe(false);
  });
});
