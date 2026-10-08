/**
 * *(plugins, spec §9.1, §11.2)* The Claude Code guards of every e2e and cloud test server: no model sign-in, provider
 * switch or Claude Code setting of the developer's (nor of a Claude Code the tests run in) reaches the server, its
 * terminals or a real `claude` started there by mistake.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { CLAUDE_GUARD_ENV, withAgentGuards, withClaudeGuards } from './claudeGuards';
import { OPENCODE_GUARD_ENV } from './opencodeGuards';

describe('CLAUDE_GUARD_ENV', () => {
  it('turns off the self-update of a real claude reached by mistake; sets no model, key, base URL or plugin switch', () => {
    expect(CLAUDE_GUARD_ENV).toEqual({ DISABLE_AUTOUPDATER: '1' });
    expect(Object.isFrozen(CLAUDE_GUARD_ENV)).toBe(true);
  });
});

describe('withClaudeGuards', () => {
  /** A developer's environment with every kind of variable the guards drop, and some they keep. */
  const developer = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
    // a model sign-in and Anthropic's own settings
    ANTHROPIC_API_KEY: 'sk-ant-real',
    ANTHROPIC_AUTH_TOKEN: 'tok',
    ANTHROPIC_BASE_URL: 'https://gateway.example',
    ANTHROPIC_MODEL: 'claude-x',
    ANTHROPIC_CUSTOM_HEADERS: 'x: y',
    ANTHROPIC_FOUNDRY_API_KEY: 'f',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    // the providers: Bedrock (AWS), Vertex (Google), Foundry
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: '1',
    CLAUDE_CODE_USE_FOUNDRY: '1',
    AWS_PROFILE: 'dev',
    AWS_ACCESS_KEY_ID: 'AKIA',
    AWS_SECRET_ACCESS_KEY: 's',
    AWS_BEARER_TOKEN_BEDROCK: 'b',
    AWS_REGION: 'us-east-1',
    GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/gcp.json',
    GOOGLE_CLOUD_PROJECT: 'p',
    CLOUD_ML_REGION: 'us-east5',
    // Claude Code's own folders and switches, and those of a Claude Code the test run itself is in
    CLAUDE_CONFIG_DIR: '/home/dev/.claude-work',
    CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '0',
    CLAUDE_CODE_PLUGIN_CACHE_DIR: '/home/dev/plugins',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/claude.sock',
    CLAUDE_PID: '4242',
    CLAUDECODE: '1',
    // kept
    HALUGRAPH_AGENT_PATH: '/fake agents',
    HLG_FAKE_CLAUDE_VERSION: '2.1.294',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE: 'not a Claude Code variable',
    MY_ANTHROPIC_NOTE: 'kept: not a prefix',
  };

  it('drops every Anthropic / provider sign-in and every Claude Code setting, keeps the rest, and adds the guards', () => {
    expect(withClaudeGuards(developer)).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/dev',
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color',
      HALUGRAPH_AGENT_PATH: '/fake agents',
      HLG_FAKE_CLAUDE_VERSION: '2.1.294',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE: 'not a Claude Code variable',
      MY_ANTHROPIC_NOTE: 'kept: not a prefix',
      ...CLAUDE_GUARD_ENV,
    });
  });

  it('each dropped variable on its own (one per rule)', () => {
    const dropped = [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
      'AWS_PROFILE',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'CLOUD_ML_REGION',
      'VERTEX_REGION_CLAUDE_4_5_SONNET',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_SYNC_PLUGIN_INSTALL',
      // what a Claude Code running the tests gives its children: a nested claude would refuse to start, or talk to it
      'CLAUDECODE',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_MESSAGING_SOCKET',
      'CLAUDE_CODE_SESSION_ID',
      'CLAUDE_PID',
      'CLAUDE_EFFORT',
    ];
    for (const name of dropped) expect(withClaudeGuards({ PATH: '/bin', [name]: 'x' }), name).toEqual({ PATH: '/bin', ...CLAUDE_GUARD_ENV });
  });

  it('matches the names in any letter case (Windows environments), and never changes its argument', () => {
    const env = { Path: 'C:\\Windows', anthropic_api_key: 'sk', Aws_Profile: 'p', google_cloud_project: 'g', Claude_Config_Dir: 'C:\\c', claudecode: '1', ClaudeCodeNote: 'kept' };
    const copy = { ...env };
    expect(withClaudeGuards(env)).toEqual({ Path: 'C:\\Windows', ClaudeCodeNote: 'kept', ...CLAUDE_GUARD_ENV });
    expect(env).toEqual(copy);
  });

  it('a guard value of the developer\'s own is replaced by the guard', () => {
    expect(withClaudeGuards({ DISABLE_AUTOUPDATER: '0' })).toEqual(CLAUDE_GUARD_ENV);
  });

  it('an empty environment, and one with unset values, get just the guards', () => {
    expect(withClaudeGuards({})).toEqual(CLAUDE_GUARD_ENV);
    expect(withClaudeGuards({ ANTHROPIC_API_KEY: undefined, TERM: undefined })).toEqual({ TERM: undefined, ...CLAUDE_GUARD_ENV });
  });

  it('what a test sets after the guards stays (the e2e servers: worldEnv, then the test\'s own variables)', () => {
    const env = { ...withClaudeGuards(developer), ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000', ANTHROPIC_API_KEY: 'sk-ant-fake' };
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4000');
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-fake');
  });
});

