/**
 * Freeform nodes carry their own definition: function / approach / deliverables / preconditions,
 * edited here like a node type (each field coalesces its own typing burst into one undo step).
 */
import { updateNode, type GraphNode } from '../../../shared';
import { useStore } from '../../state/store';
import { LiveField } from './fields';
import { Section } from './Section';

type FreeformKey = 'function' | 'approach' | 'deliverables' | 'preconditions';

const FIELDS: Array<{ key: FreeformKey; label: string; hint: string; placeholder: string }> = [
  { key: 'function', label: 'Function', hint: 'What kind of node is it — its role in the app?', placeholder: 'e.g. Turns the webcam image into ASCII art.' },
  { key: 'approach', label: 'Approach', hint: 'How should it work?', placeholder: 'e.g. Sample the video into a 80×45 grid and map brightness to characters.' },
  { key: 'deliverables', label: 'Deliverables', hint: 'What must it produce?', placeholder: 'e.g. An element (a <pre>) that updates every frame.' },
  { key: 'preconditions', label: 'Preconditions', hint: 'What does it need to work?', placeholder: 'e.g. A video input; camera permission.' },
];

/** The four definition fields of a freeform node. */
export function FreeformFields({ graph, node }: { graph: string; node: GraphNode }) {
  const set = (key: FreeformKey, text: string) =>
    useStore.getState().updateGraph(graph, (g) => updateNode(g, node.id, { [key]: text }), { coalesce: `freeform:${key}:${node.id}` });
  return (
    <Section id="freeform" title="Definition">
      {FIELDS.map((f) => (
        <LiveField
          key={f.key}
          stacked
          multiline
          minRows={2}
          maxRows={14}
          label={f.label}
          hint={f.hint}
          placeholder={f.placeholder}
          value={node[f.key] ?? ''}
          onChange={(text) => set(f.key, text)}
        />
      ))}
    </Section>
  );
}
