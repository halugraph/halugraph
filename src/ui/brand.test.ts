import { HALUGRAPH_AI } from '../shared/halugraphAi';
import { BRAND } from './brand';

describe('BRAND', () => {
  it('names the product and its AI, both lower case', () => {
    expect(BRAND).toMatchObject({ name: 'halugraph', aiName: HALUGRAPH_AI });
  });
});
