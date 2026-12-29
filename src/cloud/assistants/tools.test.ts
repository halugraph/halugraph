import { describe, expect, it } from 'vitest';
import { makeRng } from '../../shared/testHelpers';
import type { CloudConfig, ProjectRecord } from '../contracts';
import { fakeWorkspaces } from '../gateway/serverTestKit';
import { profile, testConfig } from '../testing/serviceFakes';
import { contentOf } from './protocol';
import { offeredAgents, pickProject, type ToolContext, type ToolResult } from './tool';
import { ASSISTANT_TOOLS, PAGE_SIZE, projectsPage } from './tools';

const project = (i: number, slug = `project-${i}`): ProjectRecord => ({ id: `id${String(9999 - i).padStart(4, '0')}`, slug, previewId: 'a'.repeat(16), createdAt: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(i / 2))).toISOString() });
const many = (n: number) => Array.from({ length: n }, (_, i) => project(i));
const names = (r: { shown: { name: string }[] } | null) => r!.shown.map((p) => p.name);

/** Every page, one after the other. */
function walk(projects: ProjectRecord[], running: () => Set<string>, search?: string) {
  const pages: { name: string; running: boolean }[][] = [];
  let cursor: string | undefined;
  for (let n = 0; n < 50; n++) {
    const p = projectsPage(projects, (x) => running().has(x.slug), { ...(search === undefined || cursor !== undefined ? {} : { search }), ...(cursor === undefined ? {} : { cursor }) })!;
    pages.push(p.shown);
    expect(p.more === 0).toBe(p.cursor === undefined);
    if (p.cursor === undefined) return pages;
    cursor = p.cursor;
  }
  throw new Error('the pages never end');
}

describe('the list of tools', () => {
  it('is exactly this; nothing here deletes, renames or empties', () => {
    expect(ASSISTANT_TOOLS.map((t) => t.name)).toEqual(['ws_projects', 'ws_status', 'ws_read', 'ws_open', 'ws_send', 'ws_answer']);
    expect(ASSISTANT_TOOLS.filter((t) => t.scope === 'projects:read').map((t) => t.name)).toEqual(['ws_projects', 'ws_status', 'ws_read']);
    // reading is marked as reading; what sets an agent to work says that it may change things (spec §13.19)
    const hints = (t: (typeof ASSISTANT_TOOLS)[number]) => [t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.idempotentHint, t.annotations.openWorldHint];
    expect(Object.fromEntries(ASSISTANT_TOOLS.map((t) => [t.name, hints(t)]))).toEqual({
      ws_projects: [true, false, true, false],
      ws_status: [true, false, true, false],
      ws_read: [true, false, true, false],
      ws_open: [false, false, true, false],
      ws_send: [false, true, false, true],
      ws_answer: [false, true, false, true],
    });
    for (const t of ASSISTANT_TOOLS) {
      expect(`${t.name} ${t.title}`).not.toMatch(/delet|remov|renam|trash|empt|reset|wipe/i);
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect(Object.values(t.annotations).every((v) => typeof v === 'boolean')).toBe(true);
    }
  });
});

