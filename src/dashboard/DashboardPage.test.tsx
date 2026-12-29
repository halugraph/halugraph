import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CloudApiError } from './api';
import { DashboardPage } from './DashboardPage';
import { DashEnvProvider, type DashEnv } from './env';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { FEATURED_TEXT, featuredLabel, featuredWaitingLabel } from '../shared/featured';
import { AI_BUDGET_USER_TEXT } from '../shared/halugraphAi';
import { DASH_LABELS } from './labels';
import { FEATURED_URL, PUBLISH_DOMAIN, PUBLISH_PROBLEMS, makeFakeCloud, makeMe, makeProject, makePublish, makePublishedMe, makeSite, makeTestEnv, makeUsage, syncProjectSites, type FakeCloud } from './test/fakeCloud';

function renderPage(fake: FakeCloud, extra: Partial<DashEnv> = {}, login = 'alice') {
  const env = makeTestEnv(fake, extra);
  const utils = render(
    <ThemeModeProvider initial="dark">
      <DashEnvProvider env={env}>
        <ToastProvider>
          <DashboardPage login={login} />
        </ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>,
  );
  return { env, ...utils };
}

const row = (slug: string) => screen.getAllByTestId('project-row').find((r) => r.getAttribute('data-slug') === slug)!;
const loaded = () => screen.findAllByTestId('project-row');

async function openMenu(user: ReturnType<typeof userEvent.setup>, slug: string, item: string) {
  await user.click(within(row(slug)).getByRole('button', { name: `More actions for ${slug}` }));
  await user.click(await screen.findByRole('menuitem', { name: item }));
}

describe('DashboardPage — projects', () => {
  it('lists the projects with open links, state, sizes, push target and the count against the limit', async () => {
    const fake = makeFakeCloud();
    renderPage(fake);
    await loaded();
    expect(screen.getByText('2 of 20')).toBeInTheDocument();
    const synth = row('my-synth');
    expect(within(synth).getByRole('link', { name: 'Open my-synth' })).toHaveAttribute('href', 'https://halugraph.com/alice/my-synth/');
    expect(within(synth).getByText('Running')).toBeInTheDocument();
    expect(within(synth).getByText(/120 MB/)).toBeInTheDocument();
    expect(within(synth).getByText(/compiles 30 MB/)).toBeInTheDocument();
    expect(within(synth).getByRole('link', { name: 'alice/my-synth' })).toHaveAttribute('href', 'https://github.com/alice/my-synth');
    const ideas = row('ideas');
    expect(within(ideas).getByText('Stopped')).toBeInTheDocument();
    expect(within(ideas).getByRole('button', { name: 'Connect a repository' })).toBeInTheDocument();
    expect(fake.api.sessions).toHaveBeenCalled();
  });

  it('an empty list invites to create or import', async () => {
    const fake = makeFakeCloud({ me: makeMe({ projects: [] }) });
    renderPage(fake);
    expect(await screen.findByText(/No projects yet/)).toBeInTheDocument();
  });

  it('a renamed GitHub login moves the page to the new address', async () => {
    const fake = makeFakeCloud();
    const { env } = renderPage(fake, { location: { pathname: '/alicia/', search: '?target=ideas', host: 'halugraph.com' } }, 'alicia');
    await waitFor(() => expect(env.replaced).toEqual(['/alice/?target=ideas']));
  });

  it('a failed load says why and retries', async () => {
    const fake = makeFakeCloud();
    fake.failNext('me', new CloudApiError(502, 'the gateway had a hiccup'));
    const user = userEvent.setup();
    renderPage(fake);
    expect(await screen.findByText(/the gateway had a hiccup/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await loaded();
  });

  it('signed out (401): no error, the page says it is going to the sign-in', async () => {
    const fake = makeFakeCloud();
    fake.failNext('me', new CloudApiError(401, 'signed out', undefined, undefined, undefined, true));
    renderPage(fake);
    expect(await screen.findByText(/signed out/i)).toBeInTheDocument();
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('creates a project: slug rules and duplicates are checked before sending; the operation is polled; Open', async () => {
    const fake = makeFakeCloud();
    fake.opPolls = 2;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    const slug = within(dlg).getByRole('textbox', { name: 'Project name' });
    const create = within(dlg).getByRole('button', { name: 'Create' });
    expect(create).toBeDisabled();
    await user.type(slug, 'My Synth');
    expect(within(dlg).getByText(/lower-case letters, digits and hyphens/)).toBeInTheDocument();
    expect(create).toBeDisabled();
    await user.clear(slug);
    await user.type(slug, 'ideas');
    expect(within(dlg).getByText(/already have a project named ideas/)).toBeInTheDocument();
    await user.clear(slug);
    await user.type(slug, 'con');
    expect(within(dlg).getByText(/reserved device name/)).toBeInTheDocument();
    await user.clear(slug);
    await user.type(slug, 'drums');
    await user.type(within(dlg).getByRole('textbox', { name: 'Title (optional)' }), 'Drums ✨');
    await user.click(create);
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'drums', name: 'Drums ✨' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent('Created drums');
    expect(within(toast).getByRole('link', { name: 'Open' })).toHaveAttribute('href', 'https://halugraph.com/alice/drums/');
    expect(fake.api.operation).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(row('drums')).toBeDefined());
  });

  it('a refused create (507 full) shows the gateway error and hint in the dialog', async () => {
    const fake = makeFakeCloud();
    fake.failNext('createProject', new CloudApiError(507, 'your workspace is full (49 of 50 GB)', 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.', 'full'));
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'drums');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(await within(dlg).findByText(/your workspace is full/)).toBeInTheDocument();
    expect(within(dlg).getByText(/empty the trash/)).toBeInTheDocument();
  });

  it('a failed create operation is reported', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    fake.api.operation.mockImplementationOnce(async () => ({ id: 'op1', kind: 'create', state: 'failed', startedAt: '', error: { code: 'failed', message: 'halugraph init failed' } }));
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    await user.type(within(dlg).getByRole('textbox', { name: 'Project name' }), 'drums');
    await user.click(within(dlg).getByRole('button', { name: 'Create' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent(/halugraph init failed/);
  });

  it('creating is off at the project limit', async () => {
    const me = makeMe();
    me.user.limits.maxProjects = 2;
    const fake = makeFakeCloud({ me });
    renderPage(fake);
    await loaded();
    expect(screen.getByRole('button', { name: 'New project' })).toBeDisabled();
    expect(screen.getByText(/at most 2 projects/)).toBeInTheDocument();
  });

  it('renames a project', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'ideas', 'Rename…');
    const dlg = await screen.findByRole('dialog', { name: 'Rename ideas' });
    const field = within(dlg).getByRole('textbox', { name: 'New name' });
    expect(field).toHaveValue('ideas');
    await user.clear(field);
    await user.type(field, 'my-synth');
    expect(within(dlg).getByText(/already have a project named my-synth/)).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, 'sketches');
    await user.click(within(dlg).getByRole('button', { name: 'Rename' }));
    expect(fake.api.renameProject).toHaveBeenCalledWith('ideas', 'sketches');
    await waitFor(() => expect(row('sketches')).toBeDefined());
  });

  it('moves a project to the trash only after the slug is typed exactly', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Move to trash…');
    const dlg = await screen.findByRole('dialog', { name: 'Move my-synth to the trash' });
    const go = within(dlg).getByRole('button', { name: 'Move to trash' });
    const field = within(dlg).getByRole('textbox', { name: 'Type my-synth to confirm' });
    expect(go).toBeDisabled();
    await user.type(field, 'my-synt');
    expect(go).toBeDisabled();
    await user.type(field, 'h ');
    expect(go).toBeDisabled(); // a trailing space is not the name
    await user.type(field, '{Backspace}');
    expect(go).toBeEnabled();
    await user.click(go);
    expect(fake.api.trashProject).toHaveBeenCalledWith('my-synth', 'my-synth');
    await waitFor(() => expect(screen.getAllByTestId('project-row')).toHaveLength(1));
  });

  it('stops a running project (no Stop for a stopped one)', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(within(row('ideas')).getByRole('button', { name: 'More actions for ideas' }));
    expect(screen.queryByRole('menuitem', { name: 'Stop' })).toBeNull();
    await user.keyboard('{Escape}');
    await openMenu(user, 'my-synth', 'Stop');
    expect(fake.api.stopProject).toHaveBeenCalledWith('my-synth');
    await waitFor(() => expect(within(row('my-synth')).getByText('Stopped')).toBeInTheDocument());
  });

  it('the preview link: copy, open, rotate after a confirmation', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const { env } = renderPage(fake);
    await loaded();
    await user.click(within(row('my-synth')).getByRole('button', { name: 'Preview link of my-synth' }));
    const dlg = await screen.findByRole('dialog', { name: 'Preview link of my-synth' });
    const before = makeProject('my-synth').previewBaseUrl;
    // (spec §13.7 Preview access) a preview opens only for its owner
    expect(dlg).toHaveTextContent('Only you can open this link');
    expect(dlg).toHaveTextContent('on a phone, sign in there first');
    expect(dlg.textContent).not.toMatch(/anyone with this link/i);
    expect(within(dlg).getByRole('textbox', { name: 'Preview link' })).toHaveValue(before);
    expect(within(dlg).getByRole('link', { name: 'Open' })).toHaveAttribute('href', before);
    expect(within(dlg).getByRole('link', { name: 'Open' })).toHaveAttribute('rel', 'noopener noreferrer');
    await user.click(within(dlg).getByRole('button', { name: 'Copy link' }));
    expect(env.copied).toEqual([before]);
    await user.click(within(dlg).getByRole('button', { name: 'Rotate link…' }));
    const confirm = await screen.findByRole('dialog', { name: 'Rotate the preview link?' });
    expect(confirm).toHaveTextContent('The current link stops working at once, also in tabs that have it open. If the project is running it restarts, so the Preview panel uses the new link.');
    await user.click(within(confirm).getByRole('button', { name: 'Rotate' }));
    expect(fake.api.rotatePreview).toHaveBeenCalledWith('my-synth');
    await waitFor(() => expect(within(dlg).getByRole('textbox', { name: 'Preview link' })).not.toHaveValue(before));
    // Copy and Open follow the new previewBaseUrl
    const after = (within(dlg).getByRole('textbox', { name: 'Preview link' }) as HTMLInputElement).value;
    expect(within(dlg).getByRole('link', { name: 'Open' })).toHaveAttribute('href', after);
  });
});

