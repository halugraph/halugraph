/**
 * OpenCode's permission rules, copied so the template tests can decide what `templates/project/opencode.json` lets
 * OpenCode do without running it (spec §6.5 "What the rules do", §11.10's verdict table): which commands and edits
 * run without a question, which ask, which are refused, and which tools an agent does not get at all.
 *
 * Copied from OpenCode 1.18.34 (https://github.com/anomalyco/opencode, tag v1.18.34; the three files are the same at
 * v1.19.6):
 *   - `wildcardMatch` = `match` of `packages/core/src/util/wildcard.ts` (the matcher the permission module imports),
 *     with the platform an argument instead of `process.platform`;
 *   - `fromConfig` (with `expand`), `merge`, `evaluate` and `disabled` = `packages/opencode/src/permission/index.ts`
 *     (the platform and the home folder are arguments; a whole-config action such as `"permission": "ask"` is
 *     decoded as `{"*": action}` first, as OpenCode's config schema does);
 *   - `CWD_COMMANDS` = the `CWD` set of `packages/opencode/src/tool/shell.ts`.
 * Not a copy: `splitCommands` is a minimal stand-in for shell.ts's tree-sitter scan of a bash command line (`&&`,
 * `||`, `;`, `|`, `&`, newlines outside quotes; it refuses command substitution rather than guess), and
 * `bashVerdict` / `toolVerdict` / `fileRules` put the pieces together the way `Permission.ask` and an agent's merged
 * ruleset do. The opt-in run of `opencode.test.ts` checks these verdicts against the real OpenCode's own rule lists.
 *
 * OpenCode's licence (it covers the copied parts):
 *
 * MIT License
 *
 * Copyright (c) 2025 opencode
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export type Action = 'allow' | 'ask' | 'deny';
/** One rule of a ruleset: a tool (`permission`, itself a pattern), a pattern for its argument, an action. */
export interface Rule {
  permission: string;
  pattern: string;
  action: Action;
}
/** The `permission` value of an OpenCode config: one action, or an action / a pattern table per tool. */
export type PermissionConfig = Action | Readonly<Record<string, Action | Readonly<Record<string, Action>>>>;
/** The parts of an `opencode.json` these rules read. */
export interface OpencodeConfigRules {
  permission?: PermissionConfig;
  agent?: Readonly<Record<string, { permission?: PermissionConfig } | undefined>>;
}
type Platform = NodeJS.Platform;

/** OpenCode's wildcard match: `*` = anything (also `/` and spaces), `?` = one character, `\` = `/`, a trailing ` *` also matches nothing; case-insensitive on win32. */
export function wildcardMatch(input: string, pattern: string, platform: Platform = process.platform): boolean {
  const normalized = input.replace(/\\/g, '/');
  let escaped = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  if (escaped.endsWith(' .*')) escaped = escaped.slice(0, -3) + '( .*)?';
  return new RegExp('^' + escaped + '$', platform === 'win32' ? 'si' : 's').test(normalized);
}

/** `~` / `~/…` / `$HOME…` at the start of a pattern → the home folder (only when one is given). */
function expand(pattern: string, home: string | undefined): string {
  if (home === undefined) return pattern;
  if (pattern.startsWith('~/')) return home + pattern.slice(1);
  if (pattern === '~') return home;
  if (pattern.startsWith('$HOME/')) return home + pattern.slice(5);
  if (pattern.startsWith('$HOME')) return home + pattern.slice(5);
  return pattern;
}

/** A config's `permission` as a ruleset, in the config's key order. */
export function fromConfig(permission: PermissionConfig, home?: string): Rule[] {
  const table = typeof permission === 'string' ? { '*': permission } : permission;
  const ruleset: Rule[] = [];
  for (const [key, value] of Object.entries(table)) {
    if (typeof value === 'string') {
      ruleset.push({ permission: key, action: value, pattern: '*' });
      continue;
    }
    ruleset.push(...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern, home), action })));
  }
  return ruleset;
}

/** Rulesets one after the other (a later rule wins). */
export function merge(...rulesets: readonly (readonly Rule[])[]): Rule[] {
  return rulesets.flat();
}

