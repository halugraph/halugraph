/**
 * The phone form (spec §13.6 "Phone layout"): the setting is in both forms and followed from another tab; the dashboard's and
 * the admin page's screens; a project opens with one tap on its row; its menu is a sheet; Back closes a sheet and a dialog.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ALLOW_ZOOM_KEY } from '../../shared/pageZoom';
import { PHONE_LAYOUT_KEY } from '../../shared/phoneLayout';
import { AdminPage } from '../AdminPage';
import { DashboardPage } from '../DashboardPage';
import { DashEnvProvider } from '../env';
import { makeFakeCloud, makeTestEnv, type FakeCloud } from '../test/fakeCloud';
import { ThemeModeProvider } from '../themeMode';
import { ToastProvider } from '../toast';

function renderPage(page: React.ReactNode, fake: FakeCloud = makeFakeCloud()) {
  render(
    <ThemeModeProvider initial="dark">
      <DashEnvProvider env={makeTestEnv(fake)}>
        <ToastProvider>{page}</ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>,
  );
  return fake;
}
const nav = () => screen.getByRole('navigation', { name: 'Screens' });
const tab = (name: RegExp) => within(nav()).getByRole('button', { name });
const loaded = () => screen.findAllByTestId('project-row');

beforeEach(() => localStorage.setItem(PHONE_LAYOUT_KEY, 'always'));
afterEach(() => localStorage.removeItem(PHONE_LAYOUT_KEY));

describe('the Phone layout setting', () => {
  it('is on the desktop page, changes the form at once, keeps Settings in sight and can be taken back', async () => {
    localStorage.removeItem(PHONE_LAYOUT_KEY);
    const user = userEvent.setup();
    renderPage(<DashboardPage login="alice" />);
    await loaded();
    expect(screen.queryByRole('navigation', { name: 'Screens' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Automatic' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: 'Always' }));
    expect(localStorage.getItem(PHONE_LAYOUT_KEY)).toBe('always');
    expect(tab(/^Settings/)).toHaveAttribute('aria-current');
    await user.click(screen.getByRole('radio', { name: 'Automatic' }));
    expect(localStorage.getItem(PHONE_LAYOUT_KEY)).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Screens' })).toBeNull();
  });

  it('follows a choice made in another tab', async () => {
    renderPage(<DashboardPage login="alice" />);
    await loaded();
    expect(nav()).toBeInTheDocument();
    localStorage.setItem(PHONE_LAYOUT_KEY, 'never');
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key: PHONE_LAYOUT_KEY, newValue: 'never' })));
    expect(screen.queryByRole('navigation', { name: 'Screens' })).toBeNull();
  });
});

describe('a resized window', () => {
  const realMedia = window.matchMedia;
  let narrow = false;
  beforeEach(() => {
    localStorage.removeItem(PHONE_LAYOUT_KEY);
    narrow = false;
    window.matchMedia = ((q: string) => ({ ...realMedia(q), matches: q === '(max-width: 767.98px)' && narrow })) as typeof window.matchMedia;
  });
  afterEach(() => void (window.matchMedia = realMedia));
  const resize = (to: boolean) =>
    act(() => {
      narrow = to;
      window.dispatchEvent(new Event('resize'));
    });

  it('keeps what is typed in the cards, and the focus', async () => {
    const user = userEvent.setup();
    const fake = makeFakeCloud();
    fake.state.me.passwordChange = true;
    renderPage(<DashboardPage login="alice" />, fake);
    await loaded();
    const field = () => screen.getByLabelText('Current password', { selector: 'input' });
    await user.type(field(), 'half');
    const before = field();
    resize(true);
    expect(nav()).toBeInTheDocument();
    expect(field()).toBe(before);
    resize(false);
    expect(field()).toBe(before);
    expect(field()).toHaveValue('half');
    expect(field()).toHaveFocus();
  });

  it('with Never on a phone a button in the top bar leads to the setting', async () => {
    const user = userEvent.setup();
    localStorage.setItem(PHONE_LAYOUT_KEY, 'never');
    renderPage(<DashboardPage login="alice" />);
    await loaded();
    expect(screen.queryByTestId('phone-layout-button')).toBeNull();
    resize(true);
    await user.click(screen.getByTestId('phone-layout-button'));
    expect(screen.getByRole('radio', { name: 'Never' })).toHaveFocus();
    await user.click(screen.getByRole('radio', { name: 'Automatic' }));
    expect(nav()).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Automatic' })).toHaveFocus();
    expect(screen.queryByTestId('phone-layout-button')).toBeNull();
  });
});

describe('Allow zoom', () => {
  it('the phone form does not zoom until it is on; the desktop form always may', async () => {
    const user = userEvent.setup();
    const locked = () => document.documentElement.style.touchAction !== '';
    renderPage(<DashboardPage login="alice" />);
    await loaded();
    expect(locked()).toBe(true);
    await user.click(tab(/^Settings/));
    const zoom = screen.getByRole('switch', { name: 'Allow zoom' });
    expect(zoom).not.toBeChecked();
    await user.click(zoom);
    expect(locked()).toBe(false);
    expect(localStorage.getItem(ALLOW_ZOOM_KEY)).toBe('1');
    await user.click(zoom);
    expect(localStorage.getItem(ALLOW_ZOOM_KEY)).toBeNull();
    expect(locked()).toBe(true);
    await user.click(screen.getByRole('radio', { name: 'Never' }));
    expect(locked()).toBe(false);
  });
});

describe('the dashboard on a phone', () => {
  it('starts with the projects and New project; the other cards are one tap away', async () => {
    const user = userEvent.setup();
    renderPage(<DashboardPage login="alice" />);
    await loaded();
    expect(tab(/^Projects/)).toHaveAttribute('aria-current');
    expect(screen.getAllByRole('button', { name: 'New project' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Restart workspace' })).toBeNull();
    await user.click(tab(/^Workspace/));
    expect(screen.getByRole('button', { name: 'Restart workspace' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'New project' })).toBeNull();
    await user.click(tab(/^Settings/));
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible();
  });

  it('a row opens its project; Back closes its menu and then a dialog, and stays on the page', async () => {
    const user = userEvent.setup();
    renderPage(<DashboardPage login="alice" />);
    const row = (await loaded()).find((r) => r.dataset.slug === 'my-synth')!;
    expect(within(row).getAllByRole('link')[0]).toHaveAttribute('href', 'https://halugraph.com/alice/my-synth/');
    await user.click(within(row).getByRole('button', { name: 'More actions for my-synth' }));
    expect(await screen.findByRole('menuitem', { name: 'Rename…' })).toBeVisible();
    await waitFor(() => expect(history.state?.hlgDepth).toBe(1));
    act(() => history.back());
    await waitFor(() => expect(screen.queryByRole('menuitem')).toBeNull());
    await user.click(await screen.findByRole('button', { name: 'New project' })); // the page is hidden until the sheet is gone
    await screen.findByRole('dialog', { name: 'New project' });
    await waitFor(() => expect(history.state?.hlgDepth).toBe(1));
    act(() => history.back());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(tab(/^Projects/)).toHaveAttribute('aria-current');
  });

  it('Back on another screen returns to the projects', async () => {
    const user = userEvent.setup();
    renderPage(<DashboardPage login="alice" />);
    await loaded();
    await user.click(tab(/^Settings/));
    await waitFor(() => expect(history.state?.hlgDepth).toBe(1));
    act(() => history.back());
    await waitFor(() => expect(tab(/^Projects/)).toHaveAttribute('aria-current'));
  });
});

describe('the viewport tag', () => {
  it('reaches under a notch in the phone form only', async () => {
    const meta = document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'viewport', content: 'width=device-width' }));
    try {
      const user = userEvent.setup();
      renderPage(<DashboardPage login="alice" />);
      await loaded();
      expect(meta.content).toContain('viewport-fit=cover');
      await user.click(tab(/^Settings/));
      await user.click(screen.getByRole('radio', { name: 'Never' }));
      expect(meta.content).toBe('width=device-width');
    } finally {
      meta.remove();
    }
  });
});

describe('the admin page on a phone', () => {
  it('has its cards on four screens and names each value of a user', async () => {
    const user = userEvent.setup();
    renderPage(<AdminPage />);
    await user.click(await waitFor(() => tab(/^Users/)));
    const rows = await screen.findAllByTestId('admin-user');
    expect(rows[0].querySelector('td[data-label="Storage"]')).not.toBeNull();
    await user.click(tab(/^Audit log/));
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeVisible();
  });
});
