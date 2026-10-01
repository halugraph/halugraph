import { createAppTheme } from '../../theme';
import { graphCanvasStyles } from './graphStyles';

type Rules = Record<string, unknown>;

const themes = () => [createAppTheme('dark'), createAppTheme('light')];

describe('graphCanvasStyles: the + handles (spec §7.3 custom ports)', () => {
  it('idle + handles are faint through their colours, never through opacity (review: 2 per node → a 200-node wire drag spent ~40% more per frame in Layerize)', () => {
    for (const theme of themes()) {
      const rules = graphCanvasStyles(theme) as Rules;
      const plusKeys = Object.keys(rules).filter((k) => k.includes('hlg-plus'));
      expect(plusKeys.length).toBeGreaterThan(0);
      for (const key of plusKeys) {
        const rule = rules[key] as Rules;
        const opacity = rule.opacity;
        expect(opacity === undefined || opacity === 1, `${theme.palette.mode} ${key}: opacity ${String(opacity)}`).toBe(true);
        expect(String(rule.transition ?? ''), key).not.toMatch(/opacity/);
      }
      // …and the resting look stays quiet: a faint solid ring, no dashes to rasterize 400 times
      const idle = rules['& .react-flow__handle.hlg-plus'] as Rules;
      expect(String(idle.border)).toMatch(/^1px solid color-mix/);
      expect(idle.background).toBe('transparent');
    }
  });
});
