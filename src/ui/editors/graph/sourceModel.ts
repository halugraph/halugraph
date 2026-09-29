/** Pure helpers of the Source view (re-exported shared YAML functions + normalization). */
import { normalizeGraph, parseGraphYaml, serializeGraphYaml, type Diagnostic, type GraphDoc } from '../../../shared';

export { parseGraphYaml, serializeGraphYaml, type Diagnostic, type GraphDoc };

/** Parse source text: the doc to apply, or the diagnostics that block applying it. */
export function parseSource(text: string, name: string): { doc: GraphDoc | null; diagnostics: Diagnostic[] } {
  const parsed = parseGraphYaml(text, name);
  const blocked = parsed.diagnostics.some((d) => d.severity === 'error');
  return { doc: blocked ? null : normalizeGraph(parsed.value), diagnostics: parsed.diagnostics };
}
