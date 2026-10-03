/**
 * The copy of OpenCode's permission matcher (opencodeRules.ts) against the cases of OpenCode's own tests at tag
 * v1.18.34 (`packages/opencode/test/util/wildcard.test.ts`, `packages/opencode/test/permission/next.test.ts`:
 * `fromConfig`, `merge`, `evaluate`, `disabled`), with the platform made an argument (OpenCode reads
 * `process.platform`), plus the minimal command splitter that stands in for OpenCode's tree-sitter scan of a bash
 * command line (`packages/opencode/src/tool/shell.ts`).
 */
import { CWD_COMMANDS, bashVerdict, disabled, evaluate, fileRules, fromConfig, merge, splitCommands, toolVerdict, wildcardMatch, type Rule } from './opencodeRules';

const r = (permission: string, pattern: string, action: Rule['action']): Rule => ({ permission, pattern, action });

describe('wildcardMatch (core/src/util/wildcard.ts)', () => {
  it('handles glob tokens (OpenCode: "match handles glob tokens")', () => {
    expect(wildcardMatch('file1.txt', 'file?.txt')).toBe(true);
    expect(wildcardMatch('file12.txt', 'file?.txt')).toBe(false);
    expect(wildcardMatch('foo+bar', 'foo+bar')).toBe(true);
  });

  it('a trailing " *" matches the command with or without arguments (OpenCode\'s own cases)', () => {
    expect(wildcardMatch('ls', 'ls *')).toBe(true);
    expect(wildcardMatch('ls -la', 'ls *')).toBe(true);
    expect(wildcardMatch('ls foo bar', 'ls *')).toBe(true);
    expect(wildcardMatch('ls', 'ls*')).toBe(true);
    expect(wildcardMatch('lstmeval', 'ls*')).toBe(true);
    expect(wildcardMatch('lstmeval', 'ls *')).toBe(false);
    expect(wildcardMatch('git status', 'git *')).toBe(true);
    expect(wildcardMatch('git', 'git *')).toBe(true);
    expect(wildcardMatch('git commit -m foo', 'git *')).toBe(true);
  });

  it('normalizes slashes for cross-platform globbing (input and pattern, every platform)', () => {
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      expect(wildcardMatch('C:\\Windows\\System32\\*', 'C:/Windows/System32/*', platform)).toBe(true);
      expect(wildcardMatch('C:/Windows/System32/drivers', 'C:\\Windows\\System32\\*', platform)).toBe(true);
    }
  });

  it('ignores letter case on win32 only', () => {
    expect(wildcardMatch('C:\\windows\\system32\\hosts', 'C:/Windows/System32/*', 'win32')).toBe(true);
    expect(wildcardMatch('c:/windows/system32/hosts', 'C:\\Windows\\System32\\*', 'win32')).toBe(true);
    expect(wildcardMatch('/users/test/file', '/Users/test/*', 'linux')).toBe(false);
    expect(wildcardMatch('/users/test/file', '/Users/test/*', 'darwin')).toBe(false);
  });

  it('`*` crosses `/` and spaces; `?` is exactly one character, `/` included', () => {
    expect(wildcardMatch('agents/compiles/x/app/src/input/keys.ts', 'agents/*')).toBe(true);
    expect(wildcardMatch('agents/compiles/x/app/src/input/keys.ts', 'agents/compiles/*/input/*')).toBe(true); // why the template names the id's shape
    expect(wildcardMatch('a b c', 'a*c')).toBe(true);
    expect(wildcardMatch('a/b', 'a?b')).toBe(true);
    expect(wildcardMatch('ab', 'a?b')).toBe(false);
    expect(wildcardMatch('a//b', 'a?b')).toBe(false);
  });

  it('regex characters in a pattern are literal; a newline in the input is matched by `*` (the `s` flag)', () => {
    expect(wildcardMatch('a.b', 'a.b')).toBe(true);
    expect(wildcardMatch('axb', 'a.b')).toBe(false);
    expect(wildcardMatch('(x)|[y]{z}^$', '(x)|[y]{z}^$')).toBe(true);
    expect(wildcardMatch('echo a\nb', 'echo *')).toBe(true);
    expect(wildcardMatch('', '*')).toBe(true);
    expect(wildcardMatch('', '')).toBe(true);
    expect(wildcardMatch('x', '')).toBe(false);
  });
});

