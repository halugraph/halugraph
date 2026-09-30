// @ts-expect-error — plain .mjs dev script without type declarations
import { candidates, findPython } from './test-py.mjs';

describe('scripts/test-py.mjs', () => {
  it('tries python3, python, and on Windows py -3; VIBEGRAPH_TEST_PYTHON overrides', () => {
    expect(candidates({}, 'linux')).toEqual([['python3'], ['python']]);
    expect(candidates({}, 'win32')).toEqual([['python3'], ['python'], ['py', '-3']]);
    expect(candidates({ VIBEGRAPH_TEST_PYTHON: 'C:\\Py\\python.exe' }, 'win32')).toEqual([['C:\\Py\\python.exe']]);
  });

  it('skips interpreters whose probe fails (e.g. the Windows Store stub exits 9009)', () => {
    const tried: string[] = [];
    const run = (cmd: string, args: string[]) => {
      tried.push([cmd, ...args.slice(0, -2)].join(' '));
      return { status: cmd === 'py' ? 0 : 9009 };
    };
    expect(findPython({}, 'win32', run)).toEqual(['py', '-3']);
    expect(tried).toEqual(['python3', 'python', 'py -3']);
  });

  it('null when nothing works', () => {
    expect(findPython({}, 'linux', () => ({ status: 1 }))).toBeNull();
  });
});
