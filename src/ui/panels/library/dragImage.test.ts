import { createDragImage, textOn } from './dragImage';

describe('textOn', () => {
  it.each([
    ['#7e57c2', '#ffffff'],
    ['#1b1b1b', '#ffffff'],
    ['#fff176', '#1b1b1b'],
    ['#ffffff', '#1b1b1b'],
    ['tomato', '#ffffff'],
  ])('%s → %s', (bg, fg) => expect(textOn(bg)).toBe(fg));
});

describe('createDragImage', () => {
  afterEach(() => document.body.replaceChildren());

  it('builds a pill with the icon, title and folder in the body', () => {
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'MuiSvgIcon-root');
    const el = createDragImage({ title: 'oscillator', folder: 'audio', color: '#7e57c2', icon });
    expect(el.parentElement).toBe(document.body);
    expect(el.textContent).toBe('oscillatoraudio');
    expect(el.getAttribute('aria-hidden')).toBe('true');
    const svg = el.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).not.toBe(icon);
    expect(svg?.getAttribute('class')).toBeNull();
    expect(el.style.background).not.toBe('');
  });

  it('works without icon and folder', () => {
    const el = createDragImage({ title: 'output', folder: '', color: '#f9a825' });
    expect(el.children).toHaveLength(1);
    expect(el.textContent).toBe('output');
  });
});
