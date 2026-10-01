import { render } from '@testing-library/react';
import { GhostWires, ghostPath } from './GhostWires';

describe('ghostPath', () => {
  it('leaves output peers to the right when an input is carried', () => {
    expect(ghostPath({ x: 0, y: 0 }, { x: 200, y: 50 }, 'input')).toBe('M 0 0 C 100 0, 100 50, 200 50');
  });
  it('enters input peers from the left when an output is carried', () => {
    expect(ghostPath({ x: 300, y: 10 }, { x: 100, y: 10 }, 'output')).toBe('M 100 10 C 200 10, 200 10, 300 10');
  });
  it('keeps a minimum curvature and rounds', () => {
    expect(ghostPath({ x: 0.123, y: 0 }, { x: 10, y: 0 }, 'input')).toBe('M 0.1 0 C 40.1 0, -30 0, 10 0');
  });
});

describe('GhostWires', () => {
  it('draws one path per peer, a pointer dot and a count', () => {
    const { container, getByText } = render(
      <GhostWires
        peers={[
          { x: 0, y: 0 },
          { x: 0, y: 40 },
        ]}
        pointer={{ x: 100, y: 100 }}
        side="input"
        valid
      />,
    );
    expect(container.querySelectorAll('path')).toHaveLength(2);
    expect(container.querySelector('circle')).not.toBeNull();
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('hlg-ghosts--valid');
    expect(getByText('2 wires')).toBeInTheDocument();
  });
  it('puts the count on the free side of the target port (left of an input, right of an output)', () => {
    const peers = [
      { x: 0, y: 0 },
      { x: 0, y: 40 },
    ];
    const input = render(<GhostWires peers={peers} pointer={{ x: 100, y: 100 }} side="input" valid />);
    const t1 = input.getByText('2 wires');
    expect(Number(t1.getAttribute('x'))).toBeLessThan(100);
    expect(t1.getAttribute('text-anchor')).toBe('end');
    input.unmount();
    const output = render(<GhostWires peers={peers} pointer={{ x: 100, y: 100 }} side="output" valid />);
    const t2 = output.getByText('2 wires');
    expect(Number(t2.getAttribute('x'))).toBeGreaterThan(100);
    expect(t2.getAttribute('text-anchor')).toBe('start');
  });

  it('omits the count for a single wire', () => {
    const { queryByText } = render(<GhostWires peers={[{ x: 0, y: 0 }]} pointer={{ x: 1, y: 1 }} side="output" valid={false} />);
    expect(queryByText(/wires/)).toBeNull();
  });
});
