/**
 * *(Publishing, spec §13.13 "UI: the hosted project page")* The Publish store and flows: who sees the button and why it
 * is off, the builds the dialog offers, publish → poll → toast, unpublish, the default switch and the preview-link
 * rotation. The gateway is a fake `CloudClient`; the page sits at `/skmp/neon-synth/`.
 */
import type { CloudMeResponse, CloudOperation, CloudProject, CloudPublishInfo, CloudSite } from '../../shared/cloudApi';
import { newestSucceeded } from '../../shared/compileIds';
import { FEATURED_TEXT } from '../../shared/featured';
import type { CompileRecord } from '../../shared/types';
import { ApiRequestError } from '../api/client';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { T0, makeCloudMe, makeCompile, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import type { CloudClient } from './client';
import {
  PUBLISH_POLL_MS,
  PUBLISH_TEXT,
  PUBLISH_TIMEOUT_MS,
  closePublishDialog,
  currentPublishView,
  openPublishDialog,
  publishProject,
  publishViewOf,
  publishableBuilds,
  resetPublishForTests,
  rotatePreviewLink,
  setDefaultSite,
  unpublishSite,
  usePublish,
} from './publish';
import { SESSION_END_TEXT, reportSessionEnd, resetCloudSessionForTests, useCloudSession } from './session';
import { resetCloudMeForTests, useCloudMe } from './usage';

const initial = useStore.getState();
const PID = '0123456789ab';
const SITE_URL = 'https://skmp.halugraph.cc/';
const URL_ = 'https://skmp.halugraph.cc/neon-synth/';
const B1 = '20260928-110000';
const B2 = '20260928-120000';
const B3 = '20260928-130000';

const site = (patch: Partial<CloudSite> = {}): CloudSite => ({
  projectId: PID,
  slug: 'neon-synth',
  url: URL_,
  compile: B2,
  publishedAt: T0,
  bytes: 2 * 2 ** 20,
  files: 12,
  isDefault: false,
  ...patch,
});
const publishInfo = (patch: Partial<CloudPublishInfo> = {}): CloudPublishInfo => ({
  domain: 'halugraph.cc',
  siteUrl: SITE_URL,
  maxSites: 10,
  maxSiteBytes: 100 * 2 ** 20,
  maxSiteFiles: 5000,
  usedBytes: 0,
  sites: [],
  ...patch,
});
const cloudProject = (patch: Partial<CloudProject> = {}): CloudProject => ({
  id: PID,
  slug: 'neon-synth',
  createdAt: T0,
  url: 'https://halugraph.com/skmp/neon-synth/',
  previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/',
  running: true,
  ...patch,
});
const meWith = (publish: CloudPublishInfo | undefined, projects: CloudProject[] = [cloudProject()]): CloudMeResponse => makeCloudMe({ publish, projects });

const op = (patch: Partial<CloudOperation> = {}): CloudOperation => ({ id: 'op1', kind: 'publish', state: 'running', startedAt: T0, ...patch });

/** A fake gateway: `ops` are the poll answers in order (the last one repeats). */
function client(ops: Array<CloudOperation | Error> = [op({ state: 'done', site: site() })], start: () => Promise<unknown> = async () => ({ operation: op() })) {
  return {
    me: vi.fn(async () => useCloudMe.getState().me),
    restartWorkspace: vi.fn(),
    previewHandoff: vi.fn(),
    publish: vi.fn(start),
    operation: vi.fn(async () => {
      const next = ops.length > 1 ? ops.shift()! : ops[0];
      if (next instanceof Error) throw next;
      return { operation: next };
    }),
    unpublishSite: vi.fn(async () => ({ publish: publishInfo({ sites: [] }) })),
    setDefaultSite: vi.fn(async (id: string | null) => ({ publish: publishInfo({ defaultProjectId: id ?? undefined, sites: [site({ isDefault: id !== null })] }) })),
    rotatePreview: vi.fn(async () => ({ project: cloudProject() })),
  } as unknown as CloudClient & Record<'me' | 'publish' | 'operation' | 'unpublishSite' | 'setDefaultSite' | 'rotatePreview', ReturnType<typeof vi.fn>>;
}

const sleep = () => Promise.resolve();

/** The hosted project page of skmp/neon-synth with these compiles; `me` from the gateway. */
function onPage(me: CloudMeResponse | null = meWith(publishInfo()), compiles: CompileRecord[] = []) {
  window.history.replaceState(null, '', '/skmp/neon-synth/');
  useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ login: 'skmp', project: 'neon-synth' }) }), compiles }) });
  useCloudMe.setState({ me, error: null });
}