describe('pages of projects', () => {
  it('reaches every one of more than 40, 20 at a time, running ones first, then newest first', () => {
    const all = many(47);
    const pages = walk(all, () => new Set(['project-3', 'project-40']));
    expect(pages.map((p) => p.length)).toEqual([20, 20, 7]);
    expect(pages[0].slice(0, 3)).toEqual([{ name: 'project-40', running: true }, { name: 'project-3', running: true }, { name: 'project-46', running: false }]);
    expect(new Set(pages.flat().map((p) => p.name)).size).toBe(47);
    expect(projectsPage(all, () => false)).toMatchObject({ total: 47, more: 27 });
  });

  it('skips none and repeats none while projects start and stop between the pages', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rng = makeRng(seed);
      const all = many(21 + rng.int(60));
      const pick = () => new Set(all.filter(() => rng.next() < 0.1).map((p) => p.slug));
      const got = walk(all, () => pick()).flat().map((p) => p.name);
      expect(got.length, `seed ${seed}`).toBe(all.length);
      expect(new Set(got).size, `seed ${seed}`).toBe(all.length);
    }
  });

  it('more running projects than a page holds are all reached', () => {
    const all = many(50);
    expect(new Set(walk(all, () => new Set(all.map((p) => p.slug))).flat().map((p) => p.name)).size).toBe(50);
  });

  it('a project deleted between two pages does not lose its neighbours', () => {
    const all = many(45);
    const first = projectsPage(all, () => false)!;
    const rest = all.filter((p) => p.slug !== first.shown.at(-1)!.name);
    expect(names(projectsPage(rest, () => false, { cursor: first.cursor! }))[0]).toBe('project-24');
  });

  it('search ignores case, spaces and hyphens, and stays with its pages', () => {
    const all = [...many(45), project(100, 'space-jump'), project(101, 'jumper')];
    for (const s of ['jump', 'JUMP', ' jump ']) expect(names(projectsPage(all, () => false, { search: s }))).toEqual(['jumper', 'space-jump']);
    expect(names(projectsPage(all, () => false, { search: 'Space Jump' }))).toEqual(['space-jump']);
    expect(projectsPage(all, () => false, { search: 'nothing' })).toEqual({ shown: [], total: 0, more: 0 });
    expect(projectsPage(all, () => false, { search: '' })!.total).toBe(47);
    expect(names(projectsPage(all, () => false, { search: '-' }))).toHaveLength(PAGE_SIZE);
    expect(walk(all, () => new Set(), 'project').flat()).toHaveLength(45);
    const { cursor } = projectsPage(all, () => false, { search: 'project' })!;
    expect(projectsPage(all, () => false, { search: 'PROJECT', cursor: cursor! })!.shown).toHaveLength(20);
    expect(projectsPage(all, () => false, { search: 'jump', cursor: cursor! })).toBeNull();
  });

  it('a cursor that is not ours is refused', () => {
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    for (const cursor of ['', 'x', '%', 'e30', enc([]), enc(['', ['a'], ['b']]), enc([1, [], null]), enc(['', [1], null]), enc(['', Array(21).fill('a'), null]), 'A'.repeat(5000)]) expect(projectsPage(many(3), () => false, { cursor }), cursor.slice(0, 20)).toBeNull();
  });
});

describe('which project a name means', () => {
  const user = { projects: Object.fromEntries(['space-jump', 'space-race', 'garden', 'jump'].map((slug, i) => [`i${i}`, project(i, slug)])) };
  const pick = (name: string | undefined, whole = false, u = user) => {
    const r = pickProject(u, name, whole);
    return 'project' in r ? r.project.slug : r.refusal;
  };
  it('ignores case, spaces and punctuation; reading takes a beginning, writing does not', () => {
    for (const n of ['Space Jump', 'spacejump', ' SPACE-JUMP. ']) for (const whole of [true, false]) expect(pick(n, whole)).toBe('space-jump');
    expect(pick('gard')).toBe('garden');
    expect(pick('gard', true)).toEqual({ speech: 'I need the whole name. Do you mean garden?', data: { choices: ['garden'], more: 0 }, isError: true });
    expect(pick('jump', true)).toBe('jump');
  });
  it('names up to five when it is not clear', () => {
    expect(pick('space')).toMatchObject({ isError: true, speech: 'More than one project begins like that. Do you mean space-race or space-jump?' });
    expect(pick('race')).toMatchObject({ speech: 'There is no project with that name. Do you mean space-race?' });
    expect(pick('?')).toMatchObject({ isError: true });
    expect(pick(undefined, true)).toMatchObject({ isError: true, data: { more: 0 } });
    const lots = { projects: Object.fromEntries(many(9).map((p) => [p.id, p])) };
    expect(pick(undefined, true, lots)).toMatchObject({ data: { choices: expect.objectContaining({ length: 5 }), more: 4 }, speech: expect.stringContaining('4 more') });
  });
  it('needs no name with one project; the exact name wins over one that sounds the same', () => {
    expect(pick(undefined, true, { projects: { a: project(1, 'garden') } })).toBe('garden');
    expect(pick(undefined, true, { projects: {} })).toMatchObject({ speech: 'There are no projects yet.' });
    const twins = { projects: { a: project(1, 'ab-c'), b: project(2, 'a-bc') } };
    expect(pick('ab-c', true, twins)).toBe('ab-c');
    expect(pick('abc', true, twins)).toMatchObject({ isError: true });
  });
});

