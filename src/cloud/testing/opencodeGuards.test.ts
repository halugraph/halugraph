/**
 * *(OpenCode, spec §11.9, §13.11)* The OpenCode guards of the cloud's test servers: the three variables, and the
 * environment a test server gets — no model sign-in of the developer's, no OpenCode setting of theirs, the guards.
 */
import { OPENCODE_GUARD_ENV, withOpencodeGuards } from './opencodeGuards';

describe('OPENCODE_GUARD_ENV', () => {
  it('turns off the update check and the models download, and OpenCode Zen (the "opencode" provider)', () => {
    expect(OPENCODE_GUARD_ENV).toEqual({
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["opencode"]}',
    });
    expect(JSON.parse(OPENCODE_GUARD_ENV.OPENCODE_CONFIG_CONTENT)).toEqual({ disabled_providers: ['opencode'] });
    // a guard sets no model and no provider: the launcher's model check (spec §11.6) still sees none
    expect(OPENCODE_GUARD_ENV.OPENCODE_CONFIG_CONTENT).not.toMatch(/"model"|"provider"/);
    expect(Object.isFrozen(OPENCODE_GUARD_ENV)).toBe(true);
  });
});

describe('withOpencodeGuards', () => {
  it('drops every model sign-in and every OpenCode setting of the environment, keeps the rest, and adds the guards', () => {
    const env = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/dev',
      LANG: 'C.UTF-8',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENAI_API_KEY: 'sk-oai',
      OPENROUTER_API_KEY: 'sk-or',
      OPENCODE_AUTH_CONTENT: '{"anthropic":{"type":"api","key":"sk"}}',
      OPENCODE_CONFIG: '/home/dev/oc.json',
      OPENCODE_CONFIG_DIR: '/home/dev/.oc',
      OPENCODE_CONFIG_CONTENT: '{"model":"anthropic/claude"}',
      OPENCODE_DISABLE_AUTOUPDATE: '0',
      HLG_FAKE_OPENCODE_VERSION: '1.18.34',
      HALUGRAPH_AGENT_PATH: '/fake agents',
    };
    expect(withOpencodeGuards(env)).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/dev',
      LANG: 'C.UTF-8',
      HLG_FAKE_OPENCODE_VERSION: '1.18.34',
      HALUGRAPH_AGENT_PATH: '/fake agents',
      ...OPENCODE_GUARD_ENV,
    });
  });

  it('matches the names in any letter case (Windows environments), and never changes its argument', () => {
    const env = { Path: 'C:\\Windows', anthropic_api_key: 'sk', Opencode_Auth_Content: '{}', opencode_config_content: '{"model":"m"}', API_KEY_HELPER: 'kept', KEYS: 'kept' };
    const copy = { ...env };
    expect(withOpencodeGuards(env)).toEqual({ Path: 'C:\\Windows', API_KEY_HELPER: 'kept', KEYS: 'kept', ...OPENCODE_GUARD_ENV });
    expect(env).toEqual(copy);
  });

  it('an empty environment, and one with unset values, get just the guards', () => {
    expect(withOpencodeGuards({})).toEqual(OPENCODE_GUARD_ENV);
    expect(withOpencodeGuards({ GITHUB_API_KEY: undefined, TERM: undefined })).toEqual({ TERM: undefined, ...OPENCODE_GUARD_ENV });
  });
});