const succeeded = (id: string, finishedAt: string) => makeCompile(id, { state: 'succeeded', finishedAt });

async function answer(action: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
  const d = useUi.getState().localDialogs[0];
  useUi.getState().resolveLocalDialog(d.id, { action });
  return d;
}

beforeEach(() => {
  useStore.setState(initial, true);
  resetUiForTests();
  resetCloudSessionForTests();
  resetCloudMeForTests();
  resetPublishForTests();
});
afterEach(() => window.history.replaceState(null, '', '/'));

describe('the view: who sees Publish, and why it is off', () => {
  const page = { login: 'skmp', slug: 'neon-synth' };

  it('is null without a hosted page, without me, without me.publish (whatever HostedInfo claims), off a project page', () => {
    expect(publishViewOf(meWith(publishInfo()), false, page, null, null)).toBeNull();
    expect(publishViewOf(null, true, page, null, null)).toBeNull();
    expect(publishViewOf(meWith(undefined), true, page, null, null)).toBeNull();
    expect(publishViewOf(meWith(publishInfo()), true, null, null, null)).toBeNull();
    // HostedInfo.publishUrl never decides availability (spec §13.13): only me.publish does
    onPage(meWith(undefined));
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted({ publishUrl: URL_ }) }) }) });
    expect(currentPublishView()).toBeNull();
  });

  it('not published: the would-be address under the user host, nothing in the way', () => {
    const v = publishViewOf(meWith(publishInfo()), true, page, null, null)!;
    expect(v).toMatchObject({ slug: 'neon-synth', login: 'skmp', siteUrl: SITE_URL, host: 'https://skmp.halugraph.cc', address: URL_, site: null, blocker: null, running: false });
    expect(v.tooltip).toBe(`Publish a build of this project at ${URL_}`);
  });

  it('published: the site of this project (by project id), its URL and build in the tooltip', () => {
    const v = publishViewOf(meWith(publishInfo({ sites: [site()] })), true, page, null, null)!;
    expect(v.site).toEqual(site());
    expect(v.tooltip).toBe(`Published at ${URL_} (build ${B2}) — republish, change or unpublish`);
  });

  it("an orphan with this slug (another project id) is not this project's site", () => {
    const orphan = site({ projectId: 'ba9876543210', url: undefined, notServed: 'project-gone' });
    const v = publishViewOf(meWith(publishInfo({ sites: [orphan] })), true, page, null, null)!;
    expect(v.site).toBeNull();
  });

  it('the project id comes from me.projects (a rename keeps the site); a project missing there falls back to a served site of the slug', () => {
    const renamed = site({ slug: 'neon-synth' });
    expect(publishViewOf(meWith(publishInfo({ sites: [renamed] }), [cloudProject({ id: PID })]), true, page, null, null)!.site).toEqual(renamed);
    expect(publishViewOf(meWith(publishInfo({ sites: [renamed] }), []), true, page, null, null)!.site).toEqual(renamed);
    expect(publishViewOf(meWith(publishInfo({ sites: [{ ...renamed, notServed: 'project-gone' }] }), []), true, page, null, null)!.site).toBeNull();
  });

  it('off with the reason: the session ended, each problem, a publish of this project running', () => {
    const ended = publishViewOf(meWith(publishInfo()), true, page, 'signed-out', null)!;
    expect(ended.blocker).toBe(SESSION_END_TEXT['signed-out'].title);
    expect(ended.tooltip).toBe(SESSION_END_TEXT['signed-out'].title);
    const login = "You can't publish: your login “sk_mp” can't be a web address on halugraph.cc — it contains “_”, which a web address cannot hold.";
    for (const problem of [
      { code: 'login' as const, text: login },
      { code: 'not-allowed' as const, text: "Publishing isn't turned on for your account — ask the administrator." },
      { code: 'blocked' as const, text: 'The administrator turned publishing off for your account. Your published sites are offline.' },
    ]) {
      const v = publishViewOf(meWith(publishInfo({ problem, siteUrl: problem.code === 'login' ? undefined : SITE_URL })), true, page, null, null)!;
      expect(v, problem.code).not.toBeNull();
      expect(v.blocker).toBe(problem.text);
      expect(v.tooltip).toBe(problem.text);
    }
    const running = publishViewOf(meWith(publishInfo()), true, page, null, { slug: 'neon-synth', opId: 'o', progress: null })!;
    expect(running).toMatchObject({ running: true, blocker: 'Publishing…', tooltip: 'Publishing…' });
  });

  it('a user host missing without a problem (a malformed answer) hides Publish', () => {
    expect(publishViewOf(meWith(publishInfo({ siteUrl: undefined })), true, page, null, null)).toBeNull();
  });
});

