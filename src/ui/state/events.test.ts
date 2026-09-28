import { emitUiEvent, onUiEvent } from './events';

describe('ui events', () => {
  it('delivers typed payloads and unsubscribes', () => {
    const h = vi.fn();
    const off = onUiEvent('revealNode', h);
    emitUiEvent('revealNode', { graph: 'main', nodeId: 'a' });
    off();
    emitUiEvent('revealNode', { graph: 'main', nodeId: 'b' });
    expect(h).toHaveBeenCalledTimes(1);
    expect(h).toHaveBeenCalledWith({ graph: 'main', nodeId: 'a' });
  });

  it('isolates throwing handlers', () => {
    const good = vi.fn();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const off1 = onUiEvent('docRemoved', () => {
      throw new Error('x');
    });
    const off2 = onUiEvent('docRemoved', good);
    emitUiEvent('docRemoved', { kind: 'graph', name: 'g' });
    expect(good).toHaveBeenCalled();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    off1();
    off2();
  });

  it('emitting without subscribers is a no-op', () => {
    expect(() => emitUiEvent('saved', { commit: null, message: '' })).not.toThrow();
  });
});
