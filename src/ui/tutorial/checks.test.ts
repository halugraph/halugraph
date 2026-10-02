// node:fs reads the seeded node type in this test only; UI code never imports node:*
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addNode, connect, createNode, getEdges, isValidEntityName, nonPortableNameProblem, updateNode } from '../../shared';
import { parseNodeTypeYaml } from '../../shared/yaml';
import type { GraphDoc, NodeTypeDef } from '../../shared/types';
import { makeGraph, makeNode, makeNodeType } from '../test/fixtures';
import {
  APP_NODE_ID,
  BUTTON_TYPE,
  LABEL_TYPE,
  LABEL_ACTION,
  addTutorialNode,
  ensureOutputNode,
  hasNodeOfType,
  hasWire,
  labelHasAction,
  nodesOfType,
  outputNodeId,
  SCRATCH_DESCRIPTION,
  TUTORIAL_GRAPH,
  isScratchGraph,
  scratchGraphName,
  selectedLabel,
  setLabelAction,
  tutorialGraphDoc,
  tutorialNodePosition,
  wirePorts,
} from './checks';

const buttonDef: NodeTypeDef = makeNodeType({
  inputs: [{ name: 'label' }, { name: 'enabled' }],
  outputs: [{ name: 'element' }, { name: 'clicked' }, { name: 'pressed' }],
});
const labelDef: NodeTypeDef = makeNodeType({ inputs: [{ name: 'text' }], outputs: [{ name: 'element' }] });
const outputDef: NodeTypeDef = makeNodeType({ inputs: [{ name: 'content' }, { name: 'title' }, { name: 'style' }], outputs: [] });

/** Tutorial graph with a button, a label and the app node. */
function patched(): GraphDoc {
  let g = tutorialGraphDoc(outputDef);
  g = addNode(g, createNode(BUTTON_TYPE, buttonDef, { id: 'button1' }));
  g = addNode(g, createNode(LABEL_TYPE, labelDef, { id: 'label1' }));
  return g;
}

describe('scratchGraphName', () => {
  const graphs = (entries: Record<string, GraphDoc>) =>
    Object.fromEntries(Object.entries(entries).map(([name, doc]) => [name, { doc }]));
  const scratch = () => tutorialGraphDoc(outputDef);
  const own = (): GraphDoc => ({ description: 'My tutorial for the workshop', nodes: [] });

  it('is "tutorial" when there is no such graph, or it is the tutorial\'s own scratch graph', () => {
    expect(scratchGraphName({})).toBe(TUTORIAL_GRAPH);
    expect(scratchGraphName(graphs({ main: own() }))).toBe('tutorial');
    expect(scratchGraphName(graphs({ tutorial: scratch() }))).toBe('tutorial');
    expect(isScratchGraph(scratch())).toBe(true);
    expect(scratch().description).toBe(SCRATCH_DESCRIPTION);
  });

  it('never takes over a graph of the user that happens to be called "tutorial" (any case)', () => {
    expect(isScratchGraph(own())).toBe(false);
    expect(isScratchGraph(undefined)).toBe(false);
    expect(scratchGraphName(graphs({ tutorial: own() }))).toBe('tutorial-2');
    expect(scratchGraphName(graphs({ Tutorial: own() }))).toBe('tutorial-2'); // macOS / Windows: same file
    expect(scratchGraphName(graphs({ TUTORIAL: scratch() }))).toBe('tutorial-2'); // exists, but under another spelling
    expect(scratchGraphName(graphs({ tutorial: own(), 'tutorial-2': own(), 'Tutorial-3': own() }))).toBe('tutorial-4');
    expect(scratchGraphName(graphs({ tutorial: own(), 'tutorial-2': scratch() }))).toBe('tutorial-2');
    // graphs in folders do not collide
    expect(scratchGraphName(graphs({ 'lessons/tutorial': own() }))).toBe('tutorial');
  });

  it('is always a name every platform can store (spec §10: no device names, no trailing dot)', () => {
    const taken: Record<string, GraphDoc> = {};
    for (let i = 0; i < 12; i++) {
      const name = scratchGraphName(graphs(taken));
      expect(isValidEntityName(name) && nonPortableNameProblem(name), name).toBeNull();
      taken[name] = own();
    }
  });
});

