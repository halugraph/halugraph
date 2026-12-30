import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CloudApiError } from './api';
import { AdminPage } from './AdminPage';
import { DashEnvProvider } from './env';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { FEATURED_REFUSAL_TEXT, FEATURED_TEXT } from '../shared/featured';
import { makeCdKeys, makeFakeCloud, makeMe, makeTestEnv, syncFeatured, type FakeCloud } from './test/fakeCloud';
import type { AdminAiOverview } from '../shared/cloudApi';
import { ADMIN_AI_TEXT } from './AdminPage';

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

  it('(spec §13.3 Sign-up with a CD-Key) accounts that cannot be used are one line; none without a problem', async () => {
    const fake = adminFake();
    fake.state.overview.acl = { ...fake.state.overview.acl, accountsProblem: '/data/gateway/signup.json: damaged' };
    renderAdmin(fake);
    const acl = await screen.findByTestId('acl');
    await waitFor(() => expect(acl).toHaveTextContent('/data/gateway/signup.json: damaged'));
    expect(acl).toHaveTextContent('Valid');
    expect(acl).toHaveTextContent(/accounts made with a CD-Key cannot be used/);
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

  it('(assistants, spec §13.19) counts the connected assistants of a user, and End sessions says that they go; without them neither', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    fake.state.overview.users[0].assistants = 0;
    fake.state.overview.users[1].assistants = 2;
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    expect(userRow('bob')).toHaveTextContent('2 connected assistants');
    for (const login of ['alice', 'carol']) expect(userRow(login)).not.toHaveTextContent(/assistant/);
    await user.click(within(userRow('bob')).getByRole('button', { name: 'End sessions of bob' }));
    expect(await screen.findByRole('dialog', { name: 'End every session of bob?' })).toHaveTextContent('Their assistants are disconnected too.');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(within(userRow('carol')).getByRole('button', { name: 'End sessions of carol' }));
    expect(await screen.findByRole('dialog', { name: 'End every session of carol?' })).not.toHaveTextContent(/assistant/);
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

/**
 * *(featured, spec §13.16 UI: Admin)* The Published sites rows gain a pin toggle first (`admin-site-pin`), the card's
 * title and the owner's shown name; the admin **Unpublish** and **Block** confirmations name the pins they remove; the
 * **Featured works** card shows only while the gateway sends `sites.featured`.
 */
describe('AdminPage — Featured works on Published sites (spec §13.16)', () => {
  const siteRow = (slug: string) => within(screen.getByTestId('admin-sites')).getAllByTestId('admin-site').find((r) => r.getAttribute('data-slug') === slug)!;
  const ready = async () => {
    await screen.findByTestId('admin-sites');
    await waitFor(() => expect(siteRow('my-synth')).toBeDefined());
  };

  it('each row: a pin toggle first, the title and the shown name; pinned works say Unpin, others Pin', async () => {
    renderAdmin(adminFake());
    await ready();
    const synth = siteRow('my-synth');
    const first = synth.querySelector('td');
    expect(within(first!).getByRole('button', { name: 'Unpin alice/my-synth' })).toHaveAttribute('data-testid', 'admin-site-pin');
    // an action button named for what it does (Pin / Unpin), never a toggle whose name flips with aria-pressed (R4-9)
    expect(within(first!).getByRole('button', { name: 'Unpin alice/my-synth' })).not.toHaveAttribute('aria-pressed');
    expect(synth).toHaveTextContent('My synth');
    expect(siteRow('drum-kit')).toHaveTextContent('Drum kit');
    expect(siteRow('drum-kit')).toHaveTextContent('Bob Builder');
    expect(within(siteRow('drum-kit')).getByRole('button', { name: 'Unpin bob/drum-kit' })).toBeEnabled();
    // not servable and not pinned: no toggle to press
    for (const [slug, login] of [['old-demo', 'bob'], ['landing', 'dave']]) expect(within(siteRow(slug)).getByRole('button', { name: `Pin ${login}/${slug}` })).toHaveAttribute('aria-disabled', 'true');
    expect(within(siteRow('free-prizes')).queryByTestId('admin-site-pin')).toBeNull();
    // the slug stays the row's address; the title is a separate line, not a link
    expect(within(synth).getAllByRole('link')).toHaveLength(1);
  });

  it('the toggle unpins (with Undo) and pins again with the live build it shows', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await ready();
    await user.click(within(siteRow('my-synth')).getByRole('button', { name: 'Unpin alice/my-synth' }));
    expect(fake.api.adminUnpinSite).toHaveBeenCalledWith(1001, 'id-my-synth');
    await waitFor(() => expect(within(siteRow('my-synth')).getByRole('button', { name: 'Pin alice/my-synth' })).toBeEnabled());
    expect(await screen.findByTestId('featured-undo')).toHaveTextContent('Unpinned alice/my-synth');
    await user.click(within(siteRow('my-synth')).getByRole('button', { name: 'Pin alice/my-synth' }));
    expect(fake.api.adminPinSite).toHaveBeenCalledWith(1001, 'id-my-synth', { build: '20261001-101500' });
    await waitFor(() => expect(within(siteRow('my-synth')).getByRole('button', { name: 'Unpin alice/my-synth' })).toBeInTheDocument());
    // the new pin goes last
    expect(within(screen.getByTestId('admin-featured')).getAllByTestId('admin-featured-pin').map((p) => p.getAttribute('data-slug'))).toEqual(['drum-kit', 'my-synth']);
  });

  it("the row's Pin is off with the refusal sentence for an owner who opted out", async () => {
    const fake = adminFake();
    fake.state.adminSites!.featured!.pins = [];
    fake.state.adminSites!.sites[0].noFeature = true;
    for (const r of fake.state.adminSites!.sites) delete r.featured;
    const user = userEvent.setup();
    renderAdmin(fake);
    await ready();
    const toggle = within(siteRow('my-synth')).getByRole('button', { name: 'Pin alice/my-synth' });
    // off, yet focusable: the reason is its description, reachable without a mouse (R4-9)
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).not.toBeDisabled();
    expect(toggle).toHaveAccessibleDescription(FEATURED_REFUSAL_TEXT.optedOut('alice'));
    await user.hover(toggle);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(FEATURED_REFUSAL_TEXT.optedOut('alice'));
    await user.click(toggle);
    expect(fake.api.adminPinSite).not.toHaveBeenCalled();
  });

  it("a double click on a row's Unpin unpins once: its second click never pins the live build of a work waiting for approval (R4-2)", async () => {
    const fake = adminFake();
    renderAdmin(fake);
    await ready();
    const toggle = () => within(siteRow('drum-kit')).getByTestId('admin-site-pin');
    expect(fake.state.adminSites!.featured!.pins.find((p) => p.slug === 'drum-kit')!.state).toBe('changed');
    fireEvent.click(toggle(), { detail: 1 });
    await waitFor(() => expect(toggle()).toHaveAccessibleName('Pin bob/drum-kit'));
    fireEvent.click(toggle(), { detail: 2 });
    await act(async () => {});
    expect(fake.api.adminUnpinSite).toHaveBeenCalledTimes(1);
    expect(fake.api.adminPinSite).not.toHaveBeenCalled();
    // a later single click is a Pin the admin meant
    fireEvent.click(toggle(), { detail: 1 });
    await waitFor(() => expect(fake.api.adminPinSite).toHaveBeenCalledWith(1002, 'b0b000000001', { build: '20260930-090000' }));
  });

  it('keyboard: the toggle keeps the focus after Unpin and after Pin (R4-4)', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await ready();
    const toggle = () => within(siteRow('my-synth')).getByTestId('admin-site-pin');
    toggle().focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(toggle()).toHaveAccessibleName('Pin alice/my-synth'));
    await screen.findByTestId('featured-undo');
    expect(document.activeElement).toBe(toggle());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(toggle()).toHaveAccessibleName('Unpin alice/my-synth'));
    expect(document.activeElement).toBe(toggle());
  });

  it("a long shown name in the Owner cell wraps within its width; Size never wraps its unit (R4-8)", async () => {
    const fake = adminFake();
    fake.state.adminSites!.sites[0].artist = 'ألِيس مورو — فنانة الصوت والضوء والحركة في المدينة';
    renderAdmin(fake);
    await ready();
    // the columns: pin, Site, Owner, Size, …
    const [, , owner, size] = siteRow('my-synth').querySelectorAll('td');
    expect(owner).toHaveTextContent('alice');
    expect(getComputedStyle(owner).maxWidth).toBe('220px');
    expect(size).toHaveTextContent(/^12\.4 MB$/);
    expect(getComputedStyle(size).whiteSpace).toBe('nowrap');
  });

  it('the Unpublish confirmation names the pin it removes; afterwards the pin is gone', async () => {
    const fake = adminFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await ready();
    await user.click(within(siteRow('my-synth')).getByTestId('admin-site-unpublish'));
    const confirm = await screen.findByRole('dialog', { name: 'Unpublish https://alice.halugraph.cc/my-synth/?' });
    expect(confirm).toHaveTextContent(FEATURED_TEXT.adminPinned(1, 'halugraph.cc'));
    expect(FEATURED_TEXT.adminPinned(1, 'halugraph.cc')).toBe('Pinned at place 1 on halugraph.cc — this unpins it; only pinning again brings it back.');
    await user.click(within(confirm).getByRole('button', { name: 'Unpublish' }));
    await waitFor(() => expect(within(screen.getByTestId('admin-featured')).getAllByTestId('admin-featured-pin').map((p) => p.getAttribute('data-slug'))).toEqual(['drum-kit']));
    // a work that is not pinned: no such sentence
    await user.click(within(siteRow('old-demo')).getByTestId('admin-site-unpublish'));
    expect(await screen.findByRole('dialog', { name: 'Unpublish bob/old-demo?' })).not.toHaveTextContent('Pinned at place');
  });

  it('the Block confirmation lists every pin of the user', async () => {
    const fake = adminFake();
    const all = fake.state.adminSites!;
    all.sites.push({ ...all.sites[1], projectId: 'b0b000000003', slug: 'loops', url: 'https://bob.halugraph.cc/loops/', title: 'Loops', featured: undefined });
    all.featured!.pins.push({ ...all.featured!.pins[1], projectId: 'b0b000000003', slug: 'loops', state: 'shown', approvedCompile: all.sites[1].compile });
    syncFeatured(all);
    const user = userEvent.setup();
    renderAdmin(fake);
    await ready();
    await user.click(within(siteRow('drum-kit')).getByRole('button', { name: 'Block publishing of bob' }));
    const confirm = await screen.findByRole('dialog', { name: 'Block bob?' });
    const pinsList = within(confirm).getByTestId('admin-confirm-pins');
    expect(within(pinsList).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      `drum-kit: ${FEATURED_TEXT.adminPinned(2, 'halugraph.cc')}`,
      `loops: ${FEATURED_TEXT.adminPinned(3, 'halugraph.cc')}`,
    ]);
    await user.click(within(confirm).getByRole('button', { name: 'Block publishing' }));
    await waitFor(() => expect(within(screen.getByTestId('admin-featured')).getAllByTestId('admin-featured-pin').map((p) => p.getAttribute('data-slug'))).toEqual(['my-synth']));
    // bob has no pins left; alice's one pin is listed alone
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(within(siteRow('my-synth')).getByRole('button', { name: 'Block publishing of alice' }));
    const second = within(await screen.findByRole('dialog', { name: 'Block alice?' })).getByTestId('admin-confirm-pins');
    expect(within(second).getAllByRole('listitem').map((li) => li.textContent)).toEqual([`my-synth: ${FEATURED_TEXT.adminPinned(1, 'halugraph.cc')}`]);
  });

  it('without sites.featured (a gateway without Featured works): no Featured works card, no toggles, no sentences', async () => {
    const fake = adminFake();
    delete fake.state.adminSites!.featured;
    for (const r of fake.state.adminSites!.sites) delete r.featured;
    const user = userEvent.setup();
    renderAdmin(fake);
    await ready();
    expect(screen.queryByTestId('admin-featured')).toBeNull();
    expect(screen.queryByTestId('admin-site-pin')).toBeNull();
    await user.click(within(siteRow('my-synth')).getByTestId('admin-site-unpublish'));
    expect(await screen.findByRole('dialog', { name: 'Unpublish https://alice.halugraph.cc/my-synth/?' })).not.toHaveTextContent('Pinned at place');
  });

  it('a 404 from the sites route (publishing off) hides both cards', async () => {
    const fake = adminFake();
    fake.state.adminSites = null;
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    await waitFor(() => expect(fake.api.adminSites).toHaveBeenCalled());
    expect(screen.queryByTestId('admin-sites')).toBeNull();
    expect(screen.queryByTestId('admin-featured')).toBeNull();
  });
});

