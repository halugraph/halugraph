import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CloudApiError } from './api';
import { AdminPage } from './AdminPage';
import { DashEnvProvider } from './env';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { makeFakeCloud, makeMe, makeTestEnv, type FakeCloud } from './test/fakeCloud';

function renderAdmin(fake: FakeCloud) {
  const env = makeTestEnv(fake, { location: { pathname: '/_/admin/', search: '', host: 'halugraph.com' } });
  const utils = render(
    <ThemeModeProvider initial="light">
      <DashEnvProvider env={env}>
        <ToastProvider>
          <AdminPage />
        </ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>,
  );
  return { env, ...utils };
}

const adminFake = () => {
  const fake = makeFakeCloud({ me: makeMe() });
  fake.state.me.user.role = 'admin';
  return fake;
};

const userRow = (login: string) => screen.getAllByTestId('admin-user').find((r) => r.getAttribute('data-login') === login)!;

describe('AdminPage (spec §13.3: users, usage, running workspaces, host, the ACL, the audit log)', () => {
  it('shows host figures, the ACL status and every user with workspace and usage — never links into a user', async () => {
    const fake = adminFake();
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    const host = screen.getByTestId('host');
    expect(host).toHaveTextContent('820 GB');
    expect(host).toHaveTextContent('18 GB');
    expect(host).toHaveTextContent('1.25');
    expect(host).toHaveTextContent('100 GB of 600 GB');
    const acl = screen.getByTestId('acl');
    expect(acl).toHaveTextContent('Valid');
    expect(acl).toHaveTextContent('/etc/halugraph/acl.yaml');
    expect(acl).toHaveTextContent('2 users');
    expect(within(userRow('alice')).getByText('Running')).toBeInTheDocument();
    expect(within(userRow('alice')).getByText('admin')).toBeInTheDocument();
    expect(within(userRow('bob')).getByText(/Stopped \(idle\)/)).toBeInTheDocument();
    expect(within(userRow('carol')).getByText('not in the ACL')).toBeInTheDocument();
    expect(within(userRow('bob')).getByRole('progressbar', { name: 'Storage of bob' })).toHaveAttribute('aria-valuenow', '90');
    // admins can not open anyone's dashboard or projects
    // (the admin's own dashboard is linked once, from the header)
    const users = within(screen.getByTestId('users'));
    expect(users.queryAllByRole('link')).toEqual([]);
    for (const link of screen.queryAllByRole('link')) expect(link.getAttribute('href')).not.toMatch(/^\/(bob|carol)\//);
  });

  it('an invalid ACL is shown with its error', async () => {
    const fake = adminFake();
    fake.state.overview.acl = { ok: false, error: 'line 4:3: unknown key "rol"', path: '/etc/halugraph/acl.yaml', loadedAt: '2026-10-01T11:00:00Z', users: 0 };
    renderAdmin(fake);
    const acl = await screen.findByTestId('acl');
    await waitFor(() => expect(acl).toHaveTextContent('Invalid'));
    expect(acl).toHaveTextContent('unknown key "rol"');
    expect(acl).toHaveTextContent(/every new sign-in is refused/i);
  });

  it('stops a user workspace after a confirmation', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    expect(within(userRow('bob')).getByRole('button', { name: 'Stop workspace of bob' })).toBeDisabled();
    await user.click(within(userRow('alice')).getByRole('button', { name: 'Stop workspace of alice' }));
    const confirm = await screen.findByRole('dialog', { name: 'Stop the workspace of alice?' });
    await user.click(within(confirm).getByRole('button', { name: 'Stop' }));
    expect(fake.api.adminStopWorkspace).toHaveBeenCalledWith(1001);
    await waitFor(() => expect(within(userRow('alice')).getByText(/Stopped \(admin\)/)).toBeInTheDocument());
  });

  it('ends the sessions of a user after a confirmation', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    await user.click(within(userRow('bob')).getByRole('button', { name: 'End sessions of bob' }));
    const confirm = await screen.findByRole('dialog', { name: 'End every session of bob?' });
    await user.click(within(confirm).getByRole('button', { name: 'End sessions' }));
    expect(fake.api.adminEndSessions).toHaveBeenCalledWith(1002);
    expect(await screen.findByTestId('toast')).toHaveTextContent('Ended the sessions of bob');
  });

  it('pages through the audit log (older entries appended, the cursor passed back)', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    const audit = await screen.findByTestId('audit');
    await waitFor(() => expect(within(audit).getAllByTestId('audit-row')).toHaveLength(3));
    expect(within(audit).getAllByText('login.succeeded').length).toBeGreaterThan(0);
    await user.click(within(audit).getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(within(audit).getAllByTestId('audit-row')).toHaveLength(6));
    expect(fake.api.adminAudit).toHaveBeenLastCalledWith('3');
    await user.click(within(audit).getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(within(audit).getAllByTestId('audit-row')).toHaveLength(7));
    expect(within(audit).queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('a 404 (not an admin) shows "not found"', async () => {
    const fake = adminFake();
    fake.failNext('adminOverview', new CloudApiError(404, 'not found'));
    renderAdmin(fake);
    expect(await screen.findByText(/This page does not exist/)).toBeInTheDocument();
  });

  it('a failed action is reported (e.g. 429)', async () => {
    const fake = adminFake();
    fake.failNext('adminStopWorkspace', new CloudApiError(429, 'Too many requests — try again in 3 s.', undefined, undefined, 3));
    const user = userEvent.setup();
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    await user.click(within(userRow('alice')).getByRole('button', { name: 'Stop workspace of alice' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent('try again in 3 s');
  });

  it('links back to the admin\'s own dashboard and signs out', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    const { env } = renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    expect(await screen.findByRole('link', { name: 'Your dashboard' })).toHaveAttribute('href', '/alice/');
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(env.navigated).toEqual(['/']));
  });
});

/**
 * *(spec §13.13 Access and takedown)* The admin page's **Published sites** card: every site and quarantined snapshot
 * with owner, size, state and host changes; the totals, free disk and inodes, the store's state; **Unpublish** (with a
 * reason, quarantined for 30 days) and **Block publishing** / **Unblock**. Published URLs are public links (a new tab,
 * no opener, no referrer); nothing links into a user's dashboard or project.
 */
describe('AdminPage — Published sites (spec §13.13)', () => {
  const siteRow = (slug: string) => within(screen.getByTestId('admin-sites')).getAllByTestId('admin-site').find((r) => r.getAttribute('data-slug') === slug)!;

  it('lists every site with its owner, size, files, publish time, default and state; the totals, disk and inodes', async () => {
    renderAdmin(adminFake());
    const card = await screen.findByTestId('admin-sites');
    expect(card).toHaveAccessibleName('Published sites');
    await waitFor(() => expect(within(card).getAllByTestId('admin-site')).toHaveLength(5));
    expect(siteRow('my-synth')).toHaveTextContent('alice');
    expect(siteRow('my-synth')).toHaveTextContent('12.4 MB');
    expect(siteRow('my-synth')).toHaveTextContent('84');
    expect(within(siteRow('my-synth')).getByText('default')).toBeInTheDocument();
    expect(siteRow('my-synth')).toHaveTextContent('served');
    expect(siteRow('drum-kit')).toHaveTextContent('was bobby');
    expect(siteRow('old-demo')).toHaveTextContent('project gone');
    expect(siteRow('free-prizes')).toHaveTextContent('taken down until 2026-10-31');
    expect(siteRow('landing')).toHaveTextContent('blocked');
    expect(card).toHaveTextContent('67.4 MB');
    expect(card).toHaveTextContent('812 GB');
    expect(card).toHaveTextContent('48 M');
    expect(card).not.toHaveTextContent(/damaged/i);
  });

  it('a served site is a public link: a new tab, no opener, no referrer; the rest are not links, and nothing links into a user', async () => {
    renderAdmin(adminFake());
    await screen.findByTestId('admin-sites');
    await waitFor(() => expect(within(siteRow('my-synth')).getByRole('link')).toBeInTheDocument());
    const link = within(siteRow('my-synth')).getByRole('link', { name: 'alice.halugraph.cc/my-synth/' });
    expect(link).toHaveAttribute('href', 'https://alice.halugraph.cc/my-synth/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    for (const slug of ['old-demo', 'free-prizes', 'landing']) expect(within(siteRow(slug)).queryByRole('link')).toBeNull();
    for (const a of within(screen.getByTestId('admin-sites')).getAllByRole('link')) {
      expect(a.getAttribute('href')).toMatch(/^https:\/\/[a-z0-9-]+\.halugraph\.cc\//);
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('Unpublish confirms with an optional reason, calls the route and shows the snapshot taken down', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await screen.findByTestId('admin-sites');
    await waitFor(() => expect(siteRow('drum-kit')).toBeDefined());
    expect(within(siteRow('free-prizes')).queryByRole('button', { name: /^Unpublish/ })).toBeNull();
    await user.click(within(siteRow('drum-kit')).getByTestId('admin-site-unpublish'));
    const confirm = await screen.findByRole('dialog', { name: 'Unpublish https://bob.halugraph.cc/drum-kit/?' });
    expect(confirm).toHaveTextContent('It stops working at once and is kept for 30 days as evidence. The owner\'s project is not changed.');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(fake.api.adminUnpublishSite).not.toHaveBeenCalled();
    await user.click(within(siteRow('drum-kit')).getByTestId('admin-site-unpublish'));
    const again = await screen.findByRole('dialog', { name: 'Unpublish https://bob.halugraph.cc/drum-kit/?' });
    expect(within(again).getByRole('textbox', { name: /Reason/ })).toHaveValue('');
    await user.type(within(again).getByRole('textbox', { name: /Reason/ }), 'malware report #12');
    await user.click(within(again).getByRole('button', { name: 'Unpublish' }));
    expect(fake.api.adminUnpublishSite).toHaveBeenCalledWith(1002, 'b0b000000001', 'malware report #12');
    await waitFor(() => expect(siteRow('drum-kit')).toHaveTextContent('taken down until 2026-10-31'));
    expect(await screen.findByTestId('toast')).toHaveTextContent('Unpublished https://bob.halugraph.cc/drum-kit/');
  });

  it('Block publishing confirms with a reason and takes the owner\'s sites offline; the block is listed with Unblock', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await screen.findByTestId('admin-sites');
    await waitFor(() => expect(siteRow('drum-kit')).toBeDefined());
    const blocks = screen.getByTestId('admin-site-blocks');
    expect(blocks).toHaveTextContent('dave');
    expect(blocks).toHaveTextContent('phishing reports');
    // a blocked owner's rows offer no second block
    expect(within(siteRow('landing')).queryByRole('button', { name: /Block publishing/ })).toBeNull();
    await user.click(within(siteRow('drum-kit')).getByRole('button', { name: 'Block publishing of bob' }));
    const confirm = await screen.findByRole('dialog', { name: 'Block bob?' });
    expect(confirm).toHaveTextContent('All their published sites go offline and they cannot publish until you unblock them.');
    await user.type(within(confirm).getByRole('textbox', { name: /Reason/ }), 'spam');
    await user.click(within(confirm).getByRole('button', { name: 'Block publishing' }));
    expect(fake.api.adminPublishing).toHaveBeenCalledWith(1002, true, 'spam');
    await waitFor(() => expect(siteRow('drum-kit')).toHaveTextContent('blocked'));
    expect(screen.getByTestId('admin-site-blocks')).toHaveTextContent('bob');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()); // the page is inert while the confirmation closes
    await user.click(within(screen.getByTestId('admin-site-blocks')).getByRole('button', { name: 'Unblock dave' }));
    expect(fake.api.adminPublishing).toHaveBeenLastCalledWith(1004, false);
    await waitFor(() => expect(screen.getByTestId('admin-site-blocks')).not.toHaveTextContent('dave'));
    await waitFor(() => expect(siteRow('landing')).toHaveTextContent('served'));
  });

  it('a refused action (503 audit-failed) is reported and changes nothing', async () => {
    const fake = adminFake();
    fake.failNext('adminPublishing', new CloudApiError(503, 'the unblock could not be recorded', undefined, 'audit-failed'));
    const user = userEvent.setup();
    renderAdmin(fake);
    const blocks = await screen.findByTestId('admin-site-blocks');
    await user.click(within(blocks).getByRole('button', { name: 'Unblock dave' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent('the unblock could not be recorded');
    expect(screen.getByTestId('admin-site-blocks')).toHaveTextContent('dave');
  });

  it('damaged storage says so and how to repair it', async () => {
    const fake = adminFake();
    fake.state.adminSites!.storage = 'damaged';
    renderAdmin(fake);
    const card = await screen.findByTestId('admin-sites');
    await waitFor(() => expect(card).toHaveTextContent(/storage is damaged/));
    expect(card).toHaveTextContent('halugraph-cloud sites rebuild-index');
    expect(card).toHaveTextContent('index.json');
  });

  it('publishing off (the route 404s): no card, nothing else changes', async () => {
    const fake = adminFake();
    fake.state.adminSites = null;
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    await waitFor(() => expect(fake.api.adminSites).toHaveBeenCalled());
    expect(screen.queryByTestId('admin-sites')).toBeNull();
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('nothing published yet', async () => {
    const fake = adminFake();
    fake.state.adminSites = { sites: [], blocks: [], totalBytes: 0, quarantinedBytes: 0, diskFreeBytes: null, diskFreeInodes: null, storage: 'ok' };
    renderAdmin(fake);
    const card = await screen.findByTestId('admin-sites');
    await waitFor(() => expect(card).toHaveTextContent('Nothing is published.'));
    expect(card).toHaveTextContent('unknown');
  });
});
