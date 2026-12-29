import { completeColors } from './brandColors';
import { asPageBrand, startMode, type PageBrand } from './pageBrand';

const colors = completeColors({ page: '#101010', editor: '#111111', sidebar: '#121212', widget: '#131313', text: '#eeeeee', textMuted: '#aaaaaa', accent: '#5fb58a', onAccent: '#000000', border: '#333333' }).colors;
const block = (): PageBrand => ({
  name: 'Acme',
  site: 'acme.test',
  aiName: 'Acme AI',
  wordmark: [{ text: 'Ac', tone: 'a' }, { text: 'me', tone: 'plain' }],
  logo: '/_/brand/0123456789abcdef/logo.svg',
  look: { modes: ['dark'], colors: { dark: colors }, shape: { button: 999, input: 0, card: 8 }, fontFamily: 'Some Sans' },
  attribution: false,
  agents: ['site', 'claude'],
  texts: { 'signIn.h1': 'Welcome to Acme' },
});
const read = (change: Record<string, unknown>) => asPageBrand(JSON.parse(JSON.stringify({ ...block(), ...change })));

describe('asPageBrand', () => {
  it('reads back what the gateway writes, and ignores what a newer one adds', () => {
    expect(read({})).toEqual(block());
    expect(read({ later: 1, texts: { ...block().texts, 'new.key': 'x' } })).toEqual(block());
  });
  it.each([
    ['nothing', null],
    ['a list', []],
    ['a text', 'x'],
    ['no name', { look: block().look }],
    ['no look', { name: 'Acme' }],
    ['no colours', { name: 'Acme', look: { modes: ['dark'], colors: {} } }],
    ['a required colour that is none', { name: 'Acme', look: { modes: ['dark'], colors: { dark: { ...colors, editor: 'red;}' } } } }],
    ['no mode it knows', { name: 'Acme', look: { modes: ['sepia'], colors: { dark: colors } } }],
  ])('%s: no brand', (_what, v) => expect(asPageBrand(v)).toBeNull());
  it('everything else that is wrong is left out, for a neutral value', () => {
    expect(asPageBrand({ name: 'Acme', look: { modes: ['light', 'dark', 'dark'], colors: { dark: colors, light: {} }, shape: { button: -1, input: 'x', card: 1.5 }, fontFamily: 'a"; }' }, wordmark: [{ text: 5 }, null], logo: 'https://evil.test/logo.svg', texts: { 'signIn.h1': 7 } })).toEqual({
      name: 'Acme',
      site: 'Acme',
      aiName: 'Acme AI',
      wordmark: [{ text: 'Acme', tone: 'plain' }],
      logo: null,
      look: { modes: ['dark'], colors: { dark: colors }, shape: { button: 6, input: 4, card: 8 }, fontFamily: null },
      attribution: true,
      agents: null,
      texts: {},
    });
  });
  it('a text the pack may give is shown however long it got: emoji, and placeholders filled in', () => {
    for (const text of ['\u{1F600}'.repeat(400), 'studio.example.org '.repeat(66), `${'a'.repeat(253)} `.repeat(66)]) expect(read({ texts: { 'signIn.h1': text } })!.texts['signIn.h1']).toBe(text);
  });
  it('a colour the block does not have yet is made from the others', () => {
    const { nodeBg: _gone, ...older } = colors;
    expect(read({ look: { ...block().look, colors: { dark: older } } })!.look.colors.dark!.nodeBg).toBe(colors.nodeBg);
  });
});

it('startMode: the stored choice, then the system\'s, then the first, only of the modes there are', () => {
  expect(startMode(['dark', 'light'], 'light')).toBe('light');
  expect(startMode(['dark', 'light'], null)).toBe('dark');
  expect(startMode(['light', 'dark'], null)).toBe('light');
  expect(startMode(['dark', 'light'], 'nonsense', 'light')).toBe('light');
  expect(startMode(['dark', 'light'], 'dark', 'light')).toBe('dark');
  expect(startMode(['dark'], 'light', 'light')).toBe('dark');
});