describe('fromConfig / merge (permission/index.ts)', () => {
  it('a string value becomes a wildcard rule; an object keeps its insertion order', () => {
    expect(fromConfig({ bash: 'allow' })).toEqual([r('bash', '*', 'allow')]);
    expect(fromConfig({ bash: { '*': 'allow', rm: 'deny' } })).toEqual([r('bash', '*', 'allow'), r('bash', 'rm', 'deny')]);
    expect(fromConfig({ bash: { '*': 'allow', rm: 'deny' }, edit: 'allow', webfetch: 'ask' })).toEqual([r('bash', '*', 'allow'), r('bash', 'rm', 'deny'), r('edit', '*', 'allow'), r('webfetch', '*', 'ask')]);
    expect(fromConfig({})).toEqual([]);
  });

  it('a whole-config action ("permission": "ask") is decoded as {"*": action} first', () => {
    expect(fromConfig('ask')).toEqual([r('*', '*', 'ask')]);
  });

  it('expands ~ and $HOME at the start of a pattern when a home is given, never in the middle', () => {
    const home = '/home/u';
    expect(fromConfig({ external_directory: { '~/projects/*': 'allow' } }, home)).toEqual([r('external_directory', '/home/u/projects/*', 'allow')]);
    expect(fromConfig({ external_directory: { '$HOME/projects/*': 'allow' } }, home)).toEqual([r('external_directory', '/home/u/projects/*', 'allow')]);
    expect(fromConfig({ external_directory: { $HOME: 'allow' } }, home)).toEqual([r('external_directory', '/home/u', 'allow')]);
    expect(fromConfig({ external_directory: { '~': 'allow' } }, home)).toEqual([r('external_directory', '/home/u', 'allow')]);
    expect(fromConfig({ external_directory: { '/some/~/path': 'allow' } }, home)).toEqual([r('external_directory', '/some/~/path', 'allow')]);
    expect(evaluate('external_directory', '/home/u/projects/file.txt', fromConfig({ external_directory: { '~/projects/*': 'allow' } }, home)).action).toBe('allow');
  });

  it('keeps the top-level key order (later keys win), not sorted by specificity', () => {
    const wildcardFirst = fromConfig({ '*': 'deny', bash: 'allow' });
    const specificFirst = fromConfig({ bash: 'allow', '*': 'deny' });
    expect(wildcardFirst.map((x) => x.permission)).toEqual(['*', 'bash']);
    expect(specificFirst.map((x) => x.permission)).toEqual(['bash', '*']);
    expect(evaluate('bash', 'ls', wildcardFirst).action).toBe('allow');
    expect(evaluate('bash', 'ls', specificFirst).action).toBe('deny');
    expect(fromConfig({ bash: 'allow', '*': 'ask', edit: 'deny', 'mcp_*': 'allow' }).map((x) => x.permission)).toEqual(['bash', '*', 'edit', 'mcp_*']);
    const ruleset = fromConfig({ '*': 'ask', bash: 'allow', edit: 'deny' });
    expect(evaluate('bash', 'ls', ruleset).action).toBe('allow');
    expect(evaluate('edit', 'foo.ts', ruleset).action).toBe('deny');
    expect(evaluate('read', 'foo.ts', ruleset).action).toBe('ask');
    const sub = fromConfig({ bash: { '*': 'deny', 'git *': 'allow' } });
    expect(evaluate('bash', 'rm foo', sub).action).toBe('deny');
    expect(evaluate('bash', 'git status', sub).action).toBe('allow');
  });

  it('merge concatenates in order; the config overrides the defaults before it', () => {
    expect(merge([r('bash', '*', 'allow')], [r('bash', '*', 'deny')])).toEqual([r('bash', '*', 'allow'), r('bash', '*', 'deny')]);
    expect(merge([r('bash', '*', 'allow')], [])).toEqual([r('bash', '*', 'allow')]);
    const merged = merge([r('*', '*', 'ask')], [r('bash', '*', 'allow')]);
    expect(evaluate('bash', 'ls', merged).action).toBe('allow');
    expect(evaluate('edit', 'foo.ts', merged).action).toBe('ask');
    expect(evaluate('bash', 'ls', merge([r('bash', '*', 'allow')], [r('bash', '*', 'ask')])).action).toBe('ask');
  });
});

