import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CloudApiError } from './api';
import { DashboardPage } from './DashboardPage';
import { DashEnvProvider, type DashEnv } from './env';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { makeFakeCloud, makeMe, makeProject, makeTestEnv, makeUsage, type FakeCloud } from './test/fakeCloud';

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
    expect(about).toHaveTextContent(/keeps no backups/);
    expect(about).toHaveTextContent(/Push is your backup/);
    expect(about).toHaveTextContent(/~\/\.claude/);
    expect(about).toHaveTextContent(/halugraph\.com/);
  });

  it('a "no backups" notice is not repeated next to the same note', async () => {
    const fake = makeFakeCloud({ me: makeMe({ notices: ['halugraph.com keeps no backups — Push is your backup'] }) });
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
    expect(about).toHaveTextContent(/keeps no backups/);
    expect(about).toHaveTextContent(/Push is your backup/);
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
