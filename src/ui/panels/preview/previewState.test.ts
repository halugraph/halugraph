/**
 * The Preview's on / off switch (`enabled`): on by default, remembered per browser — per project in the cloud
 * (`scopedKey`, spec §13.6 item 2) — and turned on again by an explicit "show this build in the Preview".
 */
import { STORAGE_SCOPE_META } from '../../../shared/api';
import { STORAGE_KEY_SCOPES } from '../../state/storageScope';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { ENABLED_STORAGE_KEY, readStoredEnabled, resetPreviewUiForTests, showBuildInPreview, usePreviewUi } from './previewState';

/** Run `fn` on a page that carries the cloud gateway's storage-scope meta. */
function withScope<T>(scope: string, fn: () => T): T {
  const meta = document.createElement('meta');
  meta.name = STORAGE_SCOPE_META;
  meta.content = scope;
  document.head.appendChild(meta);
  try {
    return fn();
  } finally {
    meta.remove();
  }
}

beforeEach(() => {
  resetPreviewUiForTests();
  resetWorkbenchForTests();
});
afterEach(() => vi.restoreAllMocks());

describe('preview on / off', () => {
  it('is on by default', () => {
    expect(ENABLED_STORAGE_KEY).toBe('halugraph.preview.enabled');
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(readStoredEnabled()).toBe(true);
  });

  it('setEnabled switches it and remembers "0" / "1"', () => {
    usePreviewUi.getState().setEnabled(false);
    expect(usePreviewUi.getState().enabled).toBe(false);
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('0');
    expect(readStoredEnabled()).toBe(false);
    usePreviewUi.getState().setEnabled(true);
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('1');
    expect(readStoredEnabled()).toBe(true);
  });

  it('toggleEnabled flips it and remembers it', () => {
    usePreviewUi.getState().toggleEnabled();
    expect(usePreviewUi.getState().enabled).toBe(false);
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('0');
    usePreviewUi.getState().toggleEnabled();
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('1');
  });

  it('starts with the remembered choice (a reload keeps the preview off)', () => {
    localStorage.setItem(ENABLED_STORAGE_KEY, '0');
    resetPreviewUiForTests();
    expect(usePreviewUi.getState().enabled).toBe(false);
    localStorage.setItem(ENABLED_STORAGE_KEY, '1');
    resetPreviewUiForTests();
    expect(usePreviewUi.getState().enabled).toBe(true);
  });

  it('only "0" means off: anything else stored means on', () => {
    for (const v of ['1', '', 'false', 'off', 'no', '00', ' 0', '0 ', 'null', 'undefined', '{"on":false}', '٠', '０']) {
      localStorage.setItem(ENABLED_STORAGE_KEY, v);
      expect(readStoredEnabled(), JSON.stringify(v)).toBe(true);
    }
    localStorage.removeItem(ENABLED_STORAGE_KEY);
    expect(readStoredEnabled()).toBe(true);
  });

  it('storage that throws means on, and switching still works (just not remembered)', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readStoredEnabled()).toBe(true);
    expect(() => resetPreviewUiForTests()).not.toThrow();
    expect(usePreviewUi.getState().enabled).toBe(true);
    expect(() => usePreviewUi.getState().setEnabled(false)).not.toThrow();
    expect(usePreviewUi.getState().enabled).toBe(false);
    expect(() => usePreviewUi.getState().toggleEnabled()).not.toThrow();
    expect(usePreviewUi.getState().enabled).toBe(true);
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    usePreviewUi.getState().setEnabled(false);
    expect(() => showBuildInPreview('c1')).not.toThrow();
    expect(usePreviewUi.getState().enabled).toBe(true);
  });

  it('(M7) is per project in the cloud: the key goes through scopedKey', () => {
    expect(STORAGE_KEY_SCOPES[ENABLED_STORAGE_KEY]).toBe('project');
    withScope('u1.p1', () => {
      usePreviewUi.getState().setEnabled(false);
      expect(localStorage.getItem(`${ENABLED_STORAGE_KEY}@u1.p1`)).toBe('0');
      expect(readStoredEnabled()).toBe(false);
    });
    expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBeNull(); // local mode's key untouched
    expect(readStoredEnabled()).toBe(true);
    withScope('u1.p2', () => expect(readStoredEnabled()).toBe(true)); // another project of the same user
    withScope('u2.p1', () => expect(readStoredEnabled()).toBe(true)); // another user
    withScope('u1.p1', () => {
      resetPreviewUiForTests();
      expect(usePreviewUi.getState().enabled).toBe(false);
    });
  });

  it('showBuildInPreview turns the preview on (and remembers it), for latest and for a build', () => {
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    for (const build of ['latest', '20260928-120000']) {
      usePreviewUi.getState().setEnabled(false);
      showBuildInPreview(build);
      expect(usePreviewUi.getState()).toMatchObject({ build, enabled: true });
      expect(localStorage.getItem(ENABLED_STORAGE_KEY)).toBe('1');
    }
    expect(show).toHaveBeenCalledWith('preview');
  });

  it('switching does not touch the build, the device or the reload token', () => {
    usePreviewUi.getState().setBuild('c1');
    usePreviewUi.getState().setDevice('phone');
    usePreviewUi.getState().reload();
    usePreviewUi.getState().setEnabled(false);
    usePreviewUi.getState().toggleEnabled();
    expect(usePreviewUi.getState()).toMatchObject({ build: 'c1', device: 'phone', reloadToken: 1, enabled: true });
  });

  it('resetPreviewUiForTests turns it back on (storage cleared)', () => {
    usePreviewUi.getState().setEnabled(false);
    localStorage.clear();
    resetPreviewUiForTests();
    expect(usePreviewUi.getState().enabled).toBe(true);
  });
});