describe('publishableBuilds', () => {
  it('only succeeded builds with a compile id, newest first by finish time then id — the first is newestSucceeded', () => {
    const list = [
      succeeded(B1, '2026-09-28T11:05:00Z'),
      makeCompile(B3, { state: 'failed', finishedAt: '2026-09-28T13:05:00Z' }),
      succeeded(B2, '2026-09-28T12:05:00Z'),
      succeeded('20260928-120000-2', '2026-09-28T12:05:00Z'),
      makeCompile('20260928-140000', { state: 'running' }),
      succeeded('../evil', '2026-09-29T00:00:00Z'),
    ];
    const ids = publishableBuilds(list).map((c) => c.id);
    expect(ids).toEqual(['20260928-120000-2', B2, B1]);
    expect(ids[0]).toBe(newestSucceeded(list));
    expect(publishableBuilds([])).toEqual([]);
  });
});

describe('the dialog', () => {
  it('opens with the newest build chosen, the switch off and no old failure', () => {
    onPage(meWith(publishInfo()), [succeeded(B1, '2026-09-28T11:05:00Z'), succeeded(B2, '2026-09-28T12:05:00Z')]);
    usePublish.setState({ failure: { code: 'failed', message: 'old' }, makeDefault: true });
    openPublishDialog();
    expect(usePublish.getState()).toMatchObject({ open: true, build: B2, makeDefault: false, failure: null });
    closePublishDialog();
    expect(usePublish.getState().open).toBe(false);
  });

  it('after the session ended it does not open; the session dialog shows again', () => {
    onPage();
    reportSessionEnd('signed-out');
    useCloudSession.setState({ dialogHidden: true });
    openPublishDialog();
    expect(usePublish.getState().open).toBe(false);
    expect(useCloudSession.getState().dialogHidden).toBe(false);
  });

  it('does not open while Publish is off (a problem)', () => {
    onPage(meWith(publishInfo({ problem: { code: 'not-allowed', text: 'x' } })));
    openPublishDialog();
    expect(usePublish.getState().open).toBe(false);
  });
});