describe('the test servers that run with them', () => {
  const developer = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-real', ANTHROPIC_BASE_URL: 'https://x', CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/s', CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '0', AWS_PROFILE: 'p', OPENCODE_CONFIG: '/c', KEEP: 'kept' };
  const claudeish = (env: Record<string, string | undefined>) => Object.keys(env).filter((k) => /^(ANTHROPIC_|CLAUDE|AWS_)/i.test(k));

  it('e2e/project.ts worldEnv (every e2e project server): the Claude Code and the OpenCode guards', async () => {
    const { worldEnv } = await import('../../../e2e/project');
    const env = worldEnv(path.join(os.tmpdir(), 'w'), developer);
    expect(claudeish(env)).toEqual([]);
    expect(env).toMatchObject({ ...CLAUDE_GUARD_ENV, OPENCODE_DISABLE_AUTOUPDATE: '1', KEEP: 'kept' });
    expect(env.OPENCODE_CONFIG).toBeUndefined();
  });

  it('withAgentGuards: both guards at once (what every test server gets)', () => {
    const env = withAgentGuards(developer);
    expect(claudeish(env)).toEqual([]);
    expect(env).toEqual({ PATH: '/usr/bin', KEEP: 'kept', ...OPENCODE_GUARD_ENV, ...CLAUDE_GUARD_ENV });
  });

  it("src/cloud/testing/harness.ts harnessWsdEnv (the cloud harness's local wsd, whose workspaces inherit an allow list of it): both guards", async () => {
    const { harnessWsdEnv } = await import('./harness');
    expect(harnessWsdEnv(developer)).toEqual(withAgentGuards(developer));
  });

  it('e2e/og-shot.spec.ts starts the screenshot CLI (and so its server) through the guards', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'e2e', 'og-shot.spec.ts'), 'utf8');
    expect(source).toMatch(/const env: NodeJS\.ProcessEnv = withAgentGuards\(\{\s*\.\.\.process\.env,/);
  });

  it("e2e/cloud.ts gatewayEnv (the cloud e2e gateway, whose workspaces inherit only an allow list): the same guards", async () => {
    const { gatewayEnv } = await import('../../../e2e/cloud');
    const env = gatewayEnv({ home: '/w/home', gitconfig: '/w/gitconfig' }, { ...developer, HALUGRAPH_PORT: '1', HALUGRAPH_E2E_LEDGER: '/l', GIT_DIR: '/g', BROWSER: 'b' });
    expect(claudeish(env)).toEqual([]);
    expect(env).toMatchObject({ ...CLAUDE_GUARD_ENV, OPENCODE_DISABLE_AUTOUPDATE: '1', KEEP: 'kept', HOME: '/w/home', GIT_CONFIG_GLOBAL: '/w/gitconfig', GIT_CONFIG_NOSYSTEM: '1', HALUGRAPH_E2E_LEDGER: '/l' });
    for (const k of ['OPENCODE_CONFIG', 'HALUGRAPH_PORT', 'GIT_DIR', 'BROWSER']) expect(env[k], k).toBeUndefined();
  });
});
