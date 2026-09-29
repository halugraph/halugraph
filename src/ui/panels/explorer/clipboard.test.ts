import { copyToClipboard } from './clipboard';

const nav = navigator as unknown as { clipboard?: { writeText(t: string): Promise<void> } };
const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function setClipboard(value: { writeText(t: string): Promise<void> } | undefined) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
}

afterEach(() => {
  if (original) Object.defineProperty(navigator, 'clipboard', original);
  else delete nav.clipboard;
  vi.restoreAllMocks();
});

describe('copyToClipboard', () => {
  it('uses the Clipboard API', async () => {
    const writeText = vi.fn(async () => undefined);
    setClipboard({ writeText });
    await expect(copyToClipboard('héllo/wörld')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('héllo/wörld');
  });

  it('falls back to execCommand when the API rejects', async () => {
    setClipboard({ writeText: async () => Promise.reject(new Error('denied')) });
    const exec = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
    await expect(copyToClipboard('x')).resolves.toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('reports failure when nothing works', async () => {
    setClipboard(undefined);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
    await expect(copyToClipboard('x')).resolves.toBe(false);
  });
});