describe('publishProject: publish → poll → toast (spec §13.13 Publishing)', () => {
  it('sends the compile id it was given (never "latest") and the switch, shows progress, then the success toast; refreshes me', async () => {
    onPage();
    const c = client([op({ progress: 'Starting your workspace…' }), op({ progress: 'Copying files: 3 of 12 (1 of 2 MB)…' }), op({ state: 'done', site: site() })]);
    const progress: (string | null)[] = [];
    const off = usePublish.subscribe((s) => progress.push(s.running?.progress ?? null));
    await publishProject(B2, true, { client: c, sleep });
    off();
    expect(c.publish).toHaveBeenCalledWith('neon-synth', { compile: B2, makeDefault: true });
    expect(progress).toContain('Copying files: 3 of 12 (1 of 2 MB)…');
    expect(usePublish.getState().running).toBeNull();
    expect(usePublish.getState().failure).toBeNull();
    const t = useUi.getState().toasts.at(-1)!;
    expect(t).toMatchObject({ level: 'success', title: 'Publish', message: `Published neon-synth at ${URL_}` });
    expect(t.progress).toBeFalsy();
    expect(t.actions?.map((a) => a.label)).toEqual(['Open', 'Copy link']);
    expect(c.me).toHaveBeenCalled();
  });

  it('the toast says "Publishing <slug>…" while it runs, with the progress', async () => {
    onPage();
    const seen: { message?: string; progress?: boolean }[] = [];
    const c = client([op({ progress: 'Finding the build…' }), op({ state: 'done', site: site() })]);
    await publishProject(B2, false, {
      client: c,
      sleep: async () => {
        const t = useUi.getState().toasts.at(-1);
        seen.push({ message: t?.message, progress: t?.progress });
      },
    });
    expect(seen[0]).toEqual({ message: PUBLISH_TEXT.progressToast('neon-synth'), progress: true });
    expect(seen[1]).toEqual({ message: `${PUBLISH_TEXT.progressToast('neon-synth')}\nFinding the build…`, progress: true });
    expect(PUBLISH_TEXT.progressToast('neon-synth')).toBe('Publishing neon-synth…');
  });

  it('Open opens the site in a new tab without an opener; an unsafe URL never opens; Copy link copies', async () => {
    onPage();
    const open = vi.fn();
    const copy = vi.fn(async () => true);
    await publishProject(B2, false, { client: client([op({ state: 'done', site: site() })]), sleep, open, copy });
    const t = useUi.getState().toasts.at(-1)!;
    t.actions!.find((a) => a.label === 'Open')!.run();
    expect(open).toHaveBeenCalledWith(URL_);
    t.actions!.find((a) => a.label === 'Copy link')!.run();
    expect(copy).toHaveBeenCalledWith(URL_);
    await vi.waitFor(() => expect(useUi.getState().toasts.at(-1)?.message).toBe('Link copied'));
    resetUiForTests();
    await publishProject(B2, false, { client: client([op({ state: 'done', site: site({ url: 'javascript:alert(1)' }) })]), sleep, open, copy });
    const bad = useUi.getState().toasts.at(-1)!;
    expect(bad.level).toBe('success');
    expect(bad.actions?.some((a) => a.label === 'Open') ?? false).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('never sends "latest" or anything that is not a compile id', async () => {
    onPage();
    const c = client();
    await publishProject('latest', false, { client: c, sleep });
    await publishProject('../x', false, { client: c, sleep });
    expect(c.publish).not.toHaveBeenCalled();
  });

  it('a failed operation: message and hint in the store (the dialog) and the toast', async () => {
    onPage();
    const c = client([op({ state: 'failed', error: { code: 'too-large', message: 'the build is 131 MB (the most is 100 MB)', hint: 'Leave large media out of the build, or ask the administrator for a higher limit.' } })]);
    await publishProject(B2, false, { client: c, sleep });
    expect(usePublish.getState().failure).toEqual({ code: 'too-large', message: 'the build is 131 MB (the most is 100 MB)', hint: 'Leave large media out of the build, or ask the administrator for a higher limit.' });
    expect(usePublish.getState().running).toBeNull();
    const t = useUi.getState().toasts.at(-1)!;
    expect(t).toMatchObject({ level: 'error', title: 'Publish', message: 'the build is 131 MB (the most is 100 MB)\nLeave large media out of the build, or ask the administrator for a higher limit.' });
    expect(t.actions).toBeUndefined();
    expect(c.me).toHaveBeenCalled();
  });

  it('outdated offers Restart workspace; preview-link offers Rotate preview link (in the toast too)', async () => {
    onPage();
    const restart = vi.fn(async () => {});
    await publishProject(B2, false, { client: client([op({ state: 'failed', error: { code: 'outdated', message: 'your workspace runs an older halugraph', hint: 'Restart the workspace to publish.' } })]), sleep, restart });
    const t = useUi.getState().toasts.at(-1)!;
    expect(t.actions?.map((a) => a.label)).toEqual(['Restart workspace']);
    t.actions![0].run();
    expect(restart).toHaveBeenCalledTimes(1);
    await publishProject(B2, false, { client: client([op({ state: 'failed', error: { code: 'preview-link', message: 'index.html contains your private preview address' } })]), sleep });
    expect(useUi.getState().toasts.at(-1)!.actions?.map((a) => a.label)).toEqual(['Rotate preview link']);
  });

  it('a synchronous refusal (403 publish-not-allowed, 409 busy, 429) keeps the gateway code, message and hint', async () => {
    onPage();
    const c = client([op()], async () => {
      throw new ApiRequestError(409, { error: 'a publish of yours is running', code: 'busy' });
    });
    await publishProject(B2, false, { client: c, sleep });
    expect(c.operation).not.toHaveBeenCalled();
    expect(usePublish.getState().failure).toEqual({ code: 'busy', message: 'a publish of yours is running' });
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'a publish of yours is running' });
  });

  it('a 404 on the poll: halugraph restarted during the publish — publish again', async () => {
    onPage();
    await publishProject(B2, false, { client: client([new ApiRequestError(404, { error: 'no such operation' })]), sleep });
    expect(usePublish.getState().failure?.message).toBe(PUBLISH_TEXT.restarted);
    expect(PUBLISH_TEXT.restarted).toBe('halugraph restarted during the publish — publish again.');
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: PUBLISH_TEXT.restarted });
  });

  it('keeps polling through a few network errors, then gives up after many in a row', async () => {
    onPage();
    const ok = client([new Error('down'), new Error('down'), op({ state: 'done', site: site() })]);
    await publishProject(B2, false, { client: ok, sleep });
    expect(ok.operation).toHaveBeenCalledTimes(3);
    expect(useUi.getState().toasts.at(-1)?.level).toBe('success');
    const down = client([new Error('down')]);
    await publishProject(B2, false, { client: down, sleep });
    expect(down.operation.mock.calls.length).toBeLessThanOrEqual(30);
    expect(usePublish.getState().running).toBeNull();
    expect(useUi.getState().toasts.at(-1)?.level).toBe('error');
  });

  it('gives up after PUBLISH_TIMEOUT_MS in all, even while the gateway keeps answering "running"', async () => {
    onPage();
    let clock = 0;
    const c = client([...Array<CloudOperation>(2 * (PUBLISH_TIMEOUT_MS / PUBLISH_POLL_MS)).fill(op()), op({ state: 'done', site: site() })]);
    await publishProject(B2, false, { client: c, sleep: async (ms) => void (clock += ms), now: () => clock });
    expect(clock).toBeGreaterThanOrEqual(PUBLISH_TIMEOUT_MS);
    expect(clock).toBeLessThan(PUBLISH_TIMEOUT_MS + 2 * PUBLISH_POLL_MS);
    expect(usePublish.getState().running).toBeNull();
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'warning', title: 'Publish' });
  });

  it('stops polling when the session ends', async () => {
    onPage();
    const c = client([op()]);
    let n = 0;
    await publishProject(B2, false, {
      client: c,
      sleep: async () => {
        if (++n === 3) reportSessionEnd('signed-out');
      },
    });
    expect(c.operation.mock.calls.length).toBeLessThanOrEqual(3);
    expect(usePublish.getState().running).toBeNull();
  });

  it('after the session ended it sends nothing; the session dialog shows again', async () => {
    onPage();
    reportSessionEnd('workspace-stopped');
    useCloudSession.setState({ dialogHidden: true });
    const c = client();
    await publishProject(B2, false, { client: c, sleep });
    expect(c.publish).not.toHaveBeenCalled();
    expect(useCloudSession.getState().dialogHidden).toBe(false);
  });

  it('one at a time: a second publish while one runs sends nothing', async () => {
    onPage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = client([op({ state: 'done', site: site() })]);
    const first = publishProject(B2, false, { client: c, sleep: () => gate });
    await vi.waitFor(() => expect(usePublish.getState().running?.opId).toBe('op1'));
    await publishProject(B1, false, { client: c, sleep });
    expect(c.publish).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('a problem or no hosted publishing: nothing is sent', async () => {
    onPage(meWith(publishInfo({ problem: { code: 'blocked', text: 'blocked' } })));
    const c = client();
    await publishProject(B2, false, { client: c, sleep });
    onPage(meWith(undefined));
    await publishProject(B2, false, { client: c, sleep });
    expect(c.publish).not.toHaveBeenCalled();
  });
});

