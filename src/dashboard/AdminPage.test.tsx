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