describe('evaluate (permission/index.ts): the last matching rule wins, no match = ask', () => {
  it.each([
    ['exact pattern match', 'bash', 'rm', [r('bash', 'rm', 'deny')], 'deny'],
    ['wildcard pattern match', 'bash', 'rm', [r('bash', '*', 'allow')], 'allow'],
    ['last matching rule wins', 'bash', 'rm', [r('bash', '*', 'allow'), r('bash', 'rm', 'deny')], 'deny'],
    ['last matching rule wins (wildcard after specific)', 'bash', 'rm', [r('bash', 'rm', 'deny'), r('bash', '*', 'allow')], 'allow'],
    ['glob pattern match', 'edit', 'src/foo.ts', [r('edit', 'src/*', 'allow')], 'allow'],
    ['last matching glob wins', 'edit', 'src/components/Button.tsx', [r('edit', 'src/*', 'deny'), r('edit', 'src/components/*', 'allow')], 'allow'],
    ['order matters for specificity', 'edit', 'src/components/Button.tsx', [r('edit', 'src/components/*', 'allow'), r('edit', 'src/*', 'deny')], 'deny'],
    ['unknown permission returns ask', 'unknown_tool', 'anything', [r('bash', '*', 'allow')], 'ask'],
    ['empty ruleset returns ask', 'bash', 'rm', [], 'ask'],
    ['no matching pattern returns ask', 'edit', 'etc/passwd', [r('edit', 'src/*', 'allow')], 'ask'],
    ['multiple matching patterns, last wins', 'edit', 'src/secret.ts', [r('edit', '*', 'ask'), r('edit', 'src/*', 'allow'), r('edit', 'src/secret.ts', 'deny')], 'deny'],
    ['non-matching patterns are skipped', 'edit', 'src/foo.ts', [r('edit', '*', 'ask'), r('edit', 'test/*', 'deny'), r('edit', 'src/*', 'allow')], 'allow'],
    ['exact match at end wins over earlier wildcard', 'bash', '/bin/rm', [r('bash', '*', 'allow'), r('bash', '/bin/rm', 'deny')], 'deny'],
    ['wildcard at end overrides earlier exact match', 'bash', '/bin/rm', [r('bash', '/bin/rm', 'deny'), r('bash', '*', 'allow')], 'allow'],
    ['wildcard permission matches any permission', 'bash', 'rm', [r('*', '*', 'deny')], 'deny'],
    ['wildcard permission with specific pattern', 'bash', 'rm', [r('*', 'rm', 'deny')], 'deny'],
    ['glob permission pattern', 'mcp_server_tool', 'anything', [r('mcp_*', '*', 'allow')], 'allow'],
    ['specific permission and wildcard permission combined', 'bash', 'rm', [r('*', '*', 'deny'), r('bash', '*', 'allow')], 'allow'],
    ['wildcard permission does not match when specific exists', 'edit', 'src/foo.ts', [r('*', '*', 'deny'), r('edit', 'src/*', 'allow')], 'allow'],
    ['multiple matching permission patterns combine rules', 'mcp_dangerous', 'anything', [r('*', '*', 'ask'), r('mcp_*', '*', 'allow'), r('mcp_dangerous', '*', 'deny')], 'deny'],
    ['wildcard permission fallback for unknown tool', 'unknown_tool', 'anything', [r('*', '*', 'ask'), r('bash', '*', 'allow')], 'ask'],
    ['later wildcard permission can override earlier specific permission', 'bash', 'rm', [r('bash', '*', 'allow'), r('*', '*', 'deny')], 'deny'],
  ] as const)('%s', (_name, permission, pattern, rules, action) => {
    expect(evaluate(permission, pattern, [...rules]).action).toBe(action);
  });

  it('merges several rulesets (the approved list after the config)', () => {
    expect(evaluate('bash', 'rm', [r('bash', '*', 'allow')], [r('bash', 'rm', 'deny')]).action).toBe('deny');
  });

  it('returns the matching rule itself, and the default {action: ask, pattern: *} without one', () => {
    const rule = r('edit', 'src/*', 'allow');
    expect(evaluate('edit', 'src/a.ts', [rule])).toBe(rule);
    expect(evaluate('edit', 'b.ts', [rule])).toEqual({ permission: 'edit', pattern: '*', action: 'ask' });
  });

  it('matches the permission key case-insensitively and `\\` as `/` on win32 only', () => {
    expect(evaluate('edit', 'Agents\\Memory.md', [r('edit', 'agents/*', 'allow')], [], 'win32').action).toBe('allow');
    expect(evaluate('edit', 'Agents/Memory.md', [r('edit', 'agents/*', 'allow')], [], 'linux').action).toBe('ask');
    expect(evaluate('edit', 'agents\\memory.md', [r('edit', 'agents/*', 'allow')], [], 'linux').action).toBe('allow');
    expect(evaluate('BASH', 'ls', [r('bash', '*', 'allow')], [], 'win32').action).toBe('allow');
  });
});