describe('tutorialGraphDoc', () => {
  it('contains exactly one output node with id "app" and the output ports', () => {
    const g = tutorialGraphDoc(outputDef);
    expect(g.nodes).toHaveLength(1);
    expect(g.nodes[0]).toMatchObject({ id: APP_NODE_ID, type: 'output' });
    expect(g.nodes[0].inputs.map((p) => p.name)).toEqual(['content', 'title', 'style']);
    expect(g.nodes[0].action).not.toBe('');
    expect(g.description).toMatch(/tutorial/i);
  });

  it('falls back to the standard output ports when the project has no output type (the seeded App node: spec §3.4)', () => {
    const g = tutorialGraphDoc(undefined);
    expect(g.nodes[0].inputs.map((p) => p.name)).toEqual(['content', 'title', 'style', 'url', 'description']);
  });

  it('the fallback ports are the seeded App node’s (templates/project/nodes/output.yaml)', () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../templates/project/nodes/output.yaml');
    const seeded = parseNodeTypeYaml(fs.readFileSync(file, 'utf8'), 'output').value!;
    expect(tutorialGraphDoc(undefined).nodes[0].inputs.map((p) => p.name)).toEqual(seeded.inputs!.map((p) => p.name));
  });

  it('keeps the standard ports when the output definition has none', () => {
    const g = tutorialGraphDoc(makeNodeType({ inputs: [] }));
    expect(g.nodes[0].inputs.map((p) => p.name)).toContain('content');
  });
});