/**
 * *(halugraph AI, spec §13.17 Dashboard and admin)* The admin page's **halugraph AI** card (the service, on / off and why, the
 * model, today's totals, the requests charged as reserved, input above the bound, Google's last refusal, where per-user
 * budgets are set; no buttons) and the Users table's **AI today** column. Its title is the Section's: never a `Figure`
 * label, which upper-cases.
 */
describe('(halugraph AI) AdminPage — the halugraph AI card and the AI today column', () => {
  const overviewAi = (extra: Partial<AdminAiOverview> = {}): AdminAiOverview => ({
    service: 'running',
    on: true,
    model: 'gemini-3.8-flash',
    day: '2026-10-01',
    usedMicroUsd: 3_100_000,
    budgetMicroUsd: 15_000_000,
    requests: 212,
    users: 4,
    chargedAsReserved: { requests: 3, microUsd: 390_000 },
    estimateBelowActual: 0,
    ...extra,
  });
  /** null: no `ai` at all (no ai: in cloud.yaml). */
  const aiFake = (ai: AdminAiOverview | null = overviewAi()) => {
    const fake = adminFake();
    if (ai) {
      fake.state.overview.ai = ai;
      fake.state.overview.users[0].ai = { usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, requests: 31, listening: true };
      fake.state.overview.users[1].ai = { usedMicroUsd: 0, budgetMicroUsd: 7_500_000, requests: 0 };
    }
    return fake;
  };
  const aiCard = () => screen.findByTestId('admin-ai');
  const aiCell = (login: string) => within(userRow(login)).getByTestId('admin-user-ai');

  it('running and on: the model, "Today (UTC): $3.10 of $15.00 · 212 requests · 4 users", charged as reserved, input above the bound, the per-user note', async () => {
    renderAdmin(aiFake());
    const card = await aiCard();
    expect(within(card).getByRole('heading', { name: 'halugraph AI' })).toBeInTheDocument();
    expect(card).toHaveTextContent('Service running');
    expect(card).toHaveTextContent('On');
    expect(card).toHaveTextContent('Model: gemini-3.8-flash (Gemini 3.8 Flash)');
    expect(within(card).getByText('gemini-3.8-flash').tagName).toBe('CODE');
    expect(card).toHaveTextContent('Today (UTC): $3.10 of $15.00 · 212 requests · 4 users');
    expect(card).toHaveTextContent('Charged as reserved: 3 requests, $0.39');
    expect(card).toHaveTextContent('Input above the bound: 0');
    expect(card).toHaveTextContent('Per-user budgets: cloud.yaml ai.daily_usd_per_user, or the ACL\'s ai_daily_usd (0 = off for that user, default = the default).');
    expect(within(card).getByText('ai.daily_usd_per_user').tagName).toBe('CODE');
    expect(within(card).getByText('ai_daily_usd').tagName).toBe('CODE');
    expect(within(card).getByRole('progressbar', { name: ADMIN_AI_TEXT.barLabel })).toHaveAttribute('aria-valuenow', String((3_100_000 * 100) / 15_000_000));
    // no buttons in this version
    expect(within(card).queryAllByRole('button')).toEqual([]);
    expect(within(card).queryByRole('alert')).toBeNull();
  });

  it('the use per model: a line for each of several, and with one the card as before', async () => {
    const one = { model: 'gemini-3.8-flash', thinking: 'medium' as const, usedMicroUsd: 3_100_000, requests: 212 };
    const first = renderAdmin(aiFake(overviewAi({ models: [one] })));
    const card = await aiCard();
    expect(card).toHaveTextContent('Model: gemini-3.8-flash (Gemini 3.8 Flash)');
    expect(within(card).queryByTestId('admin-ai-models')).toBeNull();
    (first as unknown as { unmount(): void }).unmount();
    renderAdmin(aiFake(overviewAi({ model: 'gemini-helium', models: [{ ...one, model: 'gemini-helium', usedMicroUsd: 1_900_000, requests: 198 }, { ...one, model: 'gemini-4-carbon', usedMicroUsd: 1_200_000, requests: 14 }] })));
    const lines = within(await aiCard()).getByTestId('admin-ai-models');
    expect(within(lines).getAllByRole('listitem').map((l) => l.textContent)).toEqual(['Gemini Helium · thinking medium · $1.90 · 198 requests', 'Gemini 4 Carbon · thinking medium · $1.20 · 14 requests']);
    expect(await aiCard()).not.toHaveTextContent('Model:');
  });

  it('one request: "1 request · 1 user"', async () => {
    renderAdmin(aiFake(overviewAi({ requests: 1, users: 1, chargedAsReserved: { requests: 1, microUsd: 123_072 } })));
    const card = await aiCard();
    expect(card).toHaveTextContent('· 1 request · 1 user');
    expect(card).toHaveTextContent('Charged as reserved: 1 request, $0.12');
  });

  it('the service does not answer: says how to look (systemctl status halugraph-ai); no totals it cannot know, no second "off" line', async () => {
    renderAdmin(aiFake(overviewAi({ service: 'unreachable', on: false, reason: 'the halugraph AI service does not answer', usedMicroUsd: 0, requests: 0, users: 0, chargedAsReserved: { requests: 0, microUsd: 0 } })));
    const card = await aiCard();
    expect(card).toHaveTextContent('Service does not answer (systemctl status halugraph-ai)');
    expect(within(card).getByText('systemctl status halugraph-ai').tagName).toBe('CODE');
    expect(card).toHaveAttribute('data-on', 'false');
    expect(within(card).getByText('Off')).toBeInTheDocument();
    expect(card).not.toHaveTextContent('Today (UTC)');
    expect(card).not.toHaveTextContent('Charged as reserved');
    expect(card).not.toHaveTextContent('Input above the bound');
    expect(within(card).queryByRole('progressbar')).toBeNull();
    expect(within(card).queryByRole('alert')).toBeNull();
    expect(card).toHaveTextContent('gemini-3.8-flash (Gemini 3.8 Flash)');
  });

  it('off with its reason (e.g. no price for the model today)', async () => {
    renderAdmin(aiFake(overviewAi({ on: false, reason: 'no price for gemini-3.8-flash on 2026-10-01' })));
    const card = await aiCard();
    expect(card).toHaveTextContent('Service running');
    expect(card).toHaveTextContent('Off: no price for gemini-3.8-flash on 2026-10-01');
    expect(within(card).getByRole('alert')).toHaveTextContent('Off: no price for gemini-3.8-flash on 2026-10-01');
  });

  it("Google's last refusal with its time, and input above the bound > 0 is a warning to report", async () => {
    renderAdmin(aiFake(overviewAi({ estimateBelowActual: 2, upstreamProblem: { at: '2026-10-01T11:55:00Z', text: 'Google refused the site\'s key (403 PERMISSION_DENIED)' } })));
    const card = await aiCard();
    expect(card).toHaveTextContent(`Input above the bound: 2 — ${ADMIN_AI_TEXT.belowActual}`);
    expect(card).toHaveTextContent("Google, 5 min ago: Google refused the site's key (403 PERMISSION_DENIED)");
  });

  it('the Users table gets "AI today": "$0.42 / $5.00" and the requests; "—" without a budget; a running workspace the broker does not listen for is named', async () => {
    const fake = aiFake();
    fake.state.overview.users[1].ai = { usedMicroUsd: 0, budgetMicroUsd: 7_500_000, requests: 0, listening: false };
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    expect(within(screen.getByTestId('users')).getByRole('columnheader', { name: 'AI today' })).toBeInTheDocument();
    expect(aiCell('alice')).toHaveTextContent('$0.42 / $5.00');
    expect(aiCell('alice')).toHaveTextContent('31 requests');
    expect(aiCell('alice')).not.toHaveTextContent('not listening');
    expect(aiCell('bob')).toHaveTextContent('$0.00 / $7.50');
    expect(aiCell('bob')).toHaveTextContent('not listening');
    expect(aiCell('carol')).toHaveTextContent('—');
  });

  it('no overview.ai (no ai: in cloud.yaml): no card and no column', async () => {
    renderAdmin(aiFake(null));
    await screen.findAllByTestId('admin-user');
    expect(screen.queryByTestId('admin-ai')).toBeNull();
    expect(within(screen.getByTestId('users')).queryByRole('columnheader', { name: 'AI today' })).toBeNull();
    expect(screen.queryAllByTestId('admin-user-ai')).toEqual([]);
  });

  it('no element whose text holds "halugraph AI" is upper-cased or capitalized (itself or by an ancestor), and none says "Halugraph AI"', async () => {
    renderAdmin(aiFake(overviewAi({ service: 'unreachable', on: false, reason: 'the halugraph AI service does not answer' })));
    const card = await aiCard();
    const holders = [...document.body.querySelectorAll<HTMLElement>('*')].filter((el) => el.textContent?.includes('halugraph AI'));
    expect(holders.length).toBeGreaterThan(0);
    for (const el of holders) {
      for (let x: HTMLElement | null = el; x; x = x.parentElement) {
        expect(getComputedStyle(x).textTransform, `${el.outerHTML.slice(0, 100)} (via ${x.tagName})`).not.toMatch(/uppercase|capitalize/);
      }
    }
    expect(document.body.textContent).not.toMatch(/Halugraph AI|HALUGRAPH AI/);
    expect(card).toBeInTheDocument();
  });
});