describe('unpublish, the default switch, the preview link', () => {
  it('Unpublish asks first (Cancel does nothing), then unpublishes this project id and refreshes', async () => {
    onPage(meWith(publishInfo({ sites: [site()] })));
    const c = client();
    let p = unpublishSite({ client: c });
    const d = await answer('Cancel');
    await p;
    expect(d.title).toBe('Unpublish neon-synth?');
    expect(d.markdown).toBe(`\`${URL_}\` stops working at once. Your project and its builds are not changed.`);
    expect(d.actions).toEqual(['Cancel', 'Unpublish']);
    expect(c.unpublishSite).not.toHaveBeenCalled();
    p = unpublishSite({ client: c });
    await answer('Unpublish');
    await p;
    expect(c.unpublishSite).toHaveBeenCalledWith(PID);
    expect(useCloudMe.getState().me?.publish?.sites).toEqual([]);
    expect(c.me).toHaveBeenCalled();
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'success', message: 'Unpublished neon-synth' });
  });

  // *(featured, spec §13.16)* a featured work's unpublish confirmation adds that it leaves the Featured page for good
  it('Unpublish of a featured work (shown or waiting) adds FEATURED_TEXT.unpublish to the confirmation', async () => {
    for (const featured of [{ url: 'https://halugraph.cc/', hero: true as const }, { url: 'https://halugraph.cc/', waiting: true as const }]) {
      onPage(meWith(publishInfo({ sites: [site({ featured })] })));
      const p = unpublishSite({ client: client() });
      const d = await answer('Cancel');
      await p;
      expect(d.markdown).toBe(`\`${URL_}\` stops working at once. Your project and its builds are not changed. ${FEATURED_TEXT.unpublish('halugraph.cc')}`);
      expect(FEATURED_TEXT.unpublish('halugraph.cc')).toBe("It is also taken off halugraph.cc, and publishing again doesn't bring it back.");
    }
  });

  it('a failed unpublish shows the error inline', async () => {
    onPage(meWith(publishInfo({ sites: [site()] })));
    const c = client();
    c.unpublishSite.mockImplementation(async () => {
      throw new ApiRequestError(503, { error: 'published sites are unavailable', hint: 'try again later', code: 'sites-unavailable' });
    });
    const p = unpublishSite({ client: c });
    await answer('Unpublish');
    await p;
    expect(usePublish.getState().inlineError).toBe('published sites are unavailable — try again later');
    expect(usePublish.getState().pending).toBeNull();
  });

  it('the default switch applies at once: on → this project id, off → null; the answer updates me.publish', async () => {
    onPage(meWith(publishInfo({ sites: [site()] })));
    const c = client();
    await setDefaultSite(true, { client: c });
    expect(c.setDefaultSite).toHaveBeenLastCalledWith(PID);
    expect(useCloudMe.getState().me?.publish?.defaultProjectId).toBe(PID);
    await setDefaultSite(false, { client: c });
    expect(c.setDefaultSite).toHaveBeenLastCalledWith(null);
    expect(useCloudMe.getState().me?.publish?.defaultProjectId).toBeUndefined();
  });

  it('a refused default change shows the error inline (no toast)', async () => {
    onPage(meWith(publishInfo({ sites: [site()] })));
    const c = client();
    c.setDefaultSite.mockImplementation(async () => {
      throw new ApiRequestError(404, { error: 'this site is not served', code: 'not-published' });
    });
    await setDefaultSite(true, { client: c });
    expect(usePublish.getState().inlineError).toBe('this site is not served');
    expect(useUi.getState().toasts).toEqual([]);
  });

  it('Rotate preview link asks first, rotates this project and clears the preview-link failure', async () => {
    onPage();
    usePublish.setState({ failure: { code: 'preview-link', message: 'x' } });
    const c = client();
    let p = rotatePreviewLink({ client: c });
    const d = await answer('Cancel');
    await p;
    expect(d.title).toBe('Rotate the preview link?');
    expect(d.markdown).toContain('The current link stops working at once, also in tabs that have it open. If the project is running it restarts, so the Preview panel uses the new link.');
    expect(c.rotatePreview).not.toHaveBeenCalled();
    p = rotatePreviewLink({ client: c });
    await answer('Rotate');
    await p;
    expect(c.rotatePreview).toHaveBeenCalledWith('neon-synth');
    expect(usePublish.getState().failure).toBeNull();
  });

  it('after the session ended none of them asks or sends anything', async () => {
    onPage(meWith(publishInfo({ sites: [site()] })));
    reportSessionEnd('signed-out');
    const c = client();
    await unpublishSite({ client: c });
    await setDefaultSite(true, { client: c });
    await rotatePreviewLink({ client: c });
    expect(useUi.getState().localDialogs).toEqual([]);
    expect(c.unpublishSite).not.toHaveBeenCalled();
    expect(c.setDefaultSite).not.toHaveBeenCalled();
    expect(c.rotatePreview).not.toHaveBeenCalled();
  });
});