describe('queries', () => {
  it('nodesOfType / hasNodeOfType / outputNodeId handle missing graphs', () => {
    expect(nodesOfType(undefined, BUTTON_TYPE)).toEqual([]);
    expect(hasNodeOfType(undefined, BUTTON_TYPE)).toBe(false);
    expect(outputNodeId(undefined)).toBeNull();
    const g = patched();
    expect(nodesOfType(g, BUTTON_TYPE).map((n) => n.id)).toEqual(['button1']);
    expect(hasNodeOfType(g, LABEL_TYPE)).toBe(true);
    expect(outputNodeId(g)).toBe('app');
    expect(outputNodeId(makeGraph([makeNode('x', 'ui/label')]))).toBeNull();
  });

  it('hasWire matches by node type and port name (either port index)', () => {
    let g = patched();
    expect(hasWire(g, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(false);
    g = connect(g, { node: 'button1', index: 1 }, { node: 'label1', index: 0 });
    expect(hasWire(g, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(true);
    // wrong port names don't count
    expect(hasWire(g, { type: BUTTON_TYPE, port: 'element' }, { type: LABEL_TYPE, port: 'text' })).toBe(false);
    expect(hasWire(g, { type: BUTTON_TYPE, port: 'clicked' }, { type: 'output', port: 'content' })).toBe(false);
    expect(hasWire(undefined, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(false);
  });

  it('hasWire accepts any node of the type (several buttons)', () => {
    let g = patched();
    g = addNode(g, createNode(BUTTON_TYPE, buttonDef, { id: 'button2' }));
    g = connect(g, { node: 'button2', index: 1 }, { node: 'label1', index: 0 });
    expect(hasWire(g, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(true);
  });

  it('hasWire ignores dangling links from hand-edited files', () => {
    const g = makeGraph([
      makeNode('b', BUTTON_TYPE, { outputs: [{ name: 'clicked', connection: ['ghost.text'] }] }),
      makeNode('l', LABEL_TYPE, { inputs: [{ name: 'text', connection: [] }] }),
    ]);
    expect(hasWire(g, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(false);
  });

  it('labelHasAction needs a non-blank action on a label', () => {
    let g = patched();
    expect(labelHasAction(g)).toBe(false);
    g = updateNode(g, 'label1', { action: '   \n ' });
    expect(labelHasAction(g)).toBe(false);
    g = updateNode(g, 'label1', { action: 'Zähle die Klicks ✨' });
    expect(labelHasAction(g)).toBe(true);
    // an action on another node type does not count
    expect(labelHasAction(updateNode(patched(), 'button1', { action: 'x' }))).toBe(false);
    expect(labelHasAction(undefined)).toBe(false);
  });

  it('selectedLabel returns the selected label of the graph', () => {
    const g = patched();
    expect(selectedLabel(g, { graph: 'tutorial', nodes: [] }, 'tutorial')).toBeNull();
    expect(selectedLabel(g, { graph: 'tutorial', nodes: ['button1'] }, 'tutorial')).toBeNull();
    expect(selectedLabel(g, { graph: 'tutorial', nodes: ['button1', 'label1'] }, 'tutorial')).toBe('label1');
    expect(selectedLabel(g, { graph: 'main', nodes: ['label1'] }, 'tutorial')).toBeNull();
    expect(selectedLabel(undefined, { graph: 'tutorial', nodes: ['label1'] }, 'tutorial')).toBeNull();
  });
});

describe('ops ("Do it for me")', () => {
  it('ensureOutputNode adds an app node only when there is no output node', () => {
    const g = tutorialGraphDoc(outputDef);
    expect(ensureOutputNode(g, outputDef)).toBe(g);
    const empty = makeGraph([makeNode('app', 'ui/label')]);
    const fixed = ensureOutputNode(empty, outputDef);
    expect(fixed.nodes.filter((n) => n.type === 'output')).toHaveLength(1);
    // "app" is taken by the label → a fresh id
    expect(outputNodeId(fixed)).not.toBe('app');
    expect(fixed.nodes).toHaveLength(2);
  });

  it('addTutorialNode adds a node of the type once, with a fresh id and a position', () => {
    const g = tutorialGraphDoc(outputDef);
    const a = addTutorialNode(g, BUTTON_TYPE, buttonDef);
    expect(nodesOfType(a, BUTTON_TYPE)).toHaveLength(1);
    const node = nodesOfType(a, BUTTON_TYPE)[0];
    expect(node.id).toBe('button1');
    expect(node.position).toBeDefined();
    expect(node.outputs.map((p) => p.name)).toEqual(['element', 'clicked', 'pressed']);
    expect(addTutorialNode(a, BUTTON_TYPE, buttonDef)).toBe(a);
  });

  it('places new nodes left of the App node, wherever it is', () => {
    const g = tutorialGraphDoc(outputDef);
    const app = g.nodes[0].position!;
    const b = nodesOfType(addTutorialNode(g, BUTTON_TYPE, buttonDef), BUTTON_TYPE)[0].position!;
    const l = nodesOfType(addTutorialNode(g, LABEL_TYPE, labelDef), LABEL_TYPE)[0].position!;
    expect(b.x).toBeLessThan(app.x);
    expect(l.x).toBe(b.x);
    expect(l.y).toBeGreaterThan(b.y);
    const moved = { ...g, nodes: [{ ...g.nodes[0], position: { x: 2000, y: -500 } }] };
    expect(tutorialNodePosition(moved, BUTTON_TYPE)).toEqual({ x: 2000 + (b.x - app.x), y: -500 + (b.y - app.y) });
    // no App node (or no position): relative to where a fresh one would be
    expect(tutorialNodePosition({ description: '', nodes: [] }, BUTTON_TYPE)).toEqual(b);
    expect(tutorialNodePosition(g, 'ui/slider')).toBeUndefined();
  });

  it('addTutorialNode falls back to the standard ports when the type is unknown to the project', () => {
    const a = addTutorialNode(tutorialGraphDoc(outputDef), LABEL_TYPE, undefined);
    expect(nodesOfType(a, LABEL_TYPE)[0].inputs.map((p) => p.name)).toEqual(['text']);
    expect(nodesOfType(a, LABEL_TYPE)[0].outputs.map((p) => p.name)).toEqual(['element']);
  });

  it('wirePorts connects the first matching ports and is a no-op when impossible or done', () => {
    const g = patched();
    const wired = wirePorts(g, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' });
    expect(getEdges(wired)).toHaveLength(1);
    expect(hasWire(wired, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(true);
    expect(wirePorts(wired, { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toBe(wired);
    expect(wirePorts(g, { type: BUTTON_TYPE, port: 'nope' }, { type: LABEL_TYPE, port: 'text' })).toBe(g);
    expect(wirePorts(tutorialGraphDoc(outputDef), { type: BUTTON_TYPE, port: 'clicked' }, { type: LABEL_TYPE, port: 'text' })).toEqual(
      tutorialGraphDoc(outputDef),
    );
  });

  it('wirePorts into the output content keeps wire order (fan-in)', () => {
    let g = patched();
    g = wirePorts(g, { type: BUTTON_TYPE, port: 'element' }, { type: 'output', port: 'content' });
    g = wirePorts(g, { type: LABEL_TYPE, port: 'element' }, { type: 'output', port: 'content' });
    const app = g.nodes.find((n) => n.id === 'app')!;
    expect(app.inputs[0].connection).toEqual(['button1.element', 'label1.element']);
  });

  it('setLabelAction writes the action of the first label without one', () => {
    const g = patched();
    const done = setLabelAction(g, LABEL_ACTION);
    expect(done.nodes.find((n) => n.id === 'label1')?.action).toBe(LABEL_ACTION);
    expect(setLabelAction(done, 'other')).toBe(done);
    expect(setLabelAction(tutorialGraphDoc(outputDef), 'x')).toEqual(tutorialGraphDoc(outputDef));
  });
});
