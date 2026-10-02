import { makeCompile, makeProject, makeServerState } from '../../test/fixtures';
import { DEVICES, DEVICE_IDS, canShowPreview, fitScale, previewTarget } from './model';
import { DEVICE_STORAGE_KEY, readStoredDevice, resetPreviewUiForTests, showBuildInPreview, usePreviewUi } from './previewState';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';

describe('previewTarget', () => {
  const server = makeServerState({
    project: makeProject({ previewBaseUrl: 'http://127.0.0.1:4747/preview/' }),
    compiles: [
      makeCompile('3', { state: 'running' }),
      makeCompile('2', { state: 'succeeded', previewUrl: '/preview/2/', graph: 'synth' }),
      makeCompile('1', { state: 'failed' }),
    ],
  });

  it('latest → <base>latest/', () => {
    expect(previewTarget(server, 'latest')).toEqual({ build: 'latest', url: 'http://127.0.0.1:4747/preview/latest/', compile: null });
  });

  it('a succeeded compile → its absolute URL', () => {
    expect(previewTarget(server, '2')).toMatchObject({ build: '2', url: 'http://127.0.0.1:4747/preview/2/', compile: { id: '2', graph: 'synth' } });
  });

  it('an unknown / not previewable build falls back to latest', () => {
    expect(previewTarget(server, '1')?.build).toBe('latest');
    expect(previewTarget(server, '3')?.build).toBe('latest');
    expect(previewTarget(server, 'nope')?.build).toBe('latest');
  });

  it('follows a preview origin of its own', () => {
    const s = makeServerState({ project: makeProject({ previewBaseUrl: 'http://127.0.0.1:4800' }), compiles: [makeCompile('2', { state: 'succeeded', previewUrl: '/2/' })] });
    expect(previewTarget(s, 'latest')?.url).toBe('http://127.0.0.1:4800/latest/');
    expect(previewTarget(s, '2')?.url).toBe('http://127.0.0.1:4800/2/');
  });

  it('null without a server state', () => {
    expect(previewTarget(null, 'latest')).toBeNull();
  });
});

describe('canShowPreview (the on / off toggle and run.togglePreview are usable)', () => {
  const base = makeProject({ previewBaseUrl: 'http://127.0.0.1:4747/preview/' });
  const built = makeCompile('2', { state: 'succeeded', previewUrl: '/preview/2/' });
  it('needs a succeeded build and a usable preview URL', () => {
    expect(canShowPreview(null, 'latest')).toBe(false);
    expect(canShowPreview(makeServerState({ project: base, compiles: [] }), 'latest')).toBe(false);
    expect(canShowPreview(makeServerState({ project: base, compiles: [makeCompile('3', { state: 'running' }), makeCompile('1', { state: 'failed' })] }), 'latest')).toBe(false);
    expect(canShowPreview(makeServerState({ project: base, compiles: [built] }), 'latest')).toBe(true);
    expect(canShowPreview(makeServerState({ project: base, compiles: [built] }), '2')).toBe(true);
    expect(canShowPreview(makeServerState({ project: base, compiles: [built] }), 'gone')).toBe(true); // falls back to latest
    expect(canShowPreview(makeServerState({ project: makeProject({ previewBaseUrl: 'javascript:alert(1)//' }), compiles: [built] }), 'latest')).toBe(false);
  });
});

describe('fitScale', () => {
  it('scales a device down to fit the available box (with padding)', () => {
    expect(fitScale({ width: 390 + 32, height: 2000 }, { width: 390, height: 844 }, 16)).toBe(1);
    expect(fitScale({ width: 227, height: 2000 }, { width: 390, height: 844 }, 16)).toBeCloseTo(0.5);
    expect(fitScale({ width: 2000, height: 454 }, { width: 390, height: 844 }, 16)).toBeCloseTo(422 / 844);
  });

  it('never upscales and never collapses to 0', () => {
    expect(fitScale({ width: 5000, height: 5000 }, { width: 390, height: 844 }, 16)).toBe(1);
    expect(fitScale({ width: 0, height: 0 }, { width: 390, height: 844 }, 16)).toBe(0.1);
  });

  it('devices have sizes except responsive', () => {
    expect(DEVICE_IDS).toEqual(['responsive', 'phone', 'tablet', 'desktop']);
    expect(DEVICES.responsive.size).toBeNull();
    expect(DEVICES.phone.size).toEqual({ width: 390, height: 844 });
    expect(DEVICES.tablet.size).toEqual({ width: 820, height: 1180 });
    expect(DEVICES.desktop.size?.width).toBeGreaterThanOrEqual(1280);
  });
});

describe('preview ui state', () => {
  beforeEach(() => {
    resetPreviewUiForTests();
    resetWorkbenchForTests();
  });
  afterEach(() => vi.restoreAllMocks());

  it('starts on latest / responsive', () => {
    expect(usePreviewUi.getState()).toMatchObject({ build: 'latest', device: 'responsive', reloadToken: 0 });
  });

  it('remembers the device in localStorage', () => {
    usePreviewUi.getState().setDevice('phone');
    expect(localStorage.getItem(DEVICE_STORAGE_KEY)).toBe('phone');
    expect(readStoredDevice()).toBe('phone');
    localStorage.setItem(DEVICE_STORAGE_KEY, 'toaster');
    expect(readStoredDevice()).toBe('responsive');
  });

  it('survives unavailable storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    expect(readStoredDevice()).toBe('responsive');
    expect(() => usePreviewUi.getState().setDevice('tablet')).not.toThrow();
    expect(usePreviewUi.getState().device).toBe('tablet');
  });

  it('an empty build selection means latest', () => {
    usePreviewUi.getState().setBuild('c1');
    usePreviewUi.getState().setBuild('');
    expect(usePreviewUi.getState().build).toBe('latest');
  });

  it('reload bumps the token', () => {
    usePreviewUi.getState().reload();
    usePreviewUi.getState().reload();
    expect(usePreviewUi.getState().reloadToken).toBe(2);
  });

  it('showBuildInPreview selects the build and shows the panel', () => {
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    showBuildInPreview('20260928-120000');
    expect(usePreviewUi.getState().build).toBe('20260928-120000');
    expect(show).toHaveBeenCalledWith('preview');
  });
});