describe('PUBLISH_TEXT (spec §13.13 UI sentences)', () => {
  it('words the dialog as the spec does', () => {
    expect(PUBLISH_TEXT.intro).toBe('Publishing copies a build of this project to a public address, where anyone can open it. It stays up while your workspace sleeps, until you unpublish it.');
    expect(PUBLISH_TEXT.shared('https://skmp.halugraph.cc')).toBe(
      "All your published projects share https://skmp.halugraph.cc: a script in one can read what the others keep in visitors' browsers. They are listed at that address unless you choose a default. Published sites keep no cookies.",
    );
    expect(PUBLISH_TEXT.defaultAlso(SITE_URL)).toBe('Also at https://skmp.halugraph.cc/');
    expect(PUBLISH_TEXT.defaultReplaces('old-thing', SITE_URL)).toBe('Replaces old-thing at https://skmp.halugraph.cc/');
    expect(PUBLISH_TEXT.shadowWarning('assets', SITE_URL, 'home')).toBe('Publishing assets hides /assets/ of your default site at https://skmp.halugraph.cc/ (it stays at /home/assets/).');
    expect(PUBLISH_TEXT.limits(100, 5000)).toBe('Up to 100 MB and 5000 files. Files and folders whose names start with “.” are left out. Use relative paths in the build, as the preview does.');
    expect(PUBLISH_TEXT.noBuild).toBe('Compile first: there is no successful build to publish.');
    expect(PUBLISH_TEXT.facts(B2, 'just now', 12, '2.0 MB', 3)).toBe(`Build ${B2} · published just now · 12 files, 2.0 MB · 3 hidden files left out`);
    expect(PUBLISH_TEXT.facts(B2, 'just now', 1, '10 B', 0)).toBe(`Build ${B2} · published just now · 1 file, 10 B`);
    expect(PUBLISH_TEXT.facts(B2, 'just now', 2, '10 B', 1)).toBe(`Build ${B2} · published just now · 2 files, 10 B · 1 hidden file left out`);
    expect(PUBLISH_TEXT.shadowed(SITE_URL, ['a', 'b'], 'home')).toBe('On https://skmp.halugraph.cc/ these paths of this site are hidden by your other published projects: /a/, /b/. They still work under /home/.');
    expect(PUBLISH_TEXT.newer(B3)).toBe(`A newer build (${B3}) exists.`);
    expect(PUBLISH_TEXT.statusTooltip(URL_, B2)).toBe(`Published at ${URL_} (build ${B2})`);
  });
});

