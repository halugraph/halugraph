import { ZipRefusal } from './types';

describe('ZipRefusal (spec §13.15 Reading)', () => {
  it('carries the structured refusal; its message names only the code and the rule (never a path from the .zip)', () => {
    const e = new ZipRefusal({ code: 'zip-invalid', rule: 'overlap', path: 'a/‮b' });
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(ZipRefusal);
    expect(e.name).toBe('ZipRefusal');
    expect(e.info).toEqual({ code: 'zip-invalid', rule: 'overlap', path: 'a/‮b' });
    expect(e.message).toBe('zip-invalid: overlap');
  });

  it('keeps its own copy of the info', () => {
    const info = { code: 'zip-too-large' as const, rule: 'entries' as const, limit: 50_000 };
    const e = new ZipRefusal(info);
    info.limit = 1;
    expect(e.info.limit).toBe(50_000);
    expect(Object.isFrozen(e.info)).toBe(true);
  });
});
