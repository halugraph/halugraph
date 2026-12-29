/**
 * *(graphs by default, spec §2.3, §6.2)* `process/graphs.md`, the agent's guide to drawing: its example applies to the
 * seeded synth, its operations are those of `src/shared/graphEdit.ts`, what it says about a new project works on the
 * seeded main graph, and it stays within its budget, which the spec and `templates/AGENTS.md` name too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { GRAPH_EDIT_OPS, applyGraphEdit } from '../src/shared/graphEdit';
import { getEdges, normalizeGraph } from '../src/shared/graph';
import { entityNameFromRelPath } from '../src/shared/names';
import type { GraphDoc, NodeTypeDef, ProjectContext } from '../src/shared/types';
import { validateProject } from '../src/shared/validate';
import { parseGraphYaml, parseNodeTypeYaml } from '../src/shared/yaml';
import { GRAPHS_MD_BUDGET } from './agentsMdBudget';

const ROOT = path.join(__dirname, 'project');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const GUIDE = read('process/graphs.md');
const section = (n: number) => GUIDE.slice(GUIDE.indexOf(`\n## ${n}. `), GUIDE.includes(`\n## ${n + 1}. `) ? GUIDE.indexOf(`\n## ${n + 1}. `) : undefined);

function load<T>(dir: string, parse: (text: string, name: string) => { value: T }): Record<string, T> {
  const out: Record<string, T> = {};
  for (const rel of fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })) {
    const name = entityNameFromRelPath(rel);
    if (name) out[name] = parse(read(path.join(dir, rel)), name).value;
  }
  return out;
}
const SEEDED: ProjectContext = { graphs: load<GraphDoc>('graphs', parseGraphYaml), nodeTypes: load<NodeTypeDef>('nodes', parseNodeTypeYaml), main: 'main' };
const wires = (g: GraphDoc) =>
  getEdges(g).map((e) => {
    const port = (id: string, side: 'inputs' | 'outputs', i: number) => `${id}.${g.nodes.find((n) => n.id === id)![side][i].name}`;
    return `${port(e.source.node, 'outputs', e.source.index)}>${port(e.target.node, 'inputs', e.target.index)}`;
  });
const problems = (ctx: ProjectContext) => validateProject(ctx).map((d) => `${d.graph}/${d.node}: ${d.code}`);

describe('process/graphs.md', () => {
  it('its example puts an echo between the filter and the vca of the seeded synth, without a new problem', () => {
    const synth: ProjectContext = { ...SEEDED, graphs: { ...SEEDED.graphs, main: SEEDED.graphs['examples/synth'] } };
    const { ops, summary } = JSON.parse(/```json\n([\s\S]*?)```/.exec(section(4))![1]) as { ops: unknown[]; summary: string };
    expect(summary).toBe('Added an echo after the filter');
    const r = applyGraphEdit(synth, ops);
    const main = wires(r.graphs.main);
    expect(main).toEqual(expect.arrayContaining(['filter.signal>echo.signal', 'echo.signal>vca.signal', 'echo.element>app.content']));
    expect(main).not.toContain('filter.signal>vca.signal');
    for (const g of ['main', 'echo']) expect(normalizeGraph(r.graphs[g])).toEqual(r.graphs[g]);
    const before = problems(synth);
    expect(problems({ ...synth, graphs: r.graphs }).filter((p) => !before.includes(p))).toEqual([]);
  });

  it('its table has every operation, and no other', () => {
    const rows = [...section(4).matchAll(/^\| (`[a-z_]+`(?: · `[a-z_]+`)*) \|/gm)].flatMap((m) => [...m[1].matchAll(/`([a-z_]+)`/g)].map((x) => x[1]));
    expect(rows.filter((r) => r !== 'op').sort()).toEqual([...GRAPH_EDIT_OPS].sort());
  });

  it('a new project: the App node is there to describe, the comment `start` to remove; a map of the kind it describes goes with it', () => {
    expect(GUIDE).toContain("rewrite the App node's action in `main` to describe their app, remove the\nseeded comment `start`");
    const r = applyGraphEdit(SEEDED, [
      { op: 'set_node', graph: 'main', id: 'app', set: { action: 'A metronome' } },
      { op: 'remove_node', graph: 'main', id: 'start' },
      { op: 'create_graph', graph: 'maps/main', kind: 'map', description: 'What we want and what we decided' },
      { op: 'add_node', graph: 'maps/main', node: { id: 'no-accounts', type: 'idea', label: 'No accounts', action: 'No accounts, because it runs offline.', status: 'decision' } },
      { op: 'add_node', graph: 'maps/main', node: { id: 'tempo', type: 'idea', label: 'Tempo', action: 'How fast may it go?', status: 'question', became: ['main#app'] } },
      { op: 'connect', graph: 'maps/main', from: 'no-accounts.to', to: 'tempo.from' },
    ]);
    expect(r.graphs.main.nodes.map((n) => n.id)).toEqual(['app']);
    expect(r.graphs['maps/main'].kind).toBe('map');
    const before = problems(SEEDED);
    expect(problems({ ...SEEDED, graphs: r.graphs }).filter((p) => !before.includes(p))).toEqual([]);
    // a new project starts without a map: the agent makes it when there is something to put in it
    expect(Object.values(SEEDED.graphs).filter((g) => g.kind === 'map')).toEqual([]);
  });

  it('its budget, with the same number in the spec and in templates/AGENTS.md', () => {
    expect(Buffer.byteLength(GUIDE)).toBeLessThan(GRAPHS_MD_BUDGET);
    for (const doc of ['../docs/spec.md', 'AGENTS.md']) expect(fs.readFileSync(path.join(__dirname, doc), 'utf8'), doc).toContain(`\`process/graphs.md\` < ${GRAPHS_MD_BUDGET}`);
  });
});