describe('DashboardPage — push targets (spec §13.8)', () => {
  it('connects a repository: create link, install link, the pushable repositories, Connect', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(within(row('ideas')).getByRole('button', { name: 'Connect a repository' }));
    const dlg = await screen.findByRole('dialog', { name: 'Push target of ideas' });
    expect(within(dlg).getByRole('link', { name: 'Create on GitHub' })).toHaveAttribute('href', 'https://github.com/new?name=ideas&owner=alice&visibility=private');
    expect(within(dlg).getByRole('link', { name: 'Install the app' })).toHaveAttribute('href', 'https://github.com/apps/halugraph/installations/new');
    // the steps as docs/user/cloud.md quotes them (labels.ts TARGET_STEPS)
    expect(within(dlg).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Create an empty repository on GitHub — Create on GitHub',
      'Install the halugraph app on it — choose “Only select repositories” and pick that one: Install the app',
      'Pick it below and press Connect (Refresh list when it is not there yet).',
    ]);
    const connect = within(dlg).getByRole('button', { name: 'Connect' });
    expect(connect).toBeDisabled();
    await user.click(await within(dlg).findByRole('radio', { name: /alice\/Drum_Machine/ }));
    await user.click(connect);
    expect(fake.api.setTarget).toHaveBeenCalledWith('ideas', 502);
    await waitFor(() => expect(within(row('ideas')).getByRole('link', { name: 'alice/Drum_Machine' })).toBeInTheDocument());
  });

  it('without a GitHub permission it offers the one-click authorization back to this picker, and lists nothing', async () => {
    const fake = makeFakeCloud({ me: makeMe({ githubAuthorized: false }) });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(within(row('ideas')).getByRole('button', { name: 'Connect a repository' }));
    const dlg = await screen.findByRole('dialog', { name: 'Push target of ideas' });
    expect(within(dlg).getByRole('link', { name: 'Authorize on GitHub' })).toHaveAttribute('href', '/_/auth/login?return=%2Falice%2F%3Ftarget%3Dideas');
    expect(fake.api.githubRepos).not.toHaveBeenCalled();
  });

  it('a 409 auth-required from the repository list switches to the authorization too', async () => {
    const fake = makeFakeCloud();
    fake.failNext('githubRepos', new CloudApiError(409, 'GitHub needs your permission again', undefined, 'auth-required'));
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(within(row('ideas')).getByRole('button', { name: 'Connect a repository' }));
    const dlg = await screen.findByRole('dialog', { name: 'Push target of ideas' });
    expect(await within(dlg).findByRole('link', { name: 'Authorize on GitHub' })).toBeInTheDocument();
  });

  it('?target=<slug> opens the picker of that project (Push without a target in the project UI)', async () => {
    const fake = makeFakeCloud();
    renderPage(fake, { location: { pathname: '/alice/', search: '?target=ideas', host: 'halugraph.com' } });
    expect(await screen.findByRole('dialog', { name: 'Push target of ideas' })).toBeInTheDocument();
  });

  it('?target=<slug> back from the GitHub re-authorization: the picker lists the repositories at once', async () => {
    const fake = makeFakeCloud();
    renderPage(fake, { location: { pathname: '/alice/', search: '?target=ideas', host: 'halugraph.com' } });
    const dlg = await screen.findByRole('dialog', { name: 'Push target of ideas' });
    expect(await within(dlg).findByRole('radio', { name: /alice\/Drum_Machine/ })).toBeInTheDocument();
    expect(fake.api.githubRepos).toHaveBeenCalledTimes(1);
    expect(within(dlg).queryByRole('link', { name: 'Authorize on GitHub' })).toBeNull();
  });

  it('?target=<slug> of a project that has a target opens the list to change it (the re-authorization came from Change repository)', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake, { location: { pathname: '/alice/', search: '?target=my-synth', host: 'halugraph.com' } });
    const dlg = await screen.findByRole('dialog', { name: 'Push target of my-synth' });
    expect(await within(dlg).findByRole('radio', { name: /alice\/Drum_Machine/ })).toBeInTheDocument();
    expect(within(dlg).queryByText(/Pushes go to/)).toBeNull();
    await user.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.api.setTarget).not.toHaveBeenCalled();
  });

  it('?target=<slug> without a GitHub permission: the authorization comes back to the same picker', async () => {
    const fake = makeFakeCloud({ me: makeMe({ githubAuthorized: false }) });
    renderPage(fake, { location: { pathname: '/alice/', search: '?target=ideas', host: 'halugraph.com' } });
    const dlg = await screen.findByRole('dialog', { name: 'Push target of ideas' });
    expect(within(dlg).getByRole('link', { name: 'Authorize on GitHub' })).toHaveAttribute('href', '/_/auth/login?return=%2Falice%2F%3Ftarget%3Dideas');
  });

  it('?target=<unknown slug> opens nothing and says so (renamed or moved to the trash meanwhile)', async () => {
    const fake = makeFakeCloud();
    renderPage(fake, { location: { pathname: '/alice/', search: '?target=nope', host: 'halugraph.com' } });
    await loaded();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByTestId('toast')).toHaveTextContent('You have no project named nope');
  });

  it('disconnects a bound repository', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Push target…');
    const dlg = await screen.findByRole('dialog', { name: 'Push target of my-synth' });
    expect(within(dlg).getByText(/Pushes go to/)).toHaveTextContent('alice/my-synth');
    await user.click(within(dlg).getByRole('button', { name: 'Disconnect' }));
    expect(fake.api.setTarget).toHaveBeenCalledWith('my-synth', null);
    await waitFor(() => expect(within(row('my-synth')).getByRole('button', { name: 'Connect a repository' })).toBeInTheDocument());
  });

  it('imports a project from GitHub: the slug comes from the repository name', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project from GitHub' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project from GitHub' });
    await user.click(await within(dlg).findByRole('radio', { name: /alice\/Drum_Machine/ }));
    expect(within(dlg).getByRole('textbox', { name: 'Project name' })).toHaveValue('drum-machine');
    await user.click(within(dlg).getByRole('radio', { name: /alice\/my-synth/ }));
    expect(within(dlg).getByRole('textbox', { name: 'Project name' })).toHaveValue('my-synth-2'); // taken: numbered
    await user.click(within(dlg).getByRole('button', { name: 'Import' }));
    expect(fake.api.createProject).toHaveBeenCalledWith({ slug: 'my-synth-2', fromRepoId: 501 });
    await waitFor(() => expect(row('my-synth-2')).toBeDefined());
    expect(await screen.findByTestId('toast')).toHaveTextContent('Imported my-synth-2');
  });

  it('import without a GitHub permission offers the authorization', async () => {
    const fake = makeFakeCloud({ me: makeMe({ githubAuthorized: false }) });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project from GitHub' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project from GitHub' });
    expect(within(dlg).getByRole('link', { name: 'Authorize on GitHub' })).toHaveAttribute('href', '/_/auth/login?return=%2Falice%2F');
  });
});

