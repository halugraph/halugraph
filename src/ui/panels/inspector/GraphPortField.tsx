/**
 * graph-input / graph-output nodes: the one port whose name becomes an input / output of the graph
 * when it is used as a subgraph. Shows the name field, the effective interface name and the wires.
 */
import { Typography } from '@mui/material';
import { addPort, GRAPH_INPUT_TYPE, IDEA_DEF, isMap, nodeInterface, renamePort, type GraphDoc, type GraphNode } from '../../../shared';
import { useStore } from '../../state/store';
import { CommitField } from './fields';
import { portWires } from './model';
import { WireChips } from './PortsEditor';
import { Section } from './Section';

/** Port name editor for graph-input / graph-output nodes. */
export function GraphPortField({ graph, doc, node }: { graph: string; doc: GraphDoc; node: GraphNode }) {
  const isInput = node.type === GRAPH_INPUT_TYPE;
  const side = isInput ? 'output' : 'input';
  const port = (isInput ? node.outputs : node.inputs)[0];
  const iface = nodeInterface(doc);
  // (maps) every map has the ports of an idea besides its own
  const fixed = isMap(doc) ? (isInput ? IDEA_DEF.inputs! : IDEA_DEF.outputs!) : [];
  const sameKind = doc.nodes.filter((n) => n.type === node.type);
  const k = sameKind.findIndex((n) => n.id === node.id);
  const effective = (isInput ? iface.inputs : iface.outputs)[k]?.name ?? '';
  const others = [...fixed, ...(isInput ? iface.inputs : iface.outputs).filter((_, i) => i !== k)].map((p) => p.name);
  const word = isInput ? 'input' : 'output';

  const commit = (text: string) =>
    useStore.getState().updateGraph(graph, (g) => (port ? renamePort(g, node.id, side, 0, text) : addPort(g, node.id, side, text)));

  return (
    <Section id="graph-port" title={isInput ? 'Graph input' : 'Graph output'}>
      <CommitField
        label="Port name"
        value={port?.name ?? ''}
        placeholder={node.label?.trim() || node.id}
        validate={(text) => {
          const name = text.trim() || node.label?.trim() || node.id;
          return others.includes(name) ? `Another graph ${word} is already called “${name}”.` : null;
        }}
        onCommit={commit}
      />
      <Typography variant="caption" component="div" sx={{ color: 'text.secondary', lineHeight: 1.45, mt: -0.25 }} data-testid="graph-port-effective">
        Where this graph is used as a subgraph, the node gets an {word} called <strong>{effective}</strong>.
        {!port?.name.trim() && ' (No name: the label or id is used.)'}
      </Typography>
      {port && <WireChips graph={graph} nodeId={node.id} side={side} portIndex={0} wires={portWires(doc, node.id, side, 0)} />}
    </Section>
  );
}
