/**
 * *(OpenCode, spec §11.9, §13.11)* The OpenCode guards of the cloud's test servers (the harness, so also
 * `halugraph-cloud dev`, and e2e's gateway): a real `opencode` reached by mistake can neither talk to OpenCode Zen
 * (its free model: the `opencode` provider is disabled) nor update itself or download the models catalogue, and finds
 * no model sign-in of the developer's — which would also tell the launcher a model is set up (spec §11.6), so it would
 * pass the first prompt.
 *
 * The process backend passes the three guards on to workspaces (src/cloud/wsd/local.ts `WORKSPACE_ENV_PASSTHROUGH`),
 * never a sign-in. Pure: no Node API, no DOM (e2e/cloud.ts loads it on the Playwright side).
 */

/** The guards: no update check, no models download, OpenCode Zen off. Sets no model and no provider. */
export const OPENCODE_GUARD_ENV: Readonly<{
  OPENCODE_DISABLE_AUTOUPDATE: string;
  OPENCODE_DISABLE_MODELS_FETCH: string;
  OPENCODE_CONFIG_CONTENT: string;
}> = Object.freeze({
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["opencode"]}',
});

/**
 * A model sign-in (`*_API_KEY`) or any OpenCode setting of the developer's (`OPENCODE_*`: `OPENCODE_AUTH_CONTENT`, a
 * config file or folder, a config of their own) — in any letter case, as a Windows environment may spell it.
 */
function dropped(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.endsWith('_API_KEY') || upper.startsWith('OPENCODE_');
}

/** `env` without a model sign-in or an OpenCode setting of its own, plus `OPENCODE_GUARD_ENV`. `env` is not changed. */
export function withOpencodeGuards(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!dropped(k)) out[k] = v;
  return { ...out, ...OPENCODE_GUARD_ENV };
}
