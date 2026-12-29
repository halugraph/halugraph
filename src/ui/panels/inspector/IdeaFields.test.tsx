import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GraphDoc, GraphNode, NodeTypeDef } from '../../../shared';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { GraphInspector } from './GraphInspector';
import { linksProblem, parseLinks } from './IdeaFields';
import { NodeInspector } from './NodeInspector';
import * as utils from './testUtils';

const idea = (id: string, patch: Partial<GraphNode> = {}): GraphNode => ({ id, type: 'idea', action: 'x', inputs: [{ name: 'from', connection: [] }], outputs: [{ name: 'to', connection: [] }], ...patch });
const mapOf = (...nodes: GraphNode[]): GraphDoc => ({ kind: 'map', description: '', nodes });
const OWN: NodeTypeDef = { function: 'A bulb', approach: '', deliverables: '', preconditions: '' };
const show = utils.renderWithTheme;
const node = (id = 'a') => useStore.getState().graphs.m.doc.nodes.find((n) => n.id === id)!;

beforeEach(() => utils.resetAll());
afterEach(() => vi.restoreAllMocks());

describe('links', () => {
  it('parse and check', () => {
    expect(parseLinks(' main#echo, echo  main#echo ')).toEqual(['main#echo', 'echo']);
    expect(linksProblem('main#echo, synth/v1.2')).toBeNull();
    expect(linksProblem('')).toBeNull();
    expect(linksProblem('main#')).toContain('main#');
  });
});

describe('the Inspector of an idea', () => {
  it('sets the status; idea is the absent one', async () => {
    utils.seed({ graphs: { m: mapOf(idea('a')) } });
    show(<NodeInspector graph="m" nodeId="a" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Status' }));
    await user.click(screen.getByRole('option', { name: 'Decision' }));
    expect(node().status).toBe('decision');
    await user.click(screen.getByRole('combobox', { name: 'Status' }));
    await user.click(screen.getByRole('option', { name: 'Idea' }));
    expect('status' in node()).toBe(false);
  });

  it('edits became and opens a link', () => {
    utils.seed({ graphs: { main: { description: '', nodes: [idea('echo')] }, m: mapOf(idea('a')) } });
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    show(<NodeInspector graph="m" nodeId="a" />);
    const field = screen.getByLabelText('Became');
    fireEvent.change(field, { target: { value: 'main#echo, main' } });
    fireEvent.blur(field);
    expect(node().became).toEqual(['main#echo', 'main']);
    fireEvent.click(screen.getByRole('button', { name: 'Open main#echo' }));
    expect(reveal).toHaveBeenCalledWith('main', 'echo');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.blur(field);
    expect('became' in node()).toBe(false);
  });

  it('is an Idea, never the project’s own type of that name', () => {
    utils.seed({ graphs: { m: mapOf(idea('a')) }, nodeTypes: { idea: OWN } });
    show(<NodeInspector graph="m" nodeId="a" />);
    expect(screen.getByTestId('special-badge')).toHaveTextContent('Idea');
    expect(screen.queryByRole('button', { name: 'Open node type idea' })).toBeNull();
    expect(screen.queryByText('What this node type does')).toBeNull();
    expect(screen.queryByText(/unknown type/)).toBeNull();
  });

  it('outside a map the project’s own type has the usual fields', () => {
    utils.seed({ graphs: { m: { description: '', nodes: [idea('a')] } }, nodeTypes: { idea: OWN } });
    show(<NodeInspector graph="m" nodeId="a" />);
    expect(screen.queryByRole('combobox', { name: 'Status' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open node type idea' })).toBeInTheDocument();
  });

  it('a graph input of a map cannot take the name from', () => {
    utils.seed({ graphs: { m: mapOf({ id: 'i', type: 'graph-input', action: '', inputs: [], outputs: [{ name: 'mood', connection: [] }] }) } });
    show(<NodeInspector graph="m" nodeId="i" />);
    expect(within(screen.getByTestId('graph-port-effective')).getByText('mood')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Port name'), { target: { value: 'from' } });
    expect(screen.getByText(/already called “from”/)).toBeInTheDocument();
  });
});

describe('subgraph targets', () => {
  const calls = (graph?: string): GraphNode => ({ id: 's', type: 'subgraph', action: '', inputs: [], outputs: [], ...(graph ? { graph } : {}) });
  it('offers maps to a map, and says when the target is of the other kind', async () => {
    utils.seed({ graphs: { main: { description: '', nodes: [] }, m: mapOf(calls('main')), other: mapOf() } });
    show(<NodeInspector graph="m" nodeId="s" />);
    expect(screen.getByText('A map can only contain other maps.')).toBeInTheDocument();
    expect(screen.queryByTestId('subgraph-mismatch')).toBeNull();
    await userEvent.setup().click(screen.getByRole('combobox', { name: 'Target graph' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['main (not a map)', 'other', 'New graph…']);
  });
});

describe('the Inspector of a map', () => {
  it('has no Compile and no Set as main graph', () => {
    utils.seed({ graphs: { main: { description: '', nodes: [] }, m: mapOf(idea('a')) } });
    show(<GraphInspector graph="m" />);
    expect(screen.getByText(/A map is never compiled/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Compile/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Set as main/ })).toBeNull();
    expect(screen.getByText('from')).toBeInTheDocument();
  });
});
