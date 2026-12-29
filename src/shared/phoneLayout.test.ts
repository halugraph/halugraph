import { PHONE_LAYOUT_KEY, PHONE_LAYOUT_TEXT, PHONE_LAYOUTS, changesPhoneLayout, looksLikePhone, parsePhoneLayout, phoneForm, readPhoneLayout, storePhoneLayout } from './phoneLayout';

/** A window whose media queries are answered from its width and pointer. */
const win = (width: number, screen: [number, number], coarse: boolean) => ({
  screen: { width: screen[0], height: screen[1] },
  matchMedia: (query: string) => {
    const max = /max-width:\s*([\d.]+)px/.exec(query);
    return { matches: max ? width <= Number(max[1]) : /pointer:\s*coarse/.test(query) && coarse };
  },
});
const phone = win(390, [390, 844], true);
const sideways = win(844, [844, 390], true);
const tablet = win(820, [820, 1180], true);
const desk = win(1440, [1440, 900], false);

function storage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  return { map, get: () => store };
}
const blocked = (): never => {
  throw new Error('blocked');
};

describe('looksLikePhone / phoneForm', () => {
  it('a phone, also held sideways, and a narrow window; not a tablet or a desktop', () => {
    expect([phone, sideways, win(767, [1920, 1080], false), tablet, desk, win(768, [1920, 1080], false)].map(looksLikePhone)).toEqual([true, true, true, false, false, false]);
  });

  it('without matchMedia: no', () => {
    expect(looksLikePhone({ screen: { width: 320, height: 480 } })).toBe(false);
  });

  it('the choice wins over the window; automatic follows it', () => {
    expect([phone, desk].map((w) => phoneForm('auto', w))).toEqual([true, false]);
    expect([phone, desk].map((w) => phoneForm('always', w))).toEqual([true, true]);
    expect([phone, desk].map((w) => phoneForm('never', w))).toEqual([false, false]);
  });
});

describe('the stored choice', () => {
  it('nothing or anything unknown is automatic', () => {
    for (const v of [null, undefined, '', 'auto', 'Always', 'true', '{"v":1}']) expect(parsePhoneLayout(v), String(v)).toBe('auto');
    expect(readPhoneLayout(storage().get)).toBe('auto');
    expect(readPhoneLayout(storage({ [PHONE_LAYOUT_KEY]: 'never' }).get)).toBe('never');
  });

  it('is written and read back; automatic leaves nothing behind', () => {
    const s = storage();
    for (const choice of PHONE_LAYOUTS) {
      expect(storePhoneLayout(choice, s.get)).toBe(true);
      expect(readPhoneLayout(s.get)).toBe(choice);
    }
    storePhoneLayout('auto', s.get);
    expect(s.map.size).toBe(0);
  });

  it('a blocked storage: automatic, and storing says so', () => {
    expect(readPhoneLayout(blocked)).toBe('auto');
    expect(storePhoneLayout('always', blocked)).toBe(false);
    expect(storePhoneLayout('always', () => null)).toBe(false);
  });

  it('another tab: only its own key, or a cleared storage, matters', () => {
    expect([PHONE_LAYOUT_KEY, null, 'halugraph.theme'].map((key) => changesPhoneLayout({ key }))).toEqual([true, true, false]);
  });

  it('every choice has a word', () => {
    expect(PHONE_LAYOUTS.map((c) => PHONE_LAYOUT_TEXT.options[c])).toEqual(['Automatic', 'Always', 'Never']);
  });
});
