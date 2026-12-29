/**
 * The audit events the gateway writes are the kebab-case names of spec §13.10, exactly as listed: every `event:`
 * literal in the gateway's sources (and the names it computes) must appear in the spec's list — and so must every
 * event of the identity area (its sources and `IDENTITY_AUDIT_EVENTS`) and every event the host CLI reports through
 * `hostAudit.ts`. (wsd's own lines go to its journal, not to the audit log, so they are not checked here.)
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FeaturedUnpinReason } from '../../shared/cloudApi';
import { IDENTITY_AUDIT_EVENTS } from '../auth/audit';
import { HOST_AUDIT_EVENTS } from '../auth/hostAudit';
import { CALLBACK_KINDS } from '../auth/loginStartAudit';
import { LOGIN_REFUSALS } from '../auth/routes';
import { FEATURED_GRACED_STATES, FEATURED_TAKEDOWN_REASON } from './featuredFile';
import { AI_EVENT_TYPES } from '../ai/protocol';
import { PREVIEW_NOT_OWNER } from './previewHost';
import { REFUSED_AUDIT_REASON } from './workspaces';

const root = path.resolve(__dirname, '..', '..', '..');

function specEvents(): Set<string> {
  const spec = fs.readFileSync(path.join(root, 'docs', 'spec.md'), 'utf8');
  const section = spec.slice(spec.indexOf('### 13.10 Audit log'), spec.indexOf('### 13.11'));
  const start = section.indexOf('* Events (kebab-case names):');
  expect(start).toBeGreaterThan(0);
  const bullet = section.slice(start, section.indexOf('\n* ', start + 1));
  return new Set([...bullet.matchAll(/`([a-z]+(?:-[a-z]+)*)`/g)].map((m) => m[1]));
}

function eventsIn(area: string): Map<string, string[]> {
  const dir = path.join(root, 'src', 'cloud', area);
  const found = new Map<string, string[]>();
  for (const f of fs.readdirSync(dir)) {
    // test files and test-only helpers (serverTestKit.ts, testConfig.ts, testTimers.ts …) write made-up events
    if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'serverTestKit.ts' || /^test[A-Z]/.test(f)) continue;
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of text.matchAll(/event: '([^']*)'/g)) found.set(m[1], [...(found.get(m[1]) ?? []), f]);
  }
  return found;
}

const gatewayEvents = () => eventsIn('gateway');

describe('audit event names (spec §13.10)', () => {
  it('every event the gateway writes is one the spec lists, in kebab-case', () => {
    const listed = specEvents();
    expect(listed.has('request-refused')).toBe(true);
    const written = gatewayEvents();
    // the names computed from a kind (gitRoutes: push / pull; apiRoutes: import / project-created; *(halugraph AI)*
    // aiClient.ts: the broker's event types, spec §13.17)
    for (const computed of ['push', 'pull', 'import', 'project-created', ...AI_EVENT_TYPES]) written.set(computed, [...(written.get(computed) ?? []), '(computed)']);
    expect(written.size).toBeGreaterThan(15);
    const unknown = [...written.entries()].filter(([name]) => !listed.has(name)).map(([name, files]) => `${name} (${files.join(', ')})`);
    expect(unknown).toEqual([]);
    for (const name of written.keys()) expect(name).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
  });

  it('every event of the identity area and of the host CLI is one the spec lists', () => {
    const listed = specEvents();
    const written = eventsIn('auth');
    for (const name of [...IDENTITY_AUDIT_EVENTS, ...HOST_AUDIT_EVENTS]) written.set(name, [...(written.get(name) ?? []), '(list)']);
    expect(written.size).toBeGreaterThan(5);
    const unknown = [...written.entries()].filter(([name]) => !listed.has(name)).map(([name, files]) => `${name} (${files.join(', ')})`);
    expect(unknown).toEqual([]);
  });

  it('every event of the assistants is one the spec lists, and there are six (spec §13.19)', () => {
    const listed = specEvents();
    const written = [...new Set([...eventsIn('assistants').keys()])].sort();
    expect(written).toEqual(['assistant-answered', 'assistant-connected', 'assistant-ended', 'assistant-opened', 'assistant-refused', 'assistant-sent']);
    expect(written.filter((e) => !listed.has(e))).toEqual([]);
  });

  it('the gateway writes the events of its own area', () => {
    const written = gatewayEvents();
    for (const name of [
      'request-refused',
      'workspace-started',
      'workspace-stopped',
      'workspace-refused',
      'workspace-failed',
      'usage-threshold',
      'project-renamed',
      'project-trashed',
      'trash-emptied',
      'preview-rotated',
      'terminal-opened',
      'terminal-closed',
      'target-bound',
      'target-unbound',
      'admin-stop-workspace',
      'admin-end-sessions',
      'volume-created',
      'volume-grown',
      'volume-check-failed',
      // (featured, spec §13.16 Audit)
      'featured-pin',
      'featured-move',
      'featured-unpin',
      'artist-updated',
    ]) {
      expect(written.has(name), name).toBe(true);
    }
  });

  /** Every `FeaturedUnpinReason` (spec §13.16 What unpins a work); the type check below fails when one is missing. */
  const UNPIN_REASONS = ['admin', 'cli', 'unpublished', 'trashed', 'quarantined', 'blocked', 'retired', 'opted-out', 'not-published', 'project-gone', 'access', 'not-allowed', 'login'] as const satisfies readonly FeaturedUnpinReason[];
  const everyReason: Exclude<FeaturedUnpinReason, (typeof UNPIN_REASONS)[number]> extends never ? true : false = true;

  it('every featured-unpin reason is one the spec lists, and the spec lists no other (spec §13.10, §13.16)', () => {
    expect(everyReason).toBe(true);
    const listed = specReasons('featured-unpin');
    expect([...listed].sort()).toEqual([...UNPIN_REASONS].sort());
    // the reasons the store's takedowns, the sweep's graced states and the routes write
    const written = new Set<string>([...Object.values(FEATURED_TAKEDOWN_REASON), 'blocked', 'admin', 'opted-out', 'unpublished', ...FEATURED_GRACED_STATES]);
    expect([...written].filter((r) => !listed.has(r))).toEqual([]);
    // the gateway's literal reasons for it (the admin's unpin, the opt-out)
    const routes = fs.readFileSync(path.join(root, 'src', 'cloud', 'gateway', 'featuredRoutes.ts'), 'utf8');
    expect(routes).toMatch(/event: 'featured-unpin', target: o\.target, reason: 'admin'/);
    expect(routes).toMatch(/unpin\?\.\(user\.id, null, 'opted-out'\)/);
  });

  /** The reasons the spec lists for an event: "`<event>` (<a>, <b>, …)" or "(reason: <a>, …)". */
  function specReasons(event: string): Set<string> {
    const spec = fs.readFileSync(path.join(root, 'docs', 'spec.md'), 'utf8');
    const section = spec.slice(spec.indexOf('### 13.10 Audit log'), spec.indexOf('### 13.11'));
    const m = new RegExp('`' + event + '` \\((?:reason: )?([^)]*)\\)').exec(section);
    expect(m, event).not.toBeNull();
    return new Set(m![1].split(',').map((r) => r.trim()));
  }
  const firstWord = (reason: string) => reason.split(':')[0];

  it('the request-refused reason of preview access, preview-not-owner, is one the spec lists (spec §13.7 Preview access, §13.10)', () => {
    const rule = specReasonRule('request-refused');
    expect(PREVIEW_NOT_OWNER).toBe('preview-not-owner');
    expect(rule.allows(PREVIEW_NOT_OWNER), rule.describe).toBe(true);
    expect(rule.allows('preview-not-the-owner')).toBe(false);
    // the preview service writes it through the gateway's request-refused limiter, with the path only
    const src = fs.readFileSync(path.join(root, 'src', 'cloud', 'gateway', 'previewHost.ts'), 'utf8');
    expect(src).toMatch(/\.refused\(\{[\s\S]{0,300}?reason: PREVIEW_NOT_OWNER \}\)/);
  });

  it('every workspace-refused reason is one the spec lists (its first word; round 4)', () => {
    const listed = specReasons('workspace-refused');
    // wsd's refusals, and admission's `capacity: <why>` / `store: <why>` (workspaces.ts)
    const written = [...Object.values(REFUSED_AUDIT_REASON), 'capacity', 'store'];
    expect(written.filter((r) => !listed.has(firstWord(r)))).toEqual([]);
    expect(REFUSED_AUDIT_REASON.maintenance).toBe('maintenance');
    expect(REFUSED_AUDIT_REASON.busy).not.toBe('maintenance');
  });

  it('every workspace-stopped reason is one the spec lists (the stops of the gateway, the idle loop and the host CLI)', () => {
    const listed = specReasons('workspace-stopped');
    const written = new Set<string>(['idle', 'unattended']);
    for (const area of ['gateway', 'auth']) {
      const dir = path.join(root, 'src', 'cloud', area);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'serverTestKit.ts' || /^test[A-Z]/.test(f)) continue;
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        for (const m of text.matchAll(/\.?\bstop\([^()]*, '([a-z-]+)'\)/g)) written.add(m[1]);
        // the host CLI's records (workspacesCli.ts): finish(ticket, result, '<reason>' | `<reason>: …`)
        for (const m of text.matchAll(/finish\(ticket, '(?:ok|failed)', [`']([a-z-]+)/g)) written.add(m[1]);
      }
    }
    expect(written.size).toBeGreaterThanOrEqual(8);
    expect([...written].filter((r) => !listed.has(r))).toEqual([]);
  });

  /** The text in the parentheses after "`<event>` (" in the Events bullet (nested parentheses kept, one line). */
  function specParenthetical(event: string): string {
    const spec = fs.readFileSync(path.join(root, 'docs', 'spec.md'), 'utf8');
    const section = spec.slice(spec.indexOf('### 13.10 Audit log'), spec.indexOf('### 13.11'));
    const start = section.indexOf('* Events (kebab-case names):');
    const bullet = section.slice(start, section.indexOf('\n* ', start + 1)).replace(/\s+/g, ' ');
    const at = bullet.indexOf('`' + event + '` (');
    expect(at, `spec §13.10 lists "\`${event}\` (…)"`).toBeGreaterThan(-1);
    const open = bullet.indexOf('(', at);
    let depth = 0;
    for (let i = open; i < bullet.length; i++) {
      if (bullet[i] === '(') depth++;
      else if (bullet[i] === ')' && --depth === 0) return bullet.slice(open + 1, i);
    }
    throw new Error(`unbalanced parentheses after ${event}`);
  }

  /**
   * What a reason list allows, whatever its wording: its code spans (`logout: …` is a prefix, an exact text
   * otherwise), its bare kebab-case items (`expired`, also `end-all: …`), and — when it says "code" — the given codes
   * (`<code>: …`). Descriptions (a `— … —` aside, nested parentheses, words that are not one kebab-case item) are
   * skipped.
   */
  function reasonRule(text: string, codes: () => Set<string>): { allows(reason: string): boolean; describe: string } {
    const spans = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
    const ellipsis = /\s*(?:…|\.\.\.)$/;
    const prefixes = spans.filter((t) => ellipsis.test(t)).map((t) => t.replace(ellipsis, ''));
    const exact = new Set(spans.filter((t) => !ellipsis.test(t)));
    let plain = text.replace(/`[^`]*`/g, ',');
    for (let prev = ''; prev !== plain; ) {
      prev = plain;
      plain = plain.replace(/\([^()]*\)/g, ',');
    }
    plain = plain.replace(/—[^—]*—/g, ',').replace(/—.*$/, '');
    const words = plain
      .split(/[,;]/)
      .map((w) => w.trim())
      .filter((w) => /^[a-z]+(?:-[a-z]+)*$/.test(w) && !['or', 'and', 'reason', 'with', 'the', 'a'].includes(w));
    const coded = /\bcodes?\b/.test(text.replace(/`[^`]*`/g, '')) ? codes() : new Set<string>();
    for (const w of words) exact.add(w);
    return {
      describe: `exact ${[...exact].join(' | ')}; prefixes ${prefixes.join(' | ')}; codes ${coded.size}`,
      allows: (r) => exact.has(r) || prefixes.some((p) => r.startsWith(p)) || words.some((w) => r.startsWith(`${w}:`)) || coded.has(firstWord(r)),
    };
  }
  const specReasonRule = (event: string) => reasonRule(specParenthetical(event), appendixCodes);

  /** The codes of spec Appendix A.5 (cloud refusals). */
  function appendixCodes(): Set<string> {
    const spec = fs.readFileSync(path.join(root, 'docs', 'spec.md'), 'utf8');
    const a5 = spec.slice(spec.indexOf('### A.5 Cloud refusals'));
    const table = a5.slice(0, a5.search(/\n#{2,3} /) > 0 ? a5.search(/\n#{2,3} /) : undefined);
    const codes = new Set([...table.matchAll(/^\| `(cloud-[a-z-]+)` \|/gm)].map((m) => m[1]));
    expect(codes.size).toBeGreaterThan(5);
    return codes;
  }

  /** The reasons the sources of `area` write for `event`, a template's `${…}` as `X` (identifiers resolved below). */
  function writtenReasons(event: string): Map<string, string> {
    const found = new Map<string, string>();
    for (const area of ['gateway', 'auth']) {
      const dir = path.join(root, 'src', 'cloud', area);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'serverTestKit.ts' || /^test[A-Z]/.test(f)) continue;
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        const add = (raw: string, how: string, at = 0) => {
          if (/^[A-Za-z_]\w*$/.test(raw)) {
            // an identifier (`reason: why`): the literals the file compares it with before writing — or, when it is
            // a string parameter of the function that writes the line (`auditStranger(c, reason)`), the literal and
            // template arguments of that function's calls
            const literals = [...text.matchAll(new RegExp(`\\b${raw} === '([a-z-]+)'`, 'g'))].map((m) => m[1]);
            const fns = [...text.slice(0, at).matchAll(/function (\w+)\(([^)]*)\)/g)];
            const fn = fns[fns.length - 1];
            const index = fn ? fn[2].split(',').findIndex((p) => new RegExp(`^\\s*${raw}\\s*:\\s*string\\s*$`).test(p)) : -1;
            const args: string[] = [];
            if (fn && index >= 0) {
              const arg = `('[^']*'|\`[^\`]*\`)`;
              const call = new RegExp(`\\b${fn[1]}\\(${'[^,()]+, '.repeat(index)}${arg}[,)]`, 'g');
              for (const m of text.matchAll(call)) args.push(m[1].slice(1, -1).replace(/\$\{[^}]*\}/g, 'X'));
            }
            expect(literals.length + args.length, `${f}: the values of ${raw}`).toBeGreaterThan(0);
            for (const l of literals) found.set(l, `${f} (${how} ${raw})`);
            for (const a of args) found.set(a, `${f} (${how} ${raw}, the calls of ${fn![1]})`);
          } else found.set(raw.slice(1, -1).replace(/\$\{[^}]*\}/g, 'X'), `${f} (${how})`);
        };
        const ev = event.replace(/-/g, '\\-');
        // { event: '<event>', …, reason: <expr> } within the same object (before the next event: or the statement's
        // end), also the shorthand `reason` (an identifier of that name)
        for (const m of text.matchAll(new RegExp(`event: '${ev}'((?:(?!event:|;)[\\s\\S]){0,600}?)\\breason(?:: ('[^']*'|\`[^\`]*\`|[A-Za-z_]\\w*)|(?=\\s*[,}]))`, 'g'))) add(m[2] ?? 'reason', 'literal', m.index);
        // auditEnd(c, '<event>', target, reason)
        for (const m of text.matchAll(new RegExp(`auditEnd\\(c, '${ev}', [^,]+, ('[^']*'|\`[^\`]*\`)\\)`, 'g'))) add(m[1], 'auditEnd');
      }
    }
    return found;
  }

  it('every session-ended reason is one the spec lists (its list parsed, whatever its final wording; round 5)', () => {
    const rule = specReasonRule('session-ended');
    const written = writtenReasons('session-ended');
    // the ends of routes.ts (two logout: …, end-all, expired and cap through onEnded) and of revoke.ts (rebind: …)
    for (const r of ['logout: ended from the session list', 'logout: replaced by a new sign-in at this browser', 'end-all: X session(s)', 'expired', 'cap']) expect(written.has(r), r).toBe(true);
    expect([...written.keys()].some((r) => r.startsWith('rebind: '))).toBe(true);
    const unknown = [...written.entries()].filter(([r]) => !rule.allows(r)).map(([r, where]) => `${r} — ${where}`);
    expect(unknown, rule.describe).toEqual([]);
  });

  it('every login-refused reason starts with a code of Appendix A.5 — or with a prefix the spec lists (round 5)', () => {
    const rule = specReasonRule('login-refused');
    const codes = appendixCodes();
    // every LoginRefusal is a code of Appendix A.5
    expect(LOGIN_REFUSALS.filter((c) => !codes.has(c))).toEqual([]);
    const written = writtenReasons('login-refused');
    // refuseIdentity writes `${code}: ${reason}` for each LoginRefusal it is given
    expect(written.has('X: X')).toBe(true);
    written.delete('X: X');
    for (const c of LOGIN_REFUSALS) written.set(`${c}: X`, 'routes.ts (refuseIdentity)');
    expect([...written.keys()].filter((r) => r.startsWith('cloud-login-state:') || r.startsWith('github:')).length).toBeGreaterThanOrEqual(2);
    // the password sign-in's refusals of strangers go through a helper (`auditStranger(c, reason)`): its calls are read
    expect([...written.keys()].filter((r) => /^cloud-(password-wrong|rate-limited|acl-invalid): /.test(r)).length, JSON.stringify([...written.keys()])).toBeGreaterThanOrEqual(3);
    const unknown = [...written.entries()].filter(([r]) => !rule.allows(r)).map(([r, where]) => `${r} — ${where}`);
    expect(unknown, rule.describe).toEqual([]);
  });

  it('the summaries of strangers\' callbacks keep a login-refused reason the spec lists: their kind first (round 6)', () => {
    const rule = specReasonRule('login-refused');
    const summaries = CALLBACK_KINDS.flatMap((p) => [`${p}aggregated: X more callback(s) from X in the minute from X`, `${p}aggregated: X more callback(s) since X`]);
    expect(summaries.filter((r) => !rule.allows(r))).toEqual([]);
  });

  it('the list parser reads each wording the spec has used (round 4, round 5, nested parentheses)', () => {
    const codes = () => new Set(['cloud-acl-denied', 'cloud-login-state']);
    const written = ['expired', 'cap', 'end-all: X session(s)', 'logout: ended from the session list', 'logout: replaced by a new sign-in at this browser', 'rebind: X'];
    const round4 = reasonRule('expired, revoked, end-all, admin, cap, `logout: replaced by a new sign-in at this browser`, `rebind: …`', codes);
    expect(written.filter((r) => !round4.allows(r))).toEqual(['logout: ended from the session list']);
    const round5 = reasonRule('expired, revoked, end-all, admin, cap, `logout: …` — ended from the session list, or replaced by a new sign-in at this browser — `rebind: …`', codes);
    expect(written.filter((r) => !round5.allows(r))).toEqual([]);
    const nested = reasonRule('expired, revoked, end-all, admin, cap, `logout: …` (a session ended from the list, or replaced by a new sign-in at this browser), `rebind: …`', codes);
    expect(written.filter((r) => !nested.allows(r))).toEqual([]);
    // descriptions never become reasons
    for (const r of ['ended from the session list', 'or replaced by a new sign-in at this browser', 'a session ended from the list']) expect(round5.allows(r) || nested.allows(r), r).toBe(false);
    // "with the code": the codes, and only as `<code>: …`'s first word
    const withCode = reasonRule('with the code', codes);
    expect(['cloud-acl-denied: x', 'cloud-login-state: no login cookie'].every((r) => withCode.allows(r))).toBe(true);
    expect(['github: x', 'cloud-unknown: x', 'with the code'].some((r) => withCode.allows(r))).toBe(false);
    const withGithub = reasonRule('reason `<code>: …` with a code of Appendix A.5, or `github: …` when GitHub answered an error or could not be reached', codes);
    expect(['cloud-acl-denied: x', 'github: access_denied'].every((r) => withGithub.allows(r))).toBe(true);
    expect(['cloud-unknown: x', 'reason', 'or'].some((r) => withGithub.allows(r))).toBe(false);
  });
});
