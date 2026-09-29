import { getContrastRatio } from '@mui/material/styles';
import { COMMENT_TYPE, FREEFORM_TYPE, GRAPH_INPUT_TYPE, OUTPUT_TYPE, SUBGRAPH_TYPE } from '../../../shared';
import { CATEGORY_COLORS } from '../../components/NodeTypeIcon';
import { nodeTypeColor } from '../../editors/graph/colors';
import { MIN_INK_CONTRAST, inkOf } from './ink';

const SURFACES = { dark: '#181818', light: '#f8f8f8' } as const;

describe('inkOf', () => {
  const colors = [
    ...Object.values(CATEGORY_COLORS),
    ...[OUTPUT_TYPE, COMMENT_TYPE, SUBGRAPH_TYPE, GRAPH_INPUT_TYPE, FREEFORM_TYPE].map((t) => nodeTypeColor(t, undefined)),
    '#ffffff',
    '#000000',
    '#fff176',
  ];

  it.each(['dark', 'light'] as const)('type colors become readable text on the %s sidebar (same hue)', (mode) => {
    for (const c of colors) {
      const ink = inkOf(c, mode, SURFACES[mode]);
      expect(getContrastRatio(ink, SURFACES[mode]), `${c} on ${mode}`).toBeGreaterThanOrEqual(MIN_INK_CONTRAST);
    }
  });

  it('keeps colors that are readable already', () => {
    expect(inkOf('#000000', 'light', SURFACES.light)).toBe('#000000');
    expect(inkOf('#ffffff', 'dark', SURFACES.dark)).toBe('#ffffff');
  });

  it('reads CSS keywords through their hex value (adjusted when needed, kept as written when readable)', () => {
    expect(getContrastRatio(inkOf('tomato', 'light', SURFACES.light), SURFACES.light)).toBeGreaterThanOrEqual(MIN_INK_CONTRAST);
    expect(getContrastRatio(inkOf('rebeccapurple', 'dark', SURFACES.dark), SURFACES.dark)).toBeGreaterThanOrEqual(MIN_INK_CONTRAST);
    expect(inkOf('black', 'light', SURFACES.light)).toBe('black');
  });

  it('returns colors that still cannot be parsed as they are', () => {
    expect(inkOf('nonsense', 'light', SURFACES.light)).toBe('nonsense');
  });
});