describe('disabled (permission/index.ts): a tool is hidden when its last matching rule is `*` + deny', () => {
  it.each([
    ['nothing hidden when all tools are allowed', ['bash', 'edit', 'read'], [r('*', '*', 'allow')], []],
    ['a denied tool is hidden', ['bash', 'edit', 'read'], [r('*', '*', 'allow'), r('bash', '*', 'deny')], ['bash']],
    ['edit / write / apply_patch follow edit', ['edit', 'write', 'apply_patch', 'bash'], [r('*', '*', 'allow'), r('edit', '*', 'deny')], ['edit', 'write', 'apply_patch']],
    ['not when only some patterns are denied', ['bash'], [r('bash', '*', 'allow'), r('bash', 'rm *', 'deny')], []],
    ['not when the action is ask', ['bash', 'edit'], [r('*', '*', 'ask')], []],
    ['not when a specific allow follows a wildcard deny', ['bash'], [r('bash', '*', 'deny'), r('bash', 'echo *', 'allow')], []],
    ['not when a wildcard allow follows a deny', ['bash'], [r('bash', 'rm *', 'deny'), r('bash', '*', 'allow')], []],
    ['several tools', ['bash', 'edit', 'webfetch'], [r('bash', '*', 'deny'), r('edit', '*', 'deny'), r('webfetch', '*', 'deny')], ['bash', 'edit', 'webfetch']],
    ['a wildcard permission denies all tools', ['bash', 'edit', 'read'], [r('*', '*', 'deny')], ['bash', 'edit', 'read']],
    ['a specific allow overrides a wildcard deny', ['bash', 'edit', 'read'], [r('*', '*', 'deny'), r('bash', '*', 'allow')], ['edit', 'read']],
    ['the MCP resource tools follow read', ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource', 'glob'], [r('*', '*', 'allow'), r('read', '*', 'deny')], ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']],
    ['an MCP tool by a `<server>_*` key', ['halugraph_wait_for_event', 'github_issue'], [r('*', '*', 'allow'), r('halugraph_*', '*', 'deny')], ['halugraph_wait_for_event']],
  ] as const)('%s', (_name, tools, rules, hidden) => {
    expect([...disabled([...tools], [...rules])].sort()).toEqual([...hidden].sort());
  });
});

