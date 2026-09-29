import { render } from '@testing-library/react';
import { makeNodeType } from '../../test/fixtures';
import { ICON_NAMES, IconByName, NodeIcon, canonicalIconName, isKnownIcon, typeColor } from './nodeIcons';

describe('node icon helpers', () => {
  it('ICON_NAMES is sorted, unique and non-trivial', () => {
    expect([...ICON_NAMES].sort()).toEqual(ICON_NAMES);
    expect(new Set(ICON_NAMES).size).toBe(ICON_NAMES.length);
    expect(ICON_NAMES.length).toBeGreaterThan(50);
    expect(ICON_NAMES).toContain('graphic_eq');
  });

  it('isKnownIcon tolerates case, spaces and dashes, rejects unknown / empty', () => {
    expect(isKnownIcon('graphic_eq')).toBe(true);
    expect(isKnownIcon(' graphic-eq ')).toBe(true);
    expect(isKnownIcon('Graphic Eq')).toBe(true);
    expect(isKnownIcon('no_such_icon')).toBe(false);
    expect(isKnownIcon('')).toBe(false);
    expect(isKnownIcon('  ')).toBe(false);
    expect(isKnownIcon(undefined)).toBe(false);
    expect(isKnownIcon('__proto__')).toBe(false);
  });

  it('canonicalIconName normalizes to snake_case', () => {
    expect(canonicalIconName(' Graphic-EQ ')).toBe('graphic_eq');
  });

  it('typeColor uses the own color, else the category color', () => {
    expect(typeColor('x/y', makeNodeType({ color: '#123456' }))).toBe('#123456');
    expect(typeColor('audio/x', makeNodeType())).toMatch(/^#/);
  });

  it('NodeIcon and IconByName render an svg for known and unknown names', () => {
    const { container, rerender } = render(<NodeIcon type="audio/dac" def={makeNodeType({ icon: 'speaker' })} />);
    expect(container.querySelector('svg')).not.toBeNull();
    rerender(<NodeIcon type="x/y" def={makeNodeType({ icon: 'whatever' })} />);
    expect(container.querySelector('svg')).not.toBeNull();
    rerender(<IconByName name="speaker" />);
    expect(container.querySelector('[data-icon="speaker"]')).not.toBeNull();
    rerender(<IconByName name="nope" />);
    expect(container.querySelector('[data-icon="fallback"]')).not.toBeNull();
  });
});