/** The last rule matching both the tool and the pattern; none → `{action: 'ask', pattern: '*'}`. */
export function evaluate(permission: string, pattern: string, rules: readonly Rule[], approved: readonly Rule[] = [], platform: Platform = process.platform): Rule {
  const all = [...rules, ...approved];
  for (let i = all.length - 1; i >= 0; i--) {
    const rule = all[i];
    if (wildcardMatch(permission, rule.permission, platform) && wildcardMatch(pattern, rule.pattern, platform)) return rule;
  }
  return { action: 'ask', permission, pattern: '*' };
}

/** The tools an agent does not get: the last rule matching the tool's permission is `*` + deny. */
export function disabled(tools: readonly string[], rules: readonly Rule[], platform: Platform = process.platform): Set<string> {
  const edits = ['edit', 'write', 'apply_patch'];
  const reads = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'];
  return new Set(
    tools.filter((tool) => {
      const permission = edits.includes(tool) ? 'edit' : reads.includes(tool) ? 'read' : tool;
      let rule: Rule | undefined;
      for (let i = rules.length - 1; i >= 0 && !rule; i--) if (wildcardMatch(permission, rules[i].permission, platform)) rule = rules[i];
      return rule?.pattern === '*' && rule.action === 'deny';
    }),
  );
}

/** Commands OpenCode's bash tool never asks for (shell.ts `CWD`). */
export const CWD_COMMANDS: ReadonlySet<string> = new Set(['cd', 'chdir', 'popd', 'pushd', 'push-location', 'set-location']);

/**
 * The commands of a bash command line, each with its redirections, without the `cd`-like ones. Splits at `&&`,
 * `||`, `;`, `|`, `&` and newlines outside quotes (a `&` of a redirection such as `2>&1` stays). Throws on what it
 * cannot split like OpenCode does: `$(…)` or backticks outside single quotes, an unterminated quote.
 */
export function splitCommands(line: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  const push = () => {
    const cmd = current.trim();
    current = '';
    if (!cmd) return;
    const first = cmd.split(/\s+/)[0];
    if (!CWD_COMMANDS.has(first)) out.push(cmd);
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      current += c;
      if (c === "'") quote = null;
      continue;
    }
    if (c === '\\' && i + 1 < line.length) {
      current += c + line[++i];
      continue;
    }
    if (c === '`' || (c === '$' && line[i + 1] === '(')) throw new Error(`command substitution is not split here: ${line}`);
    if (quote === '"') {
      current += c;
      if (c === '"') quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      current += c;
      continue;
    }
    const two = line.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      push();
      i++;
      continue;
    }
    if (c === '&' && /[<>]$/.test(current)) {
      current += c; // 2>&1, >&2
      continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '\n') {
      push();
      continue;
    }
    current += c;
  }
  if (quote) throw new Error(`unterminated ${quote} quote: ${line}`);
  push();
  return out;
}

/** What OpenCode does with a bash command line under `rules`: any command denied → deny, any asked → ask, else allow. */
export function bashVerdict(line: string, rules: readonly Rule[], platform: Platform = process.platform): Action {
  let verdict: Action = 'allow';
  for (const cmd of splitCommands(line)) {
    const action = evaluate('bash', cmd, rules, [], platform).action;
    if (action === 'deny') return 'deny';
    if (action === 'ask') verdict = 'ask';
  }
  return verdict;
}

/** A tool as an agent sees it: `hidden` (not in its tool list), else the action for the pattern `*`. */
export function toolVerdict(tool: string, rules: readonly Rule[], platform: Platform = process.platform): Action | 'hidden' {
  if (disabled([tool], rules, platform).size) return 'hidden';
  return evaluate(tool, '*', rules, [], platform).action;
}

/** The rules a config file adds for an agent: its root `permission`, then `agent.<name>.permission` (OpenCode's order). */
export function fileRules(config: OpencodeConfigRules, agent?: string, home?: string): Rule[] {
  const root = config.permission === undefined ? [] : fromConfig(config.permission, home);
  const block = agent === undefined ? undefined : config.agent?.[agent]?.permission;
  return merge(root, block === undefined ? [] : fromConfig(block, home));
}