describe('splitCommands: a minimal stand-in for the tree-sitter scan of tool/shell.ts', () => {
  it('splits a line into its commands at && || ; | & and newlines, outside quotes', () => {
    expect(splitCommands('ls')).toEqual(['ls']);
    expect(splitCommands('  ls -la  ')).toEqual(['ls -la']);
    expect(splitCommands('a && b || c; d | e & f\ng')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(splitCommands('echo "a && b; c | d" && echo \'x || y\'')).toEqual(['echo "a && b; c | d"', "echo 'x || y'"]);
    expect(splitCommands('echo "it\'s" | grep "\\"q\\""')).toEqual(['echo "it\'s"', 'grep "\\"q\\""']);
    expect(splitCommands('echo a\\;b')).toEqual(['echo a\\;b']);
    expect(splitCommands('')).toEqual([]);
    expect(splitCommands(' ; && ')).toEqual([]);
  });

  it('keeps redirections with their command (OpenCode\'s pattern is the redirected statement)', () => {
    expect(splitCommands('node x.js > out.txt 2>&1 && cat out.txt')).toEqual(['node x.js > out.txt 2>&1', 'cat out.txt']);
    expect(splitCommands('tools/cmd/halugraph-client graph main --resolved | node -e "1" > a.json')).toEqual(['tools/cmd/halugraph-client graph main --resolved', 'node -e "1" > a.json']);
  });

  it('drops the commands OpenCode never asks for (cd and friends)', () => {
    expect([...CWD_COMMANDS].sort()).toEqual(['cd', 'chdir', 'popd', 'push-location', 'pushd', 'set-location']);
    expect(splitCommands('cd app && npm run build')).toEqual(['npm run build']);
    expect(splitCommands('pushd x; popd')).toEqual([]);
  });

  it('refuses what it cannot split like OpenCode (command substitution, an open quote) instead of guessing', () => {
    for (const bad of ['echo $(rm -rf x)', 'echo `id`', 'echo "unterminated', "echo 'open"]) expect(() => splitCommands(bad), bad).toThrow();
    // inside single quotes nothing is special
    expect(splitCommands("echo '$(x)' '`y`'")).toEqual(["echo '$(x)' '`y`'"]);
  });
});

describe('bashVerdict / toolVerdict / fileRules', () => {
  const rules = fromConfig({ bash: { '*': 'ask', 'ls *': 'allow', 'npm run *': 'allow', 'rm *': 'deny' } });

  it('every command of a line must pass: a deny wins, then an ask, else allow', () => {
    expect(bashVerdict('ls -la', rules)).toBe('allow');
    expect(bashVerdict('ls && npm run build', rules)).toBe('allow');
    expect(bashVerdict('ls && curl x', rules)).toBe('ask');
    expect(bashVerdict('curl x && rm -rf y', rules)).toBe('deny');
    expect(bashVerdict('rm -rf y && curl x', rules)).toBe('deny');
    expect(bashVerdict('cd sub', rules)).toBe('allow'); // no command left to ask for (shell.ts: no patterns → no question)
  });

  it('toolVerdict: hidden, else the action for pattern *', () => {
    const t = fromConfig({ '*': 'deny', read: 'allow', halugraph_x: 'ask' });
    expect(toolVerdict('bash', t)).toBe('hidden');
    expect(toolVerdict('read', t)).toBe('allow');
    expect(toolVerdict('halugraph_x', t)).toBe('ask');
  });

  it('fileRules: the root permission, then the agent block (an absent block adds nothing)', () => {
    const config = { permission: { bash: 'allow' as const }, agent: { plan: { permission: { bash: 'deny' as const } } } };
    expect(fileRules(config)).toEqual([r('bash', '*', 'allow')]);
    expect(fileRules(config, 'plan')).toEqual([r('bash', '*', 'allow'), r('bash', '*', 'deny')]);
    expect(fileRules(config, 'general')).toEqual([r('bash', '*', 'allow')]);
    expect(fileRules({})).toEqual([]);
  });
});
