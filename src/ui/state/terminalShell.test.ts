import { act, renderHook } from '@testing-library/react';
import { makeProject, makeServerState } from '../test/fixtures';
import { useStore } from './store';
import {
  DEFAULT_WINDOWS_SHELL,
  TERMINAL_SHELL_KEY,
  currentTerminalShell,
  loadWindowsShell,
  resetTerminalShellForTests,
  useTerminalShell,
  useTerminalShellPref,
} from './terminalShell';

const initial = useStore.getState();

beforeEach(() => {
  useStore.setState(initial, true);
  resetTerminalShellForTests();
});
afterEach(() => vi.restoreAllMocks());

const serve = (patch: Parameters<typeof makeProject>[0]) => useStore.setState({ server: makeServerState({ project: makeProject(patch) }) });

describe('terminal shell preference', () => {
  it('defaults to PowerShell and remembers the choice per browser', () => {
    expect(loadWindowsShell()).toBe(DEFAULT_WINDOWS_SHELL);
    expect(DEFAULT_WINDOWS_SHELL).toBe('powershell');
    useTerminalShellPref.getState().setShell('gitbash');
    expect(JSON.parse(localStorage.getItem(TERMINAL_SHELL_KEY)!)).toEqual({ windows: 'gitbash' });
    expect(loadWindowsShell()).toBe('gitbash');
    useTerminalShellPref.getState().setShell('posix'); // not a Windows choice: ignored
    expect(useTerminalShellPref.getState().windows).toBe('gitbash');
  });

  it.each(['nope', 'null', '[]', '{"windows":"zsh"}', '{"windows":1}', '"cmd"'])('tolerates %j', (raw) => {
    localStorage.setItem(TERMINAL_SHELL_KEY, raw);
    expect(loadWindowsShell()).toBe(DEFAULT_WINDOWS_SHELL);
  });

  it('survives storage errors', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(loadWindowsShell()).toBe(DEFAULT_WINDOWS_SHELL);
    expect(() => useTerminalShellPref.getState().setShell('cmd')).not.toThrow();
    expect(useTerminalShellPref.getState().windows).toBe('cmd');
  });
});

describe('useTerminalShell / currentTerminalShell', () => {
  it('POSIX server: one shell, no choice', () => {
    serve({ platform: 'linux', root: '/home/ada/p' });
    const { result } = renderHook(() => useTerminalShell());
    expect(result.current).toMatchObject({ family: 'posix', shell: 'posix', shells: ['posix'] });
    expect(currentTerminalShell()).toBe('posix');
  });

  it('Windows server: the remembered shell, re-rendered on change', () => {
    serve({ platform: 'win32', root: 'C:\\Users\\Ada\\p' });
    const { result } = renderHook(() => useTerminalShell());
    expect(result.current).toMatchObject({ family: 'windows', shell: 'powershell', shells: ['powershell', 'cmd', 'gitbash'] });
    act(() => result.current.setShell('cmd'));
    expect(result.current.shell).toBe('cmd');
    expect(currentTerminalShell()).toBe('cmd');
  });

  it('an older server without platform: guessed from the root', () => {
    serve({ root: 'D:\\art\\synth' });
    const { result } = renderHook(() => useTerminalShell());
    expect(result.current.family).toBe('windows');
  });
});