describe('the same sentences on the project page and the dashboard (spec §13.13 UI)', () => {
  // the dashboard is another build (src/dashboard); its site dialog quotes the project page's Publish dialog word for word
  it('PUBLISH_TEXT and the dashboard’s SITE_TEXT / ROTATE_PREVIEW_TEXT say the same', async () => {
    const { SITE_TEXT, ROTATE_PREVIEW_TEXT } = await import('../../dashboard/ProjectDialogs');
    const host = 'https://skmp.halugraph.cc/';
    expect(SITE_TEXT.intro).toBe(PUBLISH_TEXT.intro);
    expect(SITE_TEXT.origin('https://skmp.halugraph.cc')).toBe(PUBLISH_TEXT.shared('https://skmp.halugraph.cc'));
    expect(SITE_TEXT.limits('100 MB', 5000)).toBe(PUBLISH_TEXT.limits(100, 5000));
    expect(SITE_TEXT.defaultAlso(host)).toBe(PUBLISH_TEXT.defaultAlso(host));
    expect(SITE_TEXT.defaultReplaces('drums', host)).toBe(PUBLISH_TEXT.defaultReplaces('drums', host));
    expect(SITE_TEXT.shadowing('assets', host, 'home')).toBe(PUBLISH_TEXT.shadowWarning('assets', host, 'home'));
    expect(SITE_TEXT.shadowed(host, ['a', 'b'], 'home')).toBe(PUBLISH_TEXT.shadowed(host, ['a', 'b'], 'home'));
    expect(SITE_TEXT.restarted).toBe(PUBLISH_TEXT.restarted);
    expect(SITE_TEXT.unpublish('`https://skmp.halugraph.cc/x/`')).toBe(PUBLISH_TEXT.unpublishBody('`https://skmp.halugraph.cc/x/`'));
    expect(ROTATE_PREVIEW_TEXT).toBe(PUBLISH_TEXT.rotateBody);
    // (featured, spec §13.16) neither holds a Featured works sentence: both pages take those from FEATURED_TEXT
    for (const text of [SITE_TEXT, PUBLISH_TEXT]) expect(JSON.stringify(text)).not.toMatch(/Featured at|Awaiting review|administrator approves/);
  });
});