describe('DashboardPage — workspace, storage, sessions', () => {
  it('shows the usage bar with its level; warn / critical / full explain themselves', async () => {
    for (const [ratio, text] of [
      [0.25, null],
      [0.85, /filling up/],
      [0.96, /almost full/],
      [0.99, /is full/],
    ] as const) {
      const fake = makeFakeCloud({ me: makeMe({ usage: makeUsage(ratio) }) });
      const { unmount } = renderPage(fake);
      await loaded();
      const storage = screen.getByTestId('storage');
      const bar = within(storage).getByRole('progressbar', { name: 'Storage used' });
      expect(bar).toHaveAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      expect(storage).toHaveAttribute('data-level', makeUsage(ratio).level);
      if (text) expect(within(storage).getByText(text)).toBeInTheDocument();
      unmount();
    }
  });

  it('no measurement yet', async () => {
    const fake = makeFakeCloud({ me: makeMe({ usage: null }) });
    renderPage(fake);
    await loaded();
    expect(within(screen.getByTestId('storage')).getByText(/not measured yet/)).toBeInTheDocument();
  });

  it('empties the trash after a confirmation', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const storage = screen.getByTestId('storage');
    expect(within(storage).getByText(/Trash: 200 MB/)).toBeInTheDocument();
    await user.click(within(storage).getByRole('button', { name: 'Empty trash' }));
    const confirm = await screen.findByRole('dialog', { name: 'Empty the trash?' });
    await user.click(within(confirm).getByRole('button', { name: 'Empty trash' }));
    expect(fake.api.emptyTrash).toHaveBeenCalled();
    await waitFor(() => expect(within(screen.getByTestId('storage')).queryByRole('button', { name: 'Empty trash' })).toBeNull());
  });

  it('stops the workspace after a confirmation and restarts it (polling the operation)', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const ws = screen.getByTestId('workspace');
    expect(within(ws).getByText('Running')).toBeInTheDocument();
    await user.click(within(ws).getByRole('button', { name: 'Stop workspace' }));
    const confirm = await screen.findByRole('dialog', { name: 'Stop your workspace?' });
    await user.click(within(confirm).getByRole('button', { name: 'Stop' }));
    expect(fake.api.stopWorkspace).toHaveBeenCalled();
    await waitFor(() => expect(within(screen.getByTestId('workspace')).getByText(/Stopped/)).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()); // the page is inert while the confirmation closes
    await user.click(within(screen.getByTestId('workspace')).getByRole('button', { name: 'Restart workspace' }));
    expect(fake.api.restartWorkspace).toHaveBeenCalled();
    await waitFor(() => expect(within(screen.getByTestId('workspace')).getByText('Running')).toBeInTheDocument());
    expect(fake.api.operation).toHaveBeenCalled();
  });

  it('an outdated workspace offers the restart', async () => {
    const fake = makeFakeCloud({ me: makeMe({ workspace: { status: 'running', since: '2026-10-01T11:00:00Z', version: '0.0.9', outdated: true } }) });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const alert = screen.getByTestId('outdated');
    expect(alert).toHaveTextContent(/halugraph was updated/);
    await user.click(within(alert).getByRole('button', { name: 'Restart workspace' }));
    expect(fake.api.restartWorkspace).toHaveBeenCalled();
  });

  it('lists sessions, ends another one, and signs out everywhere', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const { env } = renderPage(fake);
    await loaded();
    const sessions = await screen.findByTestId('sessions');
    await within(sessions).findByText('This browser');
    expect(within(sessions).getByText(/198\.51\.100\.4/)).toBeInTheDocument();
    expect(within(sessions).getByText(/DE/)).toBeInTheDocument();
    expect(within(sessions).getAllByRole('button', { name: /^End session/ })).toHaveLength(1); // not this browser's
    await user.click(within(sessions).getByRole('button', { name: /^End session/ }));
    expect(fake.api.endSession).toHaveBeenCalledWith('s-phone');
    await waitFor(() => expect(within(screen.getByTestId('sessions')).queryByText(/198\.51\.100\.4/)).toBeNull());
    await user.click(within(screen.getByTestId('sessions')).getByRole('button', { name: 'Sign out everywhere' }));
    const confirm = await screen.findByRole('dialog', { name: 'Sign out everywhere?' });
    await user.click(within(confirm).getByRole('button', { name: 'Sign out everywhere' }));
    expect(fake.api.endAllSessions).toHaveBeenCalled();
    await waitFor(() => expect(env.navigated).toEqual(['/']));
  });

  it('sign out posts the logout and goes to the landing page', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    const { env } = renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(fake.api.logout).toHaveBeenCalled();
    await waitFor(() => expect(env.navigated).toEqual(['/']));
  });

  it('a rate-limited action (429) says when to try again', async () => {
    const fake = makeFakeCloud();
    fake.failNext('stopProject', new CloudApiError(429, 'Too many requests — try again in 7 s.', undefined, undefined, 7));
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Stop');
    expect(await screen.findByTestId('toast')).toHaveTextContent('try again in 7 s');
  });

  it('shows notices and what the operator can see (no backups; agent sign-ins on the volume)', async () => {
    const fake = makeFakeCloud({ me: makeMe({ notices: ['halugraph.com is full — the administrator has been told'] }) });
    renderPage(fake);
    await loaded();
    expect(screen.getByTestId('notice')).toHaveTextContent('halugraph.com is full');
    const about = screen.getByTestId('about');
    expect(about).toHaveTextContent(/halugraph\.com keeps no backups/);
    expect(about).toHaveTextContent('keeps no backups — Push or Download .zip is your backup.');
    expect(about).toHaveTextContent(/~\/\.claude/);
    expect(about).toHaveTextContent(/halugraph\.com/);
  });

  it('a "no backups" notice is not repeated next to the same note', async () => {
    const fake = makeFakeCloud({ me: makeMe({ notices: ['halugraph.com keeps no backups — Push or Download .zip is your backup'] }) });
    renderPage(fake);
    await loaded();
    expect(screen.queryByTestId('notice')).toBeNull();
  });

  it('refreshes while visible (workspace starting → running)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = makeFakeCloud({ me: makeMe({ workspace: { status: 'starting', since: '2026-10-01T11:59:00Z' } }) });
      renderPage(fake, { refreshIntervalMs: 5000 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(within(screen.getByTestId('workspace')).getByText('Starting…')).toBeInTheDocument();
      fake.state.me.workspace = { status: 'running', since: '2026-10-01T12:00:00Z', version: '0.1.0' };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(within(screen.getByTestId('workspace')).getByText('Running')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * *(M7, auth: password, spec §13.3 "What changes without GitHub")* No GitHub App: "New project from GitHub", push
 * targets and the GitHub authorization are hidden; Push works from the project page with the user's own git sign-in.
 */
describe('DashboardPage — password sign-in (auth: password)', () => {
  const passwordMe = (extra: Parameters<typeof makeMe>[0] = {}) =>
    makeMe({ auth: 'password', githubAuthorized: false, githubInstallUrl: '', projects: [makeProject('my-synth', { running: true }), makeProject('ideas')], ...extra });

  it('hides New project from GitHub, the push target column and Push target… — and never asks GitHub', async () => {
    const fake = makeFakeCloud({ me: passwordMe() });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    expect(screen.getByRole('button', { name: 'New project' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New project from GitHub' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect a repository' })).toBeNull();
    await user.click(within(row('ideas')).getByRole('button', { name: 'More actions for ideas' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Push target…' })).toBeNull();
    expect(within(menu).getByRole('menuitem', { name: 'Rename…' })).toBeInTheDocument();
    expect(fake.api.githubRepos).not.toHaveBeenCalled();
  });

  it('a target the gateway still lists (from GitHub mode) is not shown either', async () => {
    const fake = makeFakeCloud({ me: passwordMe({ projects: [makeProject('my-synth', { target: { owner: 'alice', repo: 'my-synth', htmlUrl: 'https://github.com/alice/my-synth' } })] }) });
    renderPage(fake);
    await loaded();
    expect(within(row('my-synth')).queryByRole('link', { name: 'alice/my-synth' })).toBeNull();
  });

  it.each(['ideas', 'gone-project'])('?target=%s opens nothing, says nothing and calls nothing', async (slug) => {
    const fake = makeFakeCloud({ me: passwordMe() });
    renderPage(fake, { location: { pathname: '/alice/', search: `?target=${slug}`, host: 'halugraph.com' } });
    await loaded();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(fake.api.githubRepos).not.toHaveBeenCalled();
  });

  it('the empty list says how to bring a project (clone it in a terminal), not GitHub', async () => {
    const fake = makeFakeCloud({ me: passwordMe({ projects: [] }) });
    renderPage(fake);
    expect(await screen.findByText(/No projects yet/)).toBeInTheDocument();
    expect(screen.getByText(/~\/projects\//)).toBeInTheDocument();
    expect(screen.queryByText(/from GitHub/)).toBeNull();
  });

  it('About your data: Push goes where you set it up, with your own git sign-in kept in the workspace', async () => {
    const fake = makeFakeCloud({ me: passwordMe() });
    renderPage(fake);
    await loaded();
    const about = screen.getByTestId('about');
    expect(about).toHaveTextContent(/halugraph\.com keeps no backups/);
    expect(about).toHaveTextContent('keeps no backups — Push or Download .zip is your backup.');
    expect(about).toHaveTextContent(/git sign-in/);
    expect(about).not.toHaveTextContent(/GitHub token/);
    expect(about).not.toHaveTextContent(/Connect each project to a GitHub repository/);
  });

  it('GitHub mode (auth absent or github) keeps everything', async () => {
    for (const auth of [undefined, 'github' as const]) {
      const fake = makeFakeCloud({ me: makeMe(auth ? { auth } : {}) });
      const { unmount } = renderPage(fake);
      await loaded();
      expect(screen.getByRole('button', { name: 'New project from GitHub' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Connect a repository' })).toBeInTheDocument();
      expect(screen.getByTestId('about')).toHaveTextContent(/GitHub token/);
      unmount();
    }
  });
});

/**
 * *(spec §13.13 UI: the dashboard)* Published sites: the Projects card's link and default chip, the ⋮ item **Published
 * site…** and its dialog (both states, the default switch, Publish / Republish latest build with the operation, Unpublish
 * confirmed), the rename and trash sentences, the **Published sites** card (orphans, each problem).
 */
describe('DashboardPage — published sites (spec §13.13)', () => {
  const HOLD = 1e9;
  const published = () => makeFakeCloud({ me: makePublishedMe() });
  const siteDialog = (name: string) => screen.findByRole('dialog', { name });

  it('publishing off: no site link, no Published site… item, no Published sites card', async () => {
    const fake = makeFakeCloud();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    expect(screen.queryByTestId('project-site-link')).toBeNull();
    expect(screen.queryByTestId('published-sites')).toBeNull();
    await user.click(within(row('my-synth')).getByRole('button', { name: 'More actions for my-synth' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('menuitem', { name: 'Published site…' })).toBeNull();
    expect(fake.api.publishSite).not.toHaveBeenCalled();
  });

  it('a published project shows its site link (a new tab, no opener) and the default chip; others show neither', async () => {
    renderPage(published());
    await loaded();
    const link = within(row('my-synth')).getByTestId('project-site-link');
    expect(link).toHaveTextContent('alice.halugraph.cc/my-synth/');
    expect(link).toHaveAttribute('href', 'https://alice.halugraph.cc/my-synth/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(row('my-synth')).getByText('default')).toBeInTheDocument();
    expect(within(row('ideas')).queryByTestId('project-site-link')).toBeNull();
    expect(within(row('ideas')).queryByText('default')).toBeNull();
  });

  it('a site that is not served shows no link (never an unsafe one) but says it is offline', async () => {
    const me = makePublishedMe({ problem: 'blocked' });
    renderPage(makeFakeCloud({ me }));
    await loaded();
    expect(within(row('my-synth')).queryByTestId('project-site-link')).toBeNull();
    expect(within(row('my-synth')).getByTestId('project-site-offline')).toHaveTextContent('published site offline');
  });

  it('a site address that is not http(s) is never a link', async () => {
    const me = makePublishedMe();
    me.projects[0].site!.url = 'javascript:alert(1)';
    renderPage(makeFakeCloud({ me }));
    await loaded();
    expect(within(row('my-synth')).queryByTestId('project-site-link')).toBeNull();
    for (const a of document.querySelectorAll('a')) expect(a.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
  });

  it('the site dialog of a published project: address, Copy link, Open (no opener), the facts, the shadowed paths, the default switch on', async () => {
    const fake = published();
    const user = userEvent.setup();
    const { env } = renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    expect(dlg).toHaveAttribute('data-testid', 'site-dialog');
    expect(within(dlg).getByRole('textbox', { name: 'Address' })).toHaveValue('https://alice.halugraph.cc/my-synth/');
    const open = within(dlg).getByRole('link', { name: 'Open' });
    expect(open).toHaveAttribute('href', 'https://alice.halugraph.cc/my-synth/');
    expect(open).toHaveAttribute('target', '_blank');
    expect(open).toHaveAttribute('rel', 'noopener noreferrer');
    await user.click(within(dlg).getByRole('button', { name: 'Copy link' }));
    expect(env.copied).toEqual(['https://alice.halugraph.cc/my-synth/']);
    expect(dlg).toHaveTextContent('Build 20261001-101500 · published 1 h ago · 84 files, 12.4 MB · 2 hidden files left out');
    expect(dlg).toHaveTextContent('On https://alice.halugraph.cc/ these paths of this site are hidden by your other published projects: /ideas/. They still work under /my-synth/.');
    const sw = within(dlg).getByRole('switch', { name: 'Make this my default site' });
    expect(sw).toBeChecked();
    expect(within(dlg).getByTestId('site-default')).toHaveTextContent('Also at https://alice.halugraph.cc/');
    expect(within(dlg).getByRole('button', { name: 'Republish latest build' })).toBeEnabled();
    expect(within(dlg).getByTestId('site-unpublish')).toHaveTextContent('Unpublish…');
  });

  it('the default switch is applied at once; its error shows inline and the switch stays as it was', async () => {
    const fake = published();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    fake.failNext('setDefaultSite', new CloudApiError(503, 'the change could not be recorded', 'Try again in a minute.', 'audit-failed'));
    await user.click(within(dlg).getByRole('switch', { name: 'Make this my default site' }));
    expect(fake.api.setDefaultSite).toHaveBeenLastCalledWith(null);
    expect(await within(dlg).findByText('the change could not be recorded')).toBeInTheDocument();
    expect(within(dlg).getByRole('switch', { name: 'Make this my default site' })).toBeChecked();
    expect(within(row('my-synth')).getByText('default')).toBeInTheDocument();
    await user.click(within(dlg).getByRole('switch', { name: 'Make this my default site' }));
    await waitFor(() => expect(within(dlg).getByRole('switch', { name: 'Make this my default site' })).not.toBeChecked());
    expect(within(dlg).queryByText('the change could not be recorded')).toBeNull();
    await waitFor(() => expect(within(row('my-synth')).queryByText('default')).toBeNull());
    expect(fake.state.me.publish!.defaultProjectId).toBeUndefined();
  });

  it('Republish latest build sends "latest", shows the progress, then the build it published', async () => {
    const fake = published();
    fake.opPolls = 3;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    await user.click(within(dlg).getByRole('button', { name: 'Republish latest build' }));
    expect(fake.api.publishSite).toHaveBeenCalledWith('my-synth', { compile: 'latest' });
    expect(await within(dlg).findByTestId('site-progress')).toBeInTheDocument();
    expect(await within(dlg).findByText('Published build 20261002-093000 at https://alice.halugraph.cc/my-synth/.')).toBeInTheDocument();
    expect(fake.api.operation).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(dlg).toHaveTextContent('Build 20261002-093000 · published'));
  });

  it('the site dialog of a project not published: the address it would have, the shadowing warning, the default switch, Publish latest build', async () => {
    const fake = published();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'ideas', 'Published site…');
    const dlg = await siteDialog('Publish ideas');
    expect(dlg).toHaveTextContent('Publishing copies a build of this project to a public address, where anyone can open it.');
    expect(dlg).toHaveTextContent("All your published projects share https://alice.halugraph.cc: a script in one can read what the others keep in visitors' browsers.");
    expect(within(dlg).getByRole('textbox', { name: 'Address' })).toHaveValue('https://alice.halugraph.cc/ideas/');
    expect(dlg).toHaveTextContent('Publishing ideas hides /ideas/ of your default site at https://alice.halugraph.cc/ (it stays at /my-synth/ideas/).');
    expect(dlg).toHaveTextContent('Up to 100 MB and 5000 files. Files and folders whose names start with “.” are left out. Use relative paths in the build, as the preview does.');
    const sw = within(dlg).getByRole('switch', { name: 'Make this my default site' });
    expect(sw).not.toBeChecked();
    expect(within(dlg).getByTestId('site-default')).toHaveTextContent('Replaces my-synth at https://alice.halugraph.cc/');
    expect(within(dlg).queryByTestId('site-unpublish')).toBeNull();
    await user.click(sw);
    await user.click(within(dlg).getByRole('button', { name: 'Publish latest build' }));
    expect(fake.api.publishSite).toHaveBeenCalledWith('ideas', { compile: 'latest', makeDefault: true });
    expect(await within(dlg).findByText('Published build 20261002-093000 at https://alice.halugraph.cc/ideas/.')).toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: 'Published site of ideas' })).toBeInTheDocument();
    await waitFor(() => expect(within(row('ideas')).getByTestId('project-site-link')).toHaveTextContent('alice.halugraph.cc/ideas/'));
    expect(within(row('ideas')).getByText('default')).toBeInTheDocument();
  });

  it('at the site limit a project not yet published says so and cannot be published', async () => {
    const me = makePublishedMe();
    me.publish!.maxSites = 2;
    const fake = makeFakeCloud({ me });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'ideas', 'Published site…');
    const dlg = await siteDialog('Publish ideas');
    expect(dlg).toHaveTextContent('You have published 2 projects (the most is 2) — unpublish one first.');
    expect(within(dlg).getByRole('button', { name: 'Publish latest build' })).toBeDisabled();
  });

  it('a failed publish shows the message and hint; outdated offers Restart workspace', async () => {
    const fake = published();
    fake.state.publishOutcome = { code: 'outdated', message: 'your workspace runs an older halugraph', hint: 'Restart the workspace to publish.' };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    await user.click(within(dlg).getByRole('button', { name: 'Republish latest build' }));
    expect(await within(dlg).findByText('your workspace runs an older halugraph')).toBeInTheDocument();
    expect(within(dlg).getByText('Restart the workspace to publish.')).toBeInTheDocument();
    await user.click(within(dlg).getByRole('button', { name: 'Restart workspace' }));
    expect(fake.api.restartWorkspace).toHaveBeenCalled();
  });

  it('a refused build that contains the preview address offers the Preview link dialog', async () => {
    const fake = published();
    fake.state.publishOutcome = { code: 'preview-link', message: 'index.html contains your private preview address abcdefghijklmnop.halugraph-preview.com — publishing it would make that address public. Rotate the preview link, or remove the address from the build.' };
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    await user.click(within(dlg).getByRole('button', { name: 'Republish latest build' }));
    await user.click(await within(dlg).findByRole('button', { name: 'Preview link…' }));
    expect(await screen.findByRole('dialog', { name: 'Preview link of my-synth' })).toBeInTheDocument();
  });

  it('a synchronous refusal (409 busy) is said in the dialog', async () => {
    const fake = published();
    fake.failNext('publishSite', new CloudApiError(409, 'halugraph is busy publishing other sites — try again in a minute', undefined, 'busy'));
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    await user.click(within(dlg).getByRole('button', { name: 'Republish latest build' }));
    expect(await within(dlg).findByText('halugraph is busy publishing other sites — try again in a minute')).toBeInTheDocument();
    expect(within(dlg).getByRole('button', { name: 'Republish latest build' })).toBeEnabled();
  });

  it('an operation the gateway forgot (it restarted) says to publish again', async () => {
    const fake = published();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    fake.api.operation.mockImplementationOnce(async () => {
      throw new CloudApiError(404, 'no such operation');
    });
    await user.click(within(dlg).getByRole('button', { name: 'Republish latest build' }));
    expect(await within(dlg).findByText('halugraph restarted during the publish — publish again.')).toBeInTheDocument();
  });

  it('Hide hands the publish to the Projects card, whose toast names the build; the dialog then says a publish runs', async () => {
    const fake = published();
    fake.opPolls = HOLD;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    await user.click(within(dlg).getByRole('button', { name: 'Republish latest build' }));
    await within(dlg).findByTestId('site-progress');
    await user.click(within(dlg).getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByTestId('running-op')).toHaveTextContent('Publishing my-synth');
    await openMenu(user, 'my-synth', 'Published site…');
    const again = await siteDialog('Published site of my-synth');
    expect(within(again).getByRole('button', { name: 'Republish latest build' })).toBeDisabled();
    expect(again).toHaveTextContent('A publish of this project is running');
    await user.click(within(again).getByRole('button', { name: 'Close' }));
    act(() => {
      fake.opPolls = 1;
    });
    expect(await screen.findByTestId('toast', {}, { timeout: 3000 })).toHaveTextContent('Published my-synth at https://alice.halugraph.cc/my-synth/ (build 20261002-093000)');
  });

  it('Unpublish… confirms first; then the site is gone at once and the dialog closes', async () => {
    const fake = published();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Published site…');
    const dlg = await siteDialog('Published site of my-synth');
    await user.click(within(dlg).getByTestId('site-unpublish'));
    const confirm = await screen.findByRole('dialog', { name: 'Unpublish my-synth?' });
    expect(confirm).toHaveTextContent('https://alice.halugraph.cc/my-synth/ stops working at once. Your project and its builds are not changed.');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(fake.api.unpublishSite).not.toHaveBeenCalled();
    await user.click(within(dlg).getByTestId('site-unpublish'));
    await user.click(within(await screen.findByRole('dialog', { name: 'Unpublish my-synth?' })).getByRole('button', { name: 'Unpublish' }));
    expect(fake.api.unpublishSite).toHaveBeenCalledWith('id-my-synth');
    expect(await screen.findByTestId('toast')).toHaveTextContent('Unpublished my-synth');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(row('my-synth')).queryByTestId('project-site-link')).toBeNull();
  });

  it.each(['login', 'not-allowed', 'blocked'] as const)('problem %s: its text instead of the buttons, in the dialog and the card', async (code) => {
    const fake = makeFakeCloud({ me: makePublishedMe({ problem: code }) });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const text = PUBLISH_PROBLEMS[code].text;
    expect(screen.getByTestId('published-sites')).toHaveTextContent(text);
    await openMenu(user, 'ideas', 'Published site…');
    const dlg = await siteDialog('Publish ideas');
    expect(dlg).toHaveTextContent(text);
    expect(within(dlg).queryByRole('button', { name: 'Publish latest build' })).toBeNull();
    expect(within(dlg).queryByRole('switch')).toBeNull();
    await user.click(within(dlg).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // a published site of a user with a problem: offline, its text, no Republish; Unpublish stays
    await openMenu(user, 'my-synth', 'Published site…');
    const pub = await siteDialog('Published site of my-synth');
    expect(pub).toHaveTextContent(text);
    expect(within(pub).queryByRole('textbox', { name: 'Address' })).toBeNull();
    expect(within(pub).queryByRole('button', { name: 'Republish latest build' })).toBeNull();
    expect(within(pub).queryByRole('switch')).toBeNull();
    expect(within(pub).getByTestId('site-unpublish')).toBeEnabled();
  });

  it('the rename dialog says where the site moves; the trash dialog says it is taken down', async () => {
    const fake = published();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Rename…');
    const dlg = await screen.findByRole('dialog', { name: 'Rename my-synth' });
    const field = within(dlg).getByRole('textbox', { name: 'New name' });
    await user.clear(field);
    await user.type(field, 'synth-2');
    expect(dlg).toHaveTextContent('Its published site moves to https://alice.halugraph.cc/synth-2/; the old address stops working, and links baked into the build keep the old one until you publish again.');
    await user.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    await openMenu(user, 'ideas', 'Rename…');
    expect(await screen.findByRole('dialog', { name: 'Rename ideas' })).not.toHaveTextContent(/published site/);
    await user.click(within(screen.getByRole('dialog', { name: 'Rename ideas' })).getByRole('button', { name: 'Cancel' }));
    await openMenu(user, 'my-synth', 'Move to trash…');
    expect(await screen.findByRole('dialog', { name: 'Move my-synth to the trash' })).toHaveTextContent('Its published site https://alice.halugraph.cc/my-synth/ is taken down.');
  });

  it('a rename moves the site link with the project', async () => {
    const fake = published();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Rename…');
    const dlg = await screen.findByRole('dialog', { name: 'Rename my-synth' });
    const field = within(dlg).getByRole('textbox', { name: 'New name' });
    await user.clear(field);
    await user.type(field, 'synth-2');
    await user.click(within(dlg).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(within(row('synth-2')).getByTestId('project-site-link')).toHaveTextContent('alice.halugraph.cc/synth-2/'));
  });

  it('the Published sites card: the host (a new tab), N of M sites and the size, the default, an orphan with Unpublish…', async () => {
    const fake = published();
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    const card = screen.getByTestId('published-sites');
    expect(card).toHaveAccessibleName('Published sites');
    expect(card).toHaveTextContent('2 of 10 sites · 15.4 MB');
    const host = within(card).getByRole('link', { name: 'https://alice.halugraph.cc/' });
    expect(host).toHaveAttribute('href', 'https://alice.halugraph.cc/');
    expect(host).toHaveAttribute('rel', 'noopener noreferrer');
    expect(host).toHaveAttribute('target', '_blank');
    expect(card).toHaveTextContent('Default: my-synth');
    expect(card).toHaveTextContent('old-demo — its project is gone (not served)');
    await user.click(within(card).getByRole('button', { name: 'Unpublish old-demo' }));
    const confirm = await screen.findByRole('dialog', { name: 'Unpublish old-demo?' });
    await user.click(within(confirm).getByRole('button', { name: 'Unpublish' }));
    expect(fake.api.unpublishSite).toHaveBeenCalledWith('id-gone');
    await waitFor(() => expect(screen.getByTestId('published-sites')).toHaveTextContent('1 of 10 sites · 12.4 MB'));
    expect(screen.getByTestId('published-sites')).not.toHaveTextContent('old-demo');
  });

  it('the card with nothing published and no default says how to publish; without a default the host lists the projects', async () => {
    const fake = makeFakeCloud({ me: makeMe({ publish: makePublish() }) });
    renderPage(fake);
    await loaded();
    const card = screen.getByTestId('published-sites');
    expect(card).toHaveTextContent('0 of 10 sites · 0 B');
    expect(card).toHaveTextContent('Nothing published yet');
    const one = makeFakeCloud({ me: makeMe({ publish: makePublish([makeSite('ideas', { projectId: 'id-ideas' })]) }) });
    const { unmount } = renderPage(one);
    await waitFor(() => expect(screen.getAllByTestId('published-sites')[1]).toHaveTextContent('No default: https://alice.halugraph.cc/ lists your published projects.'));
    unmount();
  });
});

/**
 * *(featured, spec §13.16 UI: the dashboard)* A featured work's row says **Featured at <d>** (or **Awaiting review at
 * <d>** while its new build waits); the **Artist profile** card sits under **Published sites** with publishing on.
 */
describe('DashboardPage — Featured works (spec §13.16)', () => {
  const D = PUBLISH_DOMAIN;
  /** alice: my-synth featured (the hero), ideas published and waiting for approval. */
  function featuredMe() {
    const me = makePublishedMe();
    me.publish!.sites[0].featured = { url: FEATURED_URL, hero: true };
    me.publish!.sites.push(makeSite('ideas', { projectId: 'id-ideas', featured: { url: FEATURED_URL, waiting: true } }));
    syncProjectSites(me);
    return me;
  }

  it('a featured row says "Featured at <d>" (the Featured page in a new tab), a waiting one "Awaiting review at <d>"; others neither', async () => {
    const plain = renderPage(makeFakeCloud({ me: makePublishedMe() }));
    await loaded();
    expect(within(row('my-synth')).getByTestId('project-site-link')).toBeInTheDocument();
    expect(screen.queryByTestId('project-site-featured')).toBeNull();
    plain.unmount();
    renderPage(makeFakeCloud({ me: featuredMe() }));
    await loaded();
    const chip = within(row('my-synth')).getByTestId('project-site-featured');
    expect(chip).toHaveTextContent(featuredLabel(D));
    expect(featuredLabel(D)).toBe('Featured at halugraph.cc');
    expect(chip).toHaveAttribute('href', FEATURED_URL);
    expect(chip).toHaveAttribute('target', '_blank');
    expect(chip).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(row('ideas')).getByTestId('project-site-featured')).toHaveTextContent(featuredWaitingLabel(D));
    expect(featuredWaitingLabel(D)).toBe('Awaiting review at halugraph.cc');
  });

  it('a featured address that is not http(s) is no link, but the row still says it is featured', async () => {
    const me = featuredMe();
    me.projects[0].site!.featured!.url = 'javascript:alert(1)';
    renderPage(makeFakeCloud({ me }));
    await loaded();
    const chip = within(row('my-synth')).getByTestId('project-site-featured');
    expect(chip).toHaveTextContent(featuredLabel(D));
    expect(chip).not.toHaveAttribute('href');
    for (const a of document.querySelectorAll('a')) expect(a.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
  });

  it("is still there after a rename answer that leaves it out (the gateway's next answer decides)", async () => {
    const fake = makeFakeCloud({ me: featuredMe() });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    fake.api.renameProject.mockImplementationOnce(async (_slug, to) => {
      const p = makeProject(to, { id: 'id-my-synth', running: true });
      p.site = makeSite(to, { projectId: 'id-my-synth', isDefault: true });
      return p;
    });
    fake.failNext('me', new CloudApiError(503, 'halugraph is busy'));
    await openMenu(user, 'my-synth', 'Rename…');
    const dlg = await screen.findByRole('dialog', { name: 'Rename my-synth' });
    const field = within(dlg).getByRole('textbox', { name: 'New name' });
    await user.clear(field);
    await user.type(field, 'synth-2');
    await user.click(within(dlg).getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(row('synth-2')).toBeDefined());
    expect(within(row('synth-2')).getByTestId('project-site-featured')).toHaveTextContent(featuredLabel(D));
  });

  it('the Artist profile card sits under Published sites only with publishing on and an artist from the gateway', async () => {
    const off = renderPage(makeFakeCloud());
    await loaded();
    expect(screen.queryByTestId('artist')).toBeNull();
    off.unmount();
    const old = makePublishedMe();
    delete old.publish!.artist;
    const before = renderPage(makeFakeCloud({ me: old }));
    await loaded();
    expect(screen.getByTestId('published-sites')).toBeInTheDocument();
    expect(screen.queryByTestId('artist')).toBeNull();
    before.unmount();
    renderPage(makeFakeCloud({ me: makePublishedMe() }));
    await loaded();
    const order = [...document.querySelectorAll('[data-testid="published-sites"], [data-testid="artist"], [data-testid="sessions"]')].map((e) => e.getAttribute('data-testid'));
    expect(order).toEqual(['published-sites', 'artist', 'sessions']);
    expect(screen.getByTestId('artist')).toHaveAccessibleName(DASH_LABELS.artistProfile);
  });

  it("turning on Don't feature my works (confirmed) updates the page: the rows are no longer featured", async () => {
    const fake = makeFakeCloud({ me: featuredMe() });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(within(screen.getByTestId('artist')).getByRole('switch', { name: DASH_LABELS.noFeature }));
    const confirm = await screen.findByRole('dialog');
    expect(confirm).toHaveTextContent(FEATURED_TEXT.optOutConfirm(2, D));
    await user.click(within(confirm).getByRole('button', { name: 'Turn on' }));
    expect(fake.api.setArtist).toHaveBeenCalledWith({ noFeature: true });
    await waitFor(() => expect(screen.queryByTestId('project-site-featured')).toBeNull());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(screen.getByTestId('artist')).getByRole('switch', { name: DASH_LABELS.noFeature })).toBeChecked();
  });
});

// *(M7, zip; spec §13.15 Download .zip)* the project's ⋮ Download .zip… and its dialog against the fake gateway
describe('DashboardPage — Download .zip (spec §13.15)', () => {
  it('⋮ Download .zip… opens "Download <slug> as .zip": counts, shows the sizes, mints and follows the link; the toast says the browser saves it', async () => {
    const fake = makeFakeCloud();
    const clicked: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.getAttribute('href') ?? '');
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const user = userEvent.setup();
    try {
      renderPage(fake);
      await loaded();
      await openMenu(user, 'my-synth', 'Download .zip…');
      const dlg = await screen.findByTestId('zip-download-dialog');
      expect(within(dlg).getByRole('dialog', { name: 'Download my-synth as .zip' })).toBeInTheDocument();
      await waitFor(() => expect(dlg).toHaveAttribute('data-state', 'ready'));
      expect(fake.api.downloadCheck).toHaveBeenCalledWith('my-synth');
      expect(within(dlg).getByTestId('zip-size')).toHaveTextContent('143 files · 12.3 MB + history 2 274 files · 35.7 MB');
      await user.click(within(dlg).getByTestId('zip-download-button'));
      await waitFor(() => expect(screen.queryByTestId('zip-download-dialog')).toBeNull());
      expect(fake.api.download).toHaveBeenCalledWith('my-synth', true);
      expect(clicked).toEqual([`${window.location.origin}/_/api/downloads/AbC-_0123456789abcdefghijABCDEFGHIJ0123456`]);
      expect(await screen.findByTestId('toast')).toHaveTextContent('Downloading my-synth-20261002-1200.zip — your browser saves it.');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      click.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('while the workspace is not running the dialog says it starts it', async () => {
    const fake = makeFakeCloud({ me: makeMe({ workspace: { status: 'stopped', since: '2026-10-01T11:00:00Z', reason: 'idle' } }) });
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const real = fake.api.downloadCheck.getMockImplementation()!;
    fake.api.downloadCheck.mockImplementation(async (slug: string) => {
      await gate;
      return real(slug);
    });
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'ideas', 'Download .zip…');
    const dlg = await screen.findByTestId('zip-download-dialog');
    expect(within(dlg).getByText('Starting your workspace…')).toBeInTheDocument();
    await act(async () => answer());
    await waitFor(() => expect(dlg).toHaveAttribute('data-state', 'ready'));
  });

  it("a refused mint stays in the dialog in the gateway's words (the day's budget), the choice kept", async () => {
    const fake = makeFakeCloud();
    fake.state.downloadOutcome = new CloudApiError(429, 'your downloads for today are used up (10 GB a day) — try again in 5 hours', undefined, 'cloud-rate-limited', 18000);
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await openMenu(user, 'my-synth', 'Download .zip…');
    const dlg = await screen.findByTestId('zip-download-dialog');
    await waitFor(() => expect(dlg).toHaveAttribute('data-state', 'ready'));
    await user.click(within(dlg).getByRole('checkbox', { name: 'Include history (.git)' }));
    await user.click(within(dlg).getByTestId('zip-download-button'));
    await waitFor(() => expect(within(dlg).getByTestId('zip-error')).toHaveTextContent('Your downloads for today are used up (10 GB a day) — try again in 5 hours.'));
    expect(fake.api.download).toHaveBeenCalledWith('my-synth', false);
    expect(within(dlg).getByRole('checkbox', { name: 'Include history (.git)' })).not.toBeChecked();
    await user.click(within(dlg).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('zip-download-dialog')).toBeNull());
  });

  it('New project passes the site’s upload limit to Upload a .zip', async () => {
    const MiB = 2 ** 20;
    const fake = makeFakeCloud();
    fake.state.me.user.limits.maxZipUploadBytes = 10 * MiB;
    const user = userEvent.setup();
    renderPage(fake);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'New project' }));
    const dlg = await screen.findByRole('dialog', { name: 'New project' });
    await user.click(within(dlg).getByRole('radio', { name: 'Upload a .zip' }));
    const f = new File(['PK'], 'big.zip', { type: 'application/zip' });
    Object.defineProperty(f, 'size', { value: 11 * MiB });
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.change(within(dlg).getByTestId('zip-file'), { target: { files: [f] } });
    expect(within(dlg).getByTestId('zip-file-problem')).toHaveTextContent('This file is 11 MB; an upload can be at most 10 MB.');
  });
});

describe('(halugraph AI, spec §13.17) DashboardPage — the halugraph AI card', () => {
  const AI = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-02T00:00:00.000Z' };

  it('me.ai present: the card stands right after Storage, with today\'s use and when it resets', async () => {
    const fake = makeFakeCloud({ me: makeMe({ ai: { ...AI } }) });
    renderPage(fake);
    await loaded();
    const card = screen.getByTestId('halugraph-ai');
    expect(card).toHaveTextContent('Today: $0.42 of $5.00 — resets at 00:00 UTC (in 12 h).');
    expect(card).toHaveTextContent('paid for by halugraph.com');
    expect(screen.getByTestId('storage').parentElement!.nextElementSibling).toBe(card.parentElement);
  });

  it('no me.ai (no ai: in cloud.yaml, or no budget for this user): no card', async () => {
    const fake = makeFakeCloud();
    renderPage(fake);
    await loaded();
    expect(screen.getByTestId('storage')).toBeInTheDocument();
    expect(screen.queryByTestId('halugraph-ai')).toBeNull();
    expect(screen.queryByText(/halugraph AI/)).toBeNull();
  });

  it('a used-up budget shows the approved text; the site is named without its port', async () => {
    const fake = makeFakeCloud({ me: makeMe({ ai: { ...AI, usedMicroUsd: 4_950_000, problem: { code: 'budget-user', text: AI_BUDGET_USER_TEXT } } }) });
    renderPage(fake, { location: { pathname: '/alice/', search: '', host: 'hlg.localhost:4321' } });
    await loaded();
    const card = screen.getByTestId('halugraph-ai');
    expect(within(card).getByRole('alert')).toHaveTextContent(AI_BUDGET_USER_TEXT);
    expect(card).toHaveTextContent('paid for by hlg.localhost.');
  });
});

describe('DashboardPage — the Password card (spec §13.3 Sign-up with a CD-Key)', () => {
  it('only for a user whose password is their own to change', async () => {
    const fake = makeFakeCloud();
    renderPage(fake);
    await loaded();
    expect(screen.queryByTestId('password')).toBeNull();
  });

  it('a wrong current password does not sign the page out; the right one keeps this browser and ends the others', async () => {
    const user = userEvent.setup();
    const fake = makeFakeCloud();
    fake.state.passwords.alice = 'a long password';
    fake.state.me.passwordChange = true;
    renderPage(fake);
    await loaded();
    const card = within(screen.getByTestId('password'));
    const sessions = fake.state.sessions.length;
    expect(sessions).toBeGreaterThan(1);
    await user.type(card.getByLabelText('Current password'), 'wrong');
    await user.type(card.getByLabelText('New password'), 'another long password{Enter}');
    expect(await card.findByText('That is not your current password')).toBeInTheDocument();
    expect(screen.getAllByTestId('project-row').length).toBeGreaterThan(0);
    await user.clear(card.getByLabelText('Current password'));
    await user.type(card.getByLabelText('Current password'), 'a long password{Enter}');
    expect(await card.findByText('Changed. Your other browsers were signed out.')).toBeInTheDocument();
    expect(fake.state.passwords.alice).toBe('another long password');
    expect(fake.state.sessions).toHaveLength(1);
    await waitFor(() => expect(within(screen.getByTestId('sessions')).getAllByTestId('session-row')).toHaveLength(1));
  });
});
