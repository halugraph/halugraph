/**
 * *(brands, spec §13.18)* The leak test of the page: what the editor and the dashboard say on a site with a brand, with every kind of
 * list of AIs, names neither halugraph nor an AI the site does not offer, but for the reviewed lists below. A whole site in a
 * browser: `e2e/cloud/cloud-brand-leaks.spec.ts`. The strings of the source: `brandWords.test.ts`.
 */
import { cleanup, render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { completeColors } from '../shared/brandColors';
import type { AgentOffer, OfferedAi } from '../shared/offeredAgents';
import type { PageBrand } from '../shared/pageBrand';

const dark = completeColors({ page: '#0c0f13', editor: '#101418', sidebar: '#151a1f', widget: '#1b2127', text: '#e6eaee', textMuted: '#98a2ac', accent: '#5fb58a', onAccent: '#08130d', border: '#2a323a' }).colors;
const block = (agents: AgentOffer): PageBrand => ({
  name: 'Sample Studio',
  site: 'studio.example.org',
  aiName: 'Sample AI',
  wordmark: [{ text: 'Sample Studio', tone: 'plain' }],
  logo: null,
  look: { modes: ['dark'], colors: { dark }, shape: { button: 6, input: 4, card: 8 }, fontFamily: null },
  attribution: true,
  agents,
  texts: {},
});

/** Where the program's own name is right on every site. */
const OWN_NAME = [
  /Runs on halugraph \S+/g,
  /Sample Studio runs on halugraph\. Commands, file names and what this guide says about halugraph on your own computer keep that name\./g,
];
/** The site's own AI runs in OpenCode: said once where it starts, and in its terminal. */
const RUNS_IN = [/runs in OpenCode/g];
const strip = (text: string, res: RegExp[]) => res.reduce((t, re) => t.replace(re, ''), text);
const AI_NAME: Record<Exclude<OfferedAi, 'site'>, RegExp> = { claude: /Claude/, codex: /Codex/, opencode: /OpenCode/ };

function check(what: string, text: string, agents: AgentOffer): void {
  const own = strip(text, OWN_NAME);
  expect(own.match(/.{0,60}\bhalugraph(?![-\w]).{0,40}/)?.[0] ?? '', what).toBe('');
  if (agents === null) return;
  const named = strip(own, RUNS_IN);
  for (const [id, re] of Object.entries(AI_NAME)) if (!agents.includes(id as OfferedAi)) expect(named.match(new RegExp(`.{0,60}${re.source}.{0,40}`))?.[0] ?? '', `${what}: ${id}`).toBe('');
  if (!agents.includes('site')) expect(named, what).not.toContain('Sample AI');
}

async function modules(agents: AgentOffer | 'none') {
  vi.resetModules();
  document.head.innerHTML = agents === 'none' ? '' : '<script type="application/json" id="hlg-brand"></script>';
  if (agents !== 'none') document.getElementById('hlg-brand')!.textContent = JSON.stringify(block(agents));
  const [steps, card, pages, note, transport, about, model, theme, store, usage, guide] = await Promise.all([
    import('./tutorial/steps'),
    import('./components/AgentConnectCard'),
    import('./panels/docs/content'),
    import('./panels/docs/siteGuide'),
    import('./panels/agent/transport'),
    import('../dashboard/AccountCards'),
    import('./launcher/model'),
    import('./theme'),
    import('./state/store'),
    import('./cloud/usage'),
    import('./brand'),
  ]);
  return { steps, card, pages, note, transport, about, model, theme, store, usage, brand: guide };
}
type Modules = Awaited<ReturnType<typeof modules>>;

const HOSTED = { publicUrl: 'https://studio.example.org/bob/p/', basePath: '/bob/p', storageScope: '1.abcdefabcdef', login: 'bob', project: 'p', dashboardUrl: 'https://studio.example.org/bob/', signInUrl: 'x', version: '0.1.0' };
const state = (available: boolean) => ({ server: { project: { root: '/w/p', hosted: HOSTED, terminal: { available }, hlg: { name: 'p' } }, agent: { connected: false }, terminals: [], compiles: [], log: [] }, graphs: {} });

/** Everything these modules say, by place. */
function texts(m: Modules, agents: AgentOffer | 'none'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const available of [true, false])
    for (const paid of [true, false]) {
      m.usage.useCloudMe.setState({ me: paid && (agents === 'none' || agents === null || agents.includes('site')) ? ({ ai: { model: 'gemini-3.8-flash', usedMicroUsd: 1, budgetMicroUsd: 5_000_000, resetsAt: '2026-01-01T00:00:00Z' } } as never) : null });
      const s = state(available) as never;
      for (const step of m.steps.TUTORIAL_STEPS) {
        const body = typeof step.body === 'function' ? step.body(s, { graph: 'tutorial' } as never) : step.body;
        out[`tutorial ${step.id} ${available} ${paid}`] = [step.title, body, step.hint, step.doneText].filter((x) => typeof x === 'string').join('\n');
      }
    }
  const draw = (node: React.ReactNode) => {
    const { container } = render(<ThemeProvider theme={m.theme.createAppTheme('dark')}>{node}</ThemeProvider>);
    const text = [container.textContent, ...[...container.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label'))].join('\n');
    cleanup();
    return text;
  };
  m.store.useStore.setState(state(true) as never);
  out['connect card'] = draw(<m.card.AgentConnectCard />);
  out['about your data'] = draw(<m.about.AboutCard host="studio.example.org" />) + draw(<m.about.AboutCard host="studio.example.org" github={false} />);
  out['AI card'] = agents === 'none' || agents === null || agents.includes('site') ? [m.about.AI_CARD_TEXT.about('gemini-3.8-flash', 'studio.example.org'), m.about.AI_CARD_TEXT.about(['gemini-helium', 'gemini-4-carbon'], 'studio.example.org'), m.about.AI_CARD_TEXT.about('gemini-3.8-flash', 'studio.example.org', true), m.about.AI_CARD_TEXT.local({ name: 'Test 35B', state: 'off' }, 'studio.example.org')].join('\n') : '';
  out.transport = m.transport.transportExplanation('mcp') + m.transport.transportExplanation('cli');
  if (agents === 'none' || agents === null || agents.includes('site'))
    out['site AI'] = [m.model.HALUGRAPH_AI_NOTE('studio.example.org', 'gemini-3.8-flash', 5_000_000), m.model.HALUGRAPH_AI_NOTE('studio.example.org', 'gemini-4-carbon', 5_000_000, 'yours'), m.model.HALUGRAPH_AI_NOTE('studio.example.org', 'gemini-4-carbon', 5_000_000, 'yours', 'Test 35B'), m.model.HALUGRAPH_AI_LOCAL_NOTE('studio.example.org', 'Test 35B'), m.model.AI_MODELS_CAPTION, m.model.AI_MODELS_LOCAL_CAPTION, m.model.AI_LOCAL_CAPTION, m.model.AI_LOCAL_GONE, m.model.halugraphAiLocalStatusLabel('Test 35B'), m.model.HALUGRAPH_AI_MODELS_RESTART, m.model.HALUGRAPH_AI_STATUS_LABEL, m.model.AI_STOPPED_TITLE, m.model.HALUGRAPH_AI_RESTART_HINT, m.model.HALUGRAPH_AI_NOT_OFFERED].join('\n');
  return out;
}

const LISTS: [string, OfferedAi[] | null][] = [
  ['no list', null],
  ['the full list', ['site', 'claude', 'codex', 'opencode']],
  ['its own AI and Claude Code', ['site', 'claude']],
  ['Claude Code alone', ['claude']],
  ['Codex and OpenCode', ['codex', 'opencode']],
  ['its own AI alone', ['site']],
];

describe.each(LISTS)('a site with %s', (_name, agents) => {
  let m: Modules;
  beforeAll(async () => {
    m = await modules(agents);
  });

  it('the tour, the connect card, the notes and the dashboard name only what is there', () => {
    const all = texts(m, agents);
    // about any agent a user may start by hand: the folders its sign-in is in
    for (const [what, text] of Object.entries(all)) check(what, text.replace(/~\/\.(claude|codex|local\/share\/opencode)/g, ''), agents);
  });

  it('nothing of the connect card is left where no agent is started by hand', () => {
    expect(texts(m, agents)['connect card'].trim() === '').toBe(agents !== null && !agents.some((a) => a !== 'site'));
  });

  it('the guide: only code, the sections about one’s own computer and the note above keep the name', () => {
    const { DOC_PAGES } = m.pages;
    expect(DOC_PAGES.find((p) => p.id === 'cloud')!.title).toBe('studio.example.org');
    for (const page of DOC_PAGES) {
      const lines = page.markdown.split('\n');
      const own = m.note.OWN_COMPUTER[page.id] ?? [];
      for (const [i, h] of page.headings.entries()) if (own.includes(h.id)) {
        const end = page.headings.slice(i + 1).find((x) => x.depth <= h.depth)?.line ?? lines.length + 1;
        for (let l = h.line - 1; l < end - 1; l++) lines[l] = '';
      }
      const prose = lines.join('\n').replace(/^\s{0,3}(`{3,})[\s\S]*?^\s{0,3}\1\s*$/gm, '').replace(/(`+)[\s\S]*?[^`]\1(?!`)/g, '').replace(/\]\([^)]*\)/g, ']');
      // what is drawn is read like prose; commands and the files of a project keep the name
      const drawn = [...lines.join('\n').matchAll(/^\s{0,3}(`{3,})[\s\S]*?^\s{0,3}\1\s*$/gm)].map((d) => d[0]).filter((d) => /[┌└]/.test(d)).join('\n').replace(/halugraph-client/g, '');
      check(`the drawings of ${page.id}.md`, drawn, null);
      if (agents !== null && !agents.includes('claude')) expect(drawn, page.id).not.toMatch(/claude/i);
      check(`docs/user/${page.id}.md`, prose.replace(/\binstall(ing)? halugraph\b/gi, ''), null);
      expect(page.markdown.match(/.{0,50}(?:(?:https:\/\/|<id>\.)halugraph(?:-preview)?\.com(?!\/_\/download|\/install)|halugraph\.cc).{0,20}/)?.[0] ?? '', page.id).toBe('');
      if (agents !== null && !agents.includes('site')) expect(prose, page.id).not.toContain('Sample AI');
      if (agents !== null && agents.length < 3) expect(prose, page.id).not.toMatch(/Claude\s+Code(\*\*)?,\s+(\*\*)?Codex(\*\*)?,?\s+(or|and)\s+(\*\*)?OpenCode/);
    }
    const said = (id: string) => DOC_PAGES.find((p) => p.id === id)!.markdown.replace(/\s+/g, ' ');
    const none = (text: string, re: RegExp) => expect(text.match(new RegExp(`.{0,60}(?:${re.source}).{0,40}`))?.[0] ?? '').toBe('');
    const everything = DOC_PAGES.map((p) => said(p.id)).join('\n');
    // the site is hosted: nothing of it runs on the reader's computer, and what its front page has is not known here
    none(everything, /Sample Studio('s terminals)? runs? on your( own)? computer|Sample Studio (on|for) your own computer|Sample Studio[^.]{0,20} listens on/);
    none(said('cloud'), /Download for Windows|screenshot of the editor|shows a picture of the editor|\$5\.00/);
    expect(said('faq')).toContain('the person who runs the site can read them');
    none(said('getting-started'), /--version`, `codex|Not installed yet|start Sample Studio with/);
    if (agents === null) return;
    // what the card and its buttons are really called
    const buttons = [...everything.matchAll(/\*\*Start (Claude Code|Codex|OpenCode|Sample AI)\*\*/g)].map((x) => x[1]);
    const rows = agents.filter((a) => a !== 'site' || !agents.includes('opencode')).map((a) => ({ site: 'Sample AI', claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' })[a]);
    expect(rows.filter((r) => !buttons.includes(r))).toEqual([]);
    expect(said('getting-started')).toContain(`Press **Start ${rows[0]}**`);
    none(everything, /All three|installing them|It offers four|(Sample AI|Claude Code) (reach|find in) |install (the )?Sample AI|Sample AI, Sample AI/);
    if (agents.length === 1) none(everything, /## (Sample AI|Claude Code)\?/);
    if (agents.includes('site') && agents.length === 1) {
      const start = said('getting-started').match(/## Connect the agent.*?(?=## Your first patch)/)![0] + said('terminal-and-agents').match(/## Start the agent.*?(?=## Safety)/)![0] + said('faq').replace(/## Does it work on Windows\?.*?(?=## )/, '');
      none(start, /Claude|Codex|trust(ed)? the( project)? folder|\/connect|a second terminal \(|with your own account|\*\*Manual instructions\*\*/);
      none(said('cloud'), /own AI/);
    }
    expect(m.note.guideNote(m.brand.BRAND.names, agents)).toContain('Sample Studio runs on halugraph.');
  });
});

it('the guide keeps its anchors, so that links into it arrive', async () => {
  const own = (await modules('none')).pages.DOC_PAGES;
  const branded = (await modules(['claude'])).pages.DOC_PAGES;
  expect(branded.map((p) => [p.id, p.headings.map((h) => h.id)])).toEqual(own.map((p) => [p.id, p.headings.map((h) => h.id)]));
  for (const p of branded) for (const h of p.headings) expect(p.markdown.split('\n')[h.line - 1]).toMatch(/^#/);
});
it('every section about one’s own computer is there', async () => {
  const { pages, note } = await modules('none');
  for (const [page, ids] of Object.entries(note.OWN_COMPUTER)) {
    const there = pages.DOC_PAGES.find((p) => p.id === page)!.headings.map((h) => h.id);
    expect(ids.filter((id) => !there.includes(id)), page).toEqual([]);
  }
});
it.each(LISTS)('%s: every passage that is replaced is still in the guide, once the ones before it are', async (_name, agents) => {
  const { DOC_PAGES } = (await modules('none')).pages;
  const { editsFor } = await import('./panels/docs/siteGuideEdits');
  const { PICTURES } = await import('./panels/docs/siteGuide');
  for (const [id, edits] of Object.entries(PICTURES)) for (const [re] of edits) expect(DOC_PAGES.find((p) => p.id === id)!.markdown, String(re)).toMatch(re);
  const texts = new Map(DOC_PAGES.map((p) => [p.id, p.markdown]));
  for (const table of editsFor(agents))
    for (const [id, edits] of Object.entries(table))
      for (const [re, by] of edits) {
        const text = texts.get(id)!;
        expect(re.test(text), `${id}: ${re}`).toBe(true);
        texts.set(id, typeof by === 'string' ? text.replace(re, by) : text.replace(re, () => by(agents)));
      }
});
it('without a brand the guide is the file as it is, without a note', async () => {
  const { pages, note, brand } = await modules('none');
  expect(pages.DOC_PAGES.find((p) => p.id === 'cloud')!.title).toBe('halugraph.com');
  expect(note.guideNote(brand.BRAND.names, brand.BRAND.agents)).toBeNull();
});
