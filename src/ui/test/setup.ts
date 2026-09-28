import '@testing-library/jest-dom/vitest';

// jsdom lacks a few browser APIs that MUI / xyflow / dockview touch.
// Widened view of globalThis to install polyfills that TypeScript's DOM lib already declares.
const g = globalThis as unknown as Record<string, unknown>;

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
g.ResizeObserver ??= ResizeObserverStub;

g.DOMMatrixReadOnly ??= class DOMMatrixReadOnlyStub {
  m22 = 1;
};

if (!window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }) as MediaQueryList; // minimal stub: MUI only reads `matches` and (un)subscribes
}

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};

// Keep tests independent: layout / theme / tutorial state live in localStorage.
afterEach(() => {
  try {
    localStorage.clear();
  } catch {
    // storage unavailable
  }
});
