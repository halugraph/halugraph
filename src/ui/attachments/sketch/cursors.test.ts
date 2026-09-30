import { brushCursor, toolCursor } from './cursors';

describe('cursors', () => {
  it('brush ring: clamped size, centred hot spot, crosshair fallback', () => {
    expect(brushCursor(10)).toMatch(/^url\("data:image\/svg\+xml,.*"\) 7 7, crosshair$/);
    expect(decodeURIComponent(brushCursor(10))).toContain("r='5'");
    expect(decodeURIComponent(brushCursor(1))).toContain("r='2'");
    expect(decodeURIComponent(brushCursor(500))).toContain("r='48'");
  });

  it('per tool', () => {
    expect(toolCursor('pen', 8)).toContain('svg');
    expect(toolCursor('marker', 8)).toContain('svg');
    expect(toolCursor('eraser', 8)).toBe('none');
    expect(toolCursor('text', 8)).toBe('text');
    expect(toolCursor('select', 8)).toBe('default');
    expect(toolCursor('rect', 8)).toBe('crosshair');
  });
});