describe('ws_projects', () => {
  const config = testConfig() as CloudConfig;
  const run = (projects: ProjectRecord[], args: Record<string, unknown> = {}, o: { status?: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed'; running?: string[] } = {}) => {
    const w = fakeWorkspaces();
    w.statusOf = o.status ?? 'stopped';
    const real = w.peekProject.bind(w);
    w.peekProject = (id, slug) => (real(id, slug), o.running?.includes(slug) ? ({ host: 'h' } as never) : null);
    const r = ASSISTANT_TOOLS[0].run(args, { user: profile(5, 'ada', 1, projects), deps: { config, workspaces: w } } as unknown as ToolContext) as ToolResult;
    return { r, w, data: r.data as { workspace: string; projects: unknown[]; more: number; cursor?: string; offered_agents: string[] } };
  };

  it('speaks one or two plain sentences and gives the rest as JSON', () => {
    const { r, data } = run([project(1, 'space-jump'), project(2, 'garden')], {}, { status: 'running', running: ['space-jump'] });
    expect(r.speech).toBe('You have 2 projects: space-jump and garden. Running now: space-jump.');
    expect(data).toEqual({ workspace: 'running', projects: [{ name: 'space-jump', running: true }, { name: 'garden', running: false }], more: 0, offered_agents: ['Claude Code', 'Codex', 'OpenCode'] });
    expect(run([project(1, 'garden')]).r.speech).toBe('You have 1 project: garden. Your workspace is asleep.');
    expect(run([]).r.speech).toBe('There are no projects yet. Your workspace is asleep.');
    expect(run([], { search: 'x' }).r.speech).toMatch(/^No project has that in its name\./);
    expect(run(many(47)).r.speech).toBe('You have 47 projects: project-46, project-45, project-44, project-43, project-42 and 42 more. Your workspace is asleep.');
    expect(run(many(47), { search: 'project-4' }).r.speech).toMatch(/^8 projects found: /);
  });

  it('knows the states of a workspace', () => {
    for (const [status, word] of [['stopped', 'asleep'], ['stopping', 'asleep'], ['starting', 'starting'], ['failed', 'failed'], ['running', 'running']] as const) expect(run([], {}, { status }).data.workspace).toBe(word);
  });

  it('pages by cursor; a wrong one and a long search are answered in words', () => {
    const all = many(47);
    const { cursor } = run(all).data;
    const next = run(all, { cursor });
    expect(next.r.speech).toMatch(/^The next projects are project-26, .* and 22 more\.$/);
    expect(next.data.projects).toHaveLength(20);
    for (const args of [{ cursor: 'x' }, { search: 'x'.repeat(101) }]) expect(run(all, args).r).toMatchObject({ isError: true, speech: expect.any(String) });
  });

  it('starts nothing and is no activity', () => {
    const { w } = run(many(3));
    expect(w.calls.every((c) => c.startsWith('peek '))).toBe(true);
    expect(w.activity).toEqual([]);
  });

  it('stays within its size with the longest names', () => {
    const all = Array.from({ length: 60 }, (_, i) => project(i, `${String(i).padStart(2, '0')}${'n'.repeat(38)}`));
    const { r } = run(all, {}, { status: 'running', running: all.slice(0, 20).map((p) => p.slug) });
    const c = contentOf(r) as { content: { text: string }[]; isError?: boolean };
    expect(c.isError).toBeUndefined();
    expect(c.content[0].text.length).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(c.content[1].text)).toBeLessThanOrEqual(6 * 1024);
  });

  it('names only the AIs the site offers', async () => {
    const { harnessAiConfig } = await import('../testing/harness');
    const { HALUGRAPH } = await import('../../shared/brands/halugraph');
    const ai = harnessAiConfig();
    expect(offeredAgents({ ...config, ai })).toEqual(['halugraph AI', 'Claude Code', 'Codex', 'OpenCode']);
    expect(offeredAgents({ ...config, ai, brand: { ...HALUGRAPH, aiName: 'Ada AI', agents: ['claude', 'site'] } })).toEqual(['Claude Code', 'Ada AI']);
    expect(offeredAgents({ ...config, brand: { ...HALUGRAPH, agents: ['claude', 'site'] } })).toEqual(['Claude Code']);
  });
});