describe('the CD-Keys card (spec §13.3 Sign-up with a CD-Key)', () => {
  const withKeys = (keys = makeCdKeys()) => {
    const fake = adminFake();
    fake.state.cdKeys = keys;
    return fake;
  };

  it('one line per batch, opened to its keys; view only', async () => {
    const user = userEvent.setup();
    renderAdmin(withKeys());
    const card = await screen.findByTestId('admin-cdkeys');
    expect(card).toHaveTextContent('Sign-up open');
    const friends = within(card).getByRole('button', { name: 'friends-1 · friends · 2 of 4 used · 1 revoked · made 2026-09-20' });
    const test = within(card).getByRole('button', { name: 'test-1 · test · 0 of 1 used · made 2026-09-01 · expired 2026-09-30' });
    expect(within(card).getAllByRole('button')).toEqual([friends, test]);
    expect(within(card).queryByRole('table')).toBeNull();
    expect(friends).toHaveAttribute('aria-expanded', 'false');
    await user.click(friends);
    expect(friends).toHaveAttribute('aria-expanded', 'true');
    const table = within(card).getByRole('table', { name: 'Keys of friends-1' });
    expect(friends.getAttribute('aria-controls')).toBe(table.closest('[id]')!.id);
    expect(within(table).getAllByRole('columnheader').map((c) => c.textContent)).toEqual(['#', 'State', 'Used by', 'When']);
    expect(within(table).getAllByTestId('admin-cdkey').map((r) => r.textContent)).toEqual(['1usedbob2 days ago', '2usednewcomer1 h ago', '3revoked——', '4unused——']);
    expect(within(card).queryAllByRole('link')).toEqual([]);
    await user.click(friends);
    await waitFor(() => expect(within(card).queryByRole('table')).toBeNull());
  });

  it('closed, without keys, and with a file that cannot be used', async () => {
    const fake = withKeys(makeCdKeys({ open: false, batches: [] }));
    const { unmount } = renderAdmin(fake);
    const card = await screen.findByTestId('admin-cdkeys');
    expect(card).toHaveTextContent('Sign-up closed');
    expect(card).toHaveTextContent('No CD-Keys yet.');
    unmount();
    renderAdmin(withKeys({ open: true, problem: '/data/gateway/signup.json: damaged', batches: [] }));
    const bad = await screen.findByTestId('admin-cdkeys');
    expect(within(bad).getByRole('alert')).toHaveTextContent('/data/gateway/signup.json: damaged');
    expect(bad).not.toHaveTextContent('No CD-Keys yet.');
  });

  it('no card without signup: (404); another failure says so and can be tried again', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAdmin(adminFake());
    await screen.findAllByTestId('admin-user');
    expect(screen.queryByTestId('admin-cdkeys')).toBeNull();
    expect(screen.queryByText(/CD-Keys/)).toBeNull();
    unmount();
    const fake = withKeys();
    fake.failNext('adminCdKeys', new CloudApiError(500, 'internal error'));
    renderAdmin(fake);
    const alert = (await screen.findByText(/Could not load the CD-Keys: internal error/)).closest('[role="alert"]') as HTMLElement;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('admin-cdkeys')).toBeInTheDocument();
  });

  it('the users table names the key a login signed up with', async () => {
    const fake = adminFake();
    fake.state.overview.users[1].cdKey = { batch: 'friends-1', n: 17 };
    renderAdmin(fake);
    await screen.findAllByTestId('admin-user');
    expect(userRow('bob')).toHaveTextContent('CD-Key friends-1 #17');
    expect(userRow('alice')).not.toHaveTextContent('CD-Key');
  });
});
