import { PREF_KEYS, resetGraphPrefsForTests, useGraphPrefs } from './prefs';

describe('graph prefs', () => {
  beforeEach(() => {
    localStorage.clear();
    resetGraphPrefsForTests();
  });

  it('defaults: minimap on, snap off, attachment thumbnails on', () => {
    expect(useGraphPrefs.getState().minimap).toBe(true);
    expect(useGraphPrefs.getState().snap).toBe(false);
    expect(useGraphPrefs.getState().thumbnails).toBe(true);
  });

  it('persists the attachment thumbnails toggle (M3)', () => {
    useGraphPrefs.getState().setThumbnails(false);
    expect(localStorage.getItem(PREF_KEYS.thumbnails)).toBe('0');
    expect(PREF_KEYS.thumbnails).toBe('halugraph.graph.thumbnails');
    resetGraphPrefsForTests();
    expect(useGraphPrefs.getState().thumbnails).toBe(false);
    useGraphPrefs.getState().setThumbnails(true);
    resetGraphPrefsForTests();
    expect(useGraphPrefs.getState().thumbnails).toBe(true);
  });

  it('persists toggles', () => {
    useGraphPrefs.getState().setMinimap(false);
    useGraphPrefs.getState().setSnap(true);
    expect(localStorage.getItem(PREF_KEYS.minimap)).toBe('0');
    expect(localStorage.getItem(PREF_KEYS.snap)).toBe('1');
    resetGraphPrefsForTests();
    expect(useGraphPrefs.getState()).toMatchObject({ minimap: false, snap: true });
  });

  it('survives unavailable storage', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    resetGraphPrefsForTests();
    expect(useGraphPrefs.getState().minimap).toBe(true);
    expect(() => useGraphPrefs.getState().setSnap(true)).not.toThrow();
    expect(useGraphPrefs.getState().snap).toBe(true);
    get.mockRestore();
    setItem.mockRestore();
  });

  it('treats garbage as off', () => {
    localStorage.setItem(PREF_KEYS.minimap, 'yes please');
    resetGraphPrefsForTests();
    expect(useGraphPrefs.getState().minimap).toBe(false);
  });
});
