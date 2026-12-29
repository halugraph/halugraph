/**
 * *(featured, spec §13.16 UI: Admin: the Featured works card)* The admin page's **Featured works** card against the fake
 * gateway's fuller scene (`makeFeaturedScene`): the header and the apex's state, each pin (thumbnail or "text card",
 * position, Hero, title, artist, homepage, size, scripts, who pinned and approved it, a hidden pin's state, a waiting
 * build), **Approve** (`{approve: true, build}`), **Move up** / **Move down** / **Move to…** / **Make hero** (`{at}` only),
 * **Unpin** with **Undo** (`{at, build}`), the search with **Pin** and its refusals.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AdminSitesResponse } from '../shared/cloudApi';
import { FEATURED_REFUSAL_TEXT, FEATURED_STATE_TEXT, FEATURED_TEXT, homepageLabel } from '../shared/featured';
import { CloudApiError, adminCardPictureUrl } from './api';
import { AdminPage } from './AdminPage';
import { DashEnvProvider } from './env';
import { FEATURED_CARD_TEXT, featuredDomain, pinRefusal, publicOriginOf, rowFeaturedState } from './FeaturedCard';
import { formatDateTime } from './format';
import { PHONE_LAYOUT_KEY } from '../shared/phoneLayout';
import { DASH_LABELS } from './labels';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { FEATURED_URL, PUBLISH_DOMAIN, makeFakeCloud, makeFeaturedScene, makeMe, makeTestEnv, syncFeatured, type FakeCloud } from './test/fakeCloud';

const D = PUBLISH_DOMAIN;

function renderAdmin(fake: FakeCloud) {
  const env = makeTestEnv(fake, { location: { pathname: '/_/admin/', search: '', host: 'halugraph.com' } });
  return render(
    <ThemeModeProvider initial="dark">
      <DashEnvProvider env={env}>
        <ToastProvider>
          <AdminPage />
        </ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>,
  );
}

function sceneFake(change?: (s: AdminSitesResponse) => void): FakeCloud {
  const fake = makeFakeCloud({ me: makeMe() });
  fake.state.me.user.role = 'admin';
  fake.state.adminSites = makeFeaturedScene();
  change?.(fake.state.adminSites);
  syncFeatured(fake.state.adminSites);
  return fake;
}

const card = () => screen.getByTestId('admin-featured');
const pins = () => within(card()).getAllByTestId('admin-featured-pin');
const pin = (slug: string) => pins().find((p) => p.getAttribute('data-slug') === slug)!;
const slugs = () => pins().map((p) => p.getAttribute('data-slug'));
const loaded = async () => {
  await screen.findByTestId('admin-featured');
  await waitFor(() => expect(pins().length).toBeGreaterThan(0));
};
const row = (fake: FakeCloud, login: string) => fake.state.adminSites!.sites.find((r) => r.login === login)!;
const button = (slug: string, label: string, login: string) => within(pin(slug)).getByRole('button', { name: `${label} ${login}/${slug}` });

describe('FeaturedCard (spec §13.16 Admin: the Featured works card)', () => {
  it('sits under Published sites: N shown of M, K waiting for approval, Open <d> in a new tab, and "Shown at <d>"', async () => {
    renderAdmin(sceneFake());
    await loaded();
    expect(card()).toHaveAccessibleName(DASH_LABELS.featuredWorks);
    expect(card()).toHaveTextContent('4 shown of 50 · 1 waiting for approval');
    const open = within(card()).getByRole('link', { name: `Open ${D}` });
    expect(open).toHaveAttribute('href', FEATURED_URL);
    expect(open).toHaveAttribute('target', '_blank');
    expect(open).toHaveAttribute('rel', 'noopener noreferrer');
    expect(card()).toHaveTextContent(`Shown at ${D}`);
    // between Published sites and the audit log
    const order = [...document.querySelectorAll('[data-testid="admin-sites"], [data-testid="admin-featured"], [data-testid="audit"]')].map((e) => e.getAttribute('data-testid'));
    expect(order).toEqual(['admin-sites', 'admin-featured', 'audit']);
  });

  it('lists the pins in file order with their position; Hero on place 1; thumbnails from the card-picture route, else "text card"', async () => {
    const fake = sceneFake();
    renderAdmin(fake);
    await loaded();
    expect(slugs()).toEqual(['neon-synth', 'drum-kit', 'granular', 'landing', 'tiles', 'noise']);
    expect(pins().map((p) => within(p).getByTestId('admin-featured-position').textContent)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(within(pin('neon-synth')).getByText(FEATURED_CARD_TEXT.hero)).toBeInTheDocument();
    for (const s of ['drum-kit', 'granular', 'landing', 'tiles', 'noise']) expect(within(pin(s)).queryByText(FEATURED_CARD_TEXT.hero)).toBeNull();
    const img = within(pin('neon-synth')).getByRole('img', { name: 'Link-preview picture of alice/neon-synth' });
    expect(img).toHaveAttribute('src', adminCardPictureUrl(1001, row(fake, 'alice').projectId, row(fake, 'alice').compile));
    expect(within(pin('drum-kit')).queryByRole('img')).toBeNull();
    expect(pin('drum-kit')).toHaveTextContent(FEATURED_CARD_TEXT.textCard);
  });

  it('each pin: the title linked to the work (a new tab, no opener or referrer), "by <name> (<login>)", the homepage (nofollow ugc), the size, scripts, who pinned and approved it', async () => {
    renderAdmin(sceneFake());
    await loaded();
    const hero = pin('neon-synth');
    const title = within(hero).getByRole('link', { name: 'Neon synth ✨' });
    expect(title).toHaveAttribute('href', `https://alice.${D}/neon-synth/`);
    expect(title).toHaveAttribute('target', '_blank');
    expect(title).toHaveAttribute('rel', 'noopener noreferrer');
    expect(hero).toHaveTextContent('by Alice Moreau (alice)');
    const home = within(hero).getByRole('link', { name: homepageLabel('https://alice.example/works') });
    expect(home).toHaveAttribute('href', 'https://alice.example/works');
    expect(home.getAttribute('rel')?.split(' ').sort()).toEqual(['noopener', 'noreferrer', 'nofollow', 'ugc'].sort());
    expect(home).toHaveAttribute('target', '_blank');
    expect(hero).toHaveTextContent('30 MB');
    expect(hero).toHaveTextContent('every visitor loads 30 MB');
    expect(hero).toHaveTextContent('Loads scripts from cdn.jsdelivr.net');
    expect(hero).toHaveTextContent('pinned by alice 1 day ago');
    expect(hero).toHaveTextContent('approved by alice 30 min ago');
    // bob: the shown name is the login, a description, no warning (not the hero, small)
    expect(pin('drum-kit')).toHaveTextContent('by bob');
    expect(pin('drum-kit')).not.toHaveTextContent('by bob (bob)');
    expect(pin('drum-kit')).toHaveTextContent('Eight pads and a sequencer.');
    expect(pin('drum-kit')).not.toHaveTextContent('every visitor loads');
    expect(pin('drum-kit')).not.toHaveTextContent('Loads scripts');
    expect(pin('tiles')).toHaveTextContent(FEATURED_CARD_TEXT.profileChanged);
    expect(pin('neon-synth')).not.toHaveTextContent(FEATURED_CARD_TEXT.profileChanged);
  });

  it('a hero of 20 MiB or less gets no warning', async () => {
    renderAdmin(sceneFake((s) => (s.featured!.pins[0].bytes = 20 * 2 ** 20)));
    await loaded();
    expect(pin('neon-synth')).toHaveTextContent('20 MB');
    expect(pin('neon-synth')).not.toHaveTextContent('every visitor loads');
  });

  it("a hidden pin says its state and when the sweep unpins it; a waiting one names both builds and offers Approve (it and a shown pin whose profile changed, only they)", async () => {
    renderAdmin(sceneFake());
    await loaded();
    const gone = pin('granular');
    expect(gone).toHaveTextContent(FEATURED_STATE_TEXT.access);
    expect(gone).toHaveTextContent(`unpinned at ${formatDateTime('2026-10-01T12:06:00Z')} unless that changes`);
    expect(within(gone).queryByRole('link', { name: 'Granular clouds' })).toBeNull();
    expect(gone).toHaveTextContent('Granular clouds');
    const waiting = pin('landing');
    expect(waiting).toHaveTextContent('waiting for approval: build 20261001-090000 (approved: 20260925-100000)');
    expect(button('landing', DASH_LABELS.approve, 'dave')).toBeEnabled();
    // (lead decision D1) a shown pin whose artist profile changed since approved: Approve looks again
    expect(button('tiles', DASH_LABELS.approve, 'erin')).toBeEnabled();
    for (const s of ['neon-synth', 'drum-kit', 'granular', 'noise']) expect(within(pin(s)).queryByRole('button', { name: new RegExp(`^${DASH_LABELS.approve} `) })).toBeNull();
  });

  it('(D1) Approve on a shown pin whose artist profile changed sends {approve: true, build} with its build: approved again, the note goes', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    expect(pin('tiles')).toHaveTextContent('approved by alice 1 day ago');
    await user.click(button('tiles', DASH_LABELS.approve, 'erin'));
    expect(fake.api.adminPinSite).toHaveBeenCalledWith(1005, row(fake, 'erin').projectId, { approve: true, build: '20261001-101500' });
    await waitFor(() => expect(pin('tiles')).not.toHaveTextContent(FEATURED_CARD_TEXT.profileChanged));
    expect(pin('tiles')).toHaveTextContent('approved by alice just now');
    expect(within(pin('tiles')).queryByRole('button', { name: `${DASH_LABELS.approve} erin/tiles` })).toBeNull();
    expect(await screen.findByTestId('toast')).toHaveTextContent('Approved build 20261001-101500 of erin/tiles');
    expect(card()).toHaveTextContent('4 shown of 50 · 1 waiting for approval');
  });

  it('a thumbnail names the build it shows: after a republish its address changes, so the browser loads the new picture (R4-1)', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    const pid = row(fake, 'erin').projectId;
    const img = () => within(pin('tiles')).getByRole('img', { name: 'Link-preview picture of erin/tiles' });
    const gina = () => within(card()).getByRole('img', { name: 'Link-preview picture of gina/bloom' });
    expect(img()).toHaveAttribute('src', adminCardPictureUrl(1005, pid, '20261001-101500'));
    // erin republishes (the pin waits for the new build), and so does gina (unpinned: the search's Pin takes the new one)
    const tiles = fake.state.adminSites!.featured!.pins.find((p) => p.login === 'erin')!;
    Object.assign(tiles, { compile: '20261009-120000', state: 'changed' });
    row(fake, 'erin').compile = '20261009-120000';
    row(fake, 'gina').compile = '20261009-121500';
    // the next list (any answer is the new list; here a move of another pin)
    await user.click(button('neon-synth', DASH_LABELS.moveDown, 'alice'));
    await waitFor(() => expect(img()).toHaveAttribute('src', adminCardPictureUrl(1005, pid, '20261009-120000')));
    expect(gina()).toHaveAttribute('src', adminCardPictureUrl(1007, row(fake, 'gina').projectId, '20261009-121500'));
    expect(pin('tiles')).toHaveTextContent('waiting for approval: build 20261009-120000 (approved: 20261001-101500)');
    await user.click(button('tiles', DASH_LABELS.approve, 'erin'));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1005, pid, { approve: true, build: '20261009-120000' });
  });

  it('the second click of a double click does nothing: it never unpins or moves the pin that took the place under the pointer (R4-3)', async () => {
    const fake = sceneFake();
    renderAdmin(fake);
    await loaded();
    fireEvent.click(button('tiles', DASH_LABELS.unpin, 'erin'), { detail: 1 });
    await waitFor(() => expect(slugs()).not.toContain('tiles'));
    // frank's row moved up into erin's place: the double click's second click lands on it
    fireEvent.click(button('noise', DASH_LABELS.unpin, 'frank'), { detail: 2 });
    fireEvent.click(button('noise', DASH_LABELS.makeHero, 'frank'), { detail: 2 });
    fireEvent.click(button('landing', DASH_LABELS.approve, 'dave'), { detail: 3 });
    fireEvent.click(within(card()).getByRole('button', { name: 'Pin gina/bloom' }), { detail: 2 });
    await act(async () => {});
    expect(fake.api.adminUnpinSite).toHaveBeenCalledTimes(1);
    expect(fake.api.adminPinSite).not.toHaveBeenCalled();
    expect(slugs()).toEqual(['neon-synth', 'drum-kit', 'granular', 'landing', 'noise']);
    // a key press (detail 0) and a single click still act
    fireEvent.click(button('noise', DASH_LABELS.makeHero, 'frank'), { detail: 0 });
    await waitFor(() => expect(slugs()[0]).toBe('noise'));
    fireEvent.click(within(card()).getByRole('button', { name: 'Pin gina/bloom' }), { detail: 1 });
    await waitFor(() => expect(slugs()).toContain('bloom'));
  });

  it('a click while a pin request runs sends nothing, on the card and on the Published sites toggles', async () => {
    const fake = sceneFake();
    let answer: () => void = () => {};
    const real = fake.api.adminPinSite.getMockImplementation()!;
    fake.api.adminPinSite.mockImplementationOnce((...a: Parameters<typeof real>) => new Promise((resolve) => (answer = () => resolve(real(...a)))));
    renderAdmin(fake);
    await loaded();
    fireEvent.click(button('neon-synth', DASH_LABELS.moveDown, 'alice'));
    fireEvent.click(button('tiles', DASH_LABELS.unpin, 'erin'));
    fireEvent.click(within(card()).getByRole('button', { name: 'Pin gina/bloom' }));
    const sites = screen.getByTestId('admin-sites');
    fireEvent.click(within(sites).getByRole('button', { name: 'Unpin frank/noise' }));
    await act(async () => {});
    expect(fake.api.adminPinSite).toHaveBeenCalledTimes(1);
    expect(fake.api.adminUnpinSite).not.toHaveBeenCalled();
    await act(async () => answer());
    await waitFor(() => expect(slugs()[1]).toBe('neon-synth'));
    fireEvent.click(button('tiles', DASH_LABELS.unpin, 'erin'));
    await waitFor(() => expect(slugs()).not.toContain('tiles'));
  });

  it('keyboard: focus stays on the action after the answer, else the nearest action of the same pin that is on (never Unpin) (R4-4)', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    // Move down: the row moves, the button keeps the focus
    button('neon-synth', DASH_LABELS.moveDown, 'alice').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(slugs()[1]).toBe('neon-synth'));
    await waitFor(() => expect(document.activeElement).toBe(button('neon-synth', DASH_LABELS.moveDown, 'alice')));
    // Make hero: first now, so Make hero and Move up are off; the next one on is Unpin — skipped for Move to…
    button('noise', DASH_LABELS.makeHero, 'frank').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(slugs()[0]).toBe('noise'));
    await waitFor(() => expect(document.activeElement).toBe(button('noise', DASH_LABELS.moveTo, 'frank')));
    // Approve goes away: the pin's next action
    button('landing', DASH_LABELS.approve, 'dave').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(pin('landing')).queryByRole('button', { name: `${DASH_LABELS.approve} dave/landing` })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(button('landing', DASH_LABELS.moveUp, 'dave')));
    // Move down to the end: Move down is off, the next one is Move to…
    expect(slugs()).toEqual(['noise', 'drum-kit', 'neon-synth', 'granular', 'landing', 'tiles']);
    button('landing', DASH_LABELS.moveDown, 'dave').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(slugs().at(-1)).toBe('landing'));
    await waitFor(() => expect(document.activeElement).toBe(button('landing', DASH_LABELS.moveTo, 'dave')));
  });

  it('keyboard: after an Unpin the focus is on Undo, which stays while focused; after Undo, on the pin again (R4-4)', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    button('tiles', DASH_LABELS.unpin, 'erin').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(slugs()).not.toContain('tiles'));
    const undo = within(await screen.findByTestId('featured-undo')).getByRole('button', { name: FEATURED_CARD_TEXT.undo });
    await waitFor(() => expect(document.activeElement).toBe(undo));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(slugs()).toContain('tiles'));
    await waitFor(() => expect(document.activeElement).toBe(button('tiles', DASH_LABELS.unpin, 'erin')));
  });

  it('Pin is refused while featured.json is damaged, with that reason (R4-6)', () => {
    const f = makeFeaturedScene().featured!;
    const gina = makeFeaturedScene().sites.find((r) => r.login === 'gina')!;
    expect(pinRefusal(gina, { ...f, storage: 'damaged' })).toBe(FEATURED_CARD_TEXT.pinDamaged);
    expect(FEATURED_CARD_TEXT.pinDamaged).toBe("featured.json is damaged — pins can't change until it is repaired");
    // can't tell: the route answers what it can (the ACL or the site storage), so Pin stays on
    expect(pinRefusal(gina, { ...f, storage: 'unknown' })).toBeNull();
  });

  it('Approve sends {approve: true, build} with the live build it shows; the work is shown again', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    await user.click(button('landing', DASH_LABELS.approve, 'dave'));
    expect(fake.api.adminPinSite).toHaveBeenCalledWith(1004, row(fake, 'dave').projectId, { approve: true, build: '20261001-090000' });
    await waitFor(() => expect(card()).toHaveTextContent('5 shown of 50'));
    expect(card()).not.toHaveTextContent('waiting for approval');
    expect(within(pin('landing')).queryByRole('button', { name: `${DASH_LABELS.approve} dave/landing` })).toBeNull();
    expect(await screen.findByTestId('toast')).toHaveTextContent('Approved build 20261001-090000 of dave/landing');
  });

  it('Approve after another republish: 409 build-changed says so and nothing changes', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    row(fake, 'dave').compile = '20261001-113000'; // republished since the page loaded
    await user.click(button('landing', DASH_LABELS.approve, 'dave'));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1004, row(fake, 'dave').projectId, { approve: true, build: '20261001-090000' });
    expect(await screen.findByTestId('toast')).toHaveTextContent(FEATURED_REFUSAL_TEXT.buildChanged('dave', 'landing'));
    expect(card()).toHaveTextContent('1 waiting for approval');
  });

  it('Move up, Move down and Make hero send only {at} — moving never approves: a waiting pin stays waiting', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    expect(button('neon-synth', DASH_LABELS.moveUp, 'alice')).toBeDisabled();
    expect(button('neon-synth', DASH_LABELS.makeHero, 'alice')).toBeDisabled();
    expect(button('noise', DASH_LABELS.moveDown, 'frank')).toBeDisabled();
    await user.click(button('landing', DASH_LABELS.moveUp, 'dave'));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1004, row(fake, 'dave').projectId, { at: 3 });
    await waitFor(() => expect(slugs()).toEqual(['neon-synth', 'drum-kit', 'landing', 'granular', 'tiles', 'noise']));
    expect(pin('landing')).toHaveTextContent('waiting for approval: build 20261001-090000 (approved: 20260925-100000)');
    expect(button('landing', DASH_LABELS.approve, 'dave')).toBeEnabled();
    await user.click(button('neon-synth', DASH_LABELS.moveDown, 'alice'));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1001, row(fake, 'alice').projectId, { at: 2 });
    await waitFor(() => expect(slugs()[1]).toBe('neon-synth'));
    await user.click(button('noise', DASH_LABELS.makeHero, 'frank'));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1006, row(fake, 'frank').projectId, { at: 1 });
    await waitFor(() => expect(slugs()[0]).toBe('noise'));
    expect(within(pin('noise')).getByText(FEATURED_CARD_TEXT.hero)).toBeInTheDocument();
    for (const [, , req] of fake.api.adminPinSite.mock.calls) expect(Object.keys(req)).toEqual(['at']);
  });

  it('a Move or an Approve of a pin another admin unpinned meanwhile: 409 pins-changed in the toast, never a new pin of the live build', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    // another admin unpins erin's and dave's works; this page still shows them
    fake.state.adminSites!.featured!.pins = fake.state.adminSites!.featured!.pins.filter((p) => p.login !== 'erin' && p.login !== 'dave');
    syncFeatured(fake.state.adminSites!);
    await user.click(button('tiles', DASH_LABELS.moveUp, 'erin'));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1005, row(fake, 'erin').projectId, { at: 4 });
    expect(await screen.findByTestId('toast')).toHaveTextContent(FEATURED_REFUSAL_TEXT.pinsChanged('erin', 'tiles'));
    expect(fake.state.adminSites!.featured!.pins.map((p) => p.login)).not.toContain('erin');
    await user.click(button('landing', DASH_LABELS.approve, 'dave'));
    await waitFor(() => expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1004, row(fake, 'dave').projectId, { approve: true, build: '20261001-090000' }));
    expect(fake.state.adminSites!.featured!.pins.map((p) => p.login)).not.toContain('dave');
  });

  it('Move to… asks for a position (1…n) and sends {at}; an out-of-range or broken number cannot be sent', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    await user.click(button('tiles', DASH_LABELS.moveTo, 'erin'));
    const dlg = await screen.findByRole('dialog', { name: 'Move erin/tiles' });
    const field = within(dlg).getByRole('spinbutton', { name: 'Position (1–6)' });
    expect(field).toHaveValue(5);
    const move = within(dlg).getByRole('button', { name: 'Move' });
    expect(move).toBeDisabled(); // where it is already
    for (const bad of ['0', '7', '2.5', '']) {
      fireEvent.change(field, { target: { value: bad } });
      expect(move).toBeDisabled();
    }
    fireEvent.change(field, { target: { value: '2' } });
    await user.click(move);
    expect(fake.api.adminPinSite).toHaveBeenCalledWith(1005, row(fake, 'erin').projectId, { at: 2 });
    await waitFor(() => expect(slugs()[1]).toBe('tiles'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('Unpin asks nothing; the toast offers Undo, which pins it again at its former position with the build it had approved', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    const pid = row(fake, 'erin').projectId;
    await user.click(button('tiles', DASH_LABELS.unpin, 'erin'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fake.api.adminUnpinSite).toHaveBeenCalledWith(1005, pid);
    await waitFor(() => expect(slugs()).not.toContain('tiles'));
    const undo = await screen.findByTestId('featured-undo');
    expect(undo).toHaveTextContent('Unpinned erin/tiles');
    await user.click(within(undo).getByRole('button', { name: FEATURED_CARD_TEXT.undo }));
    expect(fake.api.adminPinSite).toHaveBeenCalledWith(1005, pid, { at: 5, build: '20261001-101500' });
    await waitFor(() => expect(slugs()).toEqual(['neon-synth', 'drum-kit', 'granular', 'landing', 'tiles', 'noise']));
    await waitFor(() => expect(screen.queryByTestId('featured-undo')).toBeNull());
  });

  it("Undo never approves: a waiting pin's Undo sends the build it had approved and is refused (409 build-changed)", async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    await user.click(button('landing', DASH_LABELS.unpin, 'dave'));
    const undo = await screen.findByTestId('featured-undo');
    await user.click(within(undo).getByRole('button', { name: FEATURED_CARD_TEXT.undo }));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1004, row(fake, 'dave').projectId, { at: 4, build: '20260925-100000' });
    expect(await screen.findByTestId('toast')).toHaveTextContent(FEATURED_REFUSAL_TEXT.buildChanged('dave', 'landing'));
    expect(slugs()).not.toContain('landing');
  });

  it('Undo after the list got shorter pins it again at the end, never past it', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    await user.click(button('noise', DASH_LABELS.unpin, 'frank'));
    await screen.findByTestId('featured-undo');
    await user.click(button('drum-kit', DASH_LABELS.unpin, 'bob'));
    await waitFor(() => expect(slugs()).toEqual(['neon-synth', 'granular', 'landing', 'tiles']));
    // the newest unpin's Undo (bob), then frank's former place 6 is past the end of 5
    const undo = await screen.findByTestId('featured-undo');
    expect(undo).toHaveTextContent('Unpinned bob/drum-kit');
    await user.click(within(undo).getByRole('button', { name: FEATURED_CARD_TEXT.undo }));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1002, row(fake, 'bob').projectId, { at: 2, build: '20261001-101500' });
    await waitFor(() => expect(slugs()).toEqual(['neon-synth', 'drum-kit', 'granular', 'landing', 'tiles']));
    fake.state.adminSites!.featured!.pins.splice(0, 3); // another admin unpinned three meanwhile
    await user.click(button('tiles', DASH_LABELS.unpin, 'erin'));
    await waitFor(() => expect(slugs()).toEqual(['landing']));
    await user.click(within(await screen.findByTestId('featured-undo')).getByRole('button', { name: FEATURED_CARD_TEXT.undo }));
    expect(fake.api.adminPinSite).toHaveBeenLastCalledWith(1005, row(fake, 'erin').projectId, { at: 2, build: '20261001-101500' });
    await waitFor(() => expect(slugs()).toEqual(['landing', 'tiles']));
  });

  it('the search lists the served, unpinned works with their thumbnails; it matches login, slug, shown name and title; Pin sends the live build', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    const search = within(card()).getByRole('searchbox', { name: FEATURED_CARD_TEXT.search });
    const results = () => within(card()).queryAllByTestId('admin-featured-result').map((r) => r.getAttribute('data-slug'));
    expect(results()).toEqual(['bloom', 'quiet']);
    const gina = within(card()).getAllByTestId('admin-featured-result')[0];
    expect(within(gina).getByRole('img', { name: 'Link-preview picture of gina/bloom' })).toHaveAttribute('src', adminCardPictureUrl(1007, row(fake, 'gina').projectId, row(fake, 'gina').compile));
    expect(gina).toHaveTextContent('Bloom');
    expect(gina).toHaveTextContent('by Gina Park (gina)');
    expect(within(card()).getAllByTestId('admin-featured-result')[1]).toHaveTextContent(FEATURED_CARD_TEXT.textCard);
    for (const [q, want] of [
      ['PARK', ['bloom']],
      ['gina', ['bloom']],
      ['bloo', ['bloom']],
      ['quiet room', ['quiet']],
      ['hank', ['quiet']],
      ['neon', []],
    ] as const) {
      fireEvent.change(search, { target: { value: q } });
      expect(results(), q).toEqual(want);
    }
    expect(card()).toHaveTextContent(FEATURED_CARD_TEXT.noMatch);
    fireEvent.change(search, { target: { value: 'bloom' } });
    await user.click(within(card()).getByRole('button', { name: 'Pin gina/bloom' }));
    expect(fake.api.adminPinSite).toHaveBeenCalledWith(1007, row(fake, 'gina').projectId, { build: '20261001-101500' });
    await waitFor(() => expect(slugs().at(-1)).toBe('bloom'));
    expect(results()).toEqual([]);
    expect(await screen.findByTestId('toast')).toHaveTextContent('Pinned gina/bloom');
    expect(card()).toHaveTextContent(FEATURED_TEXT.adminPinHelp(D));
  });

  it('Pin is off with the refusal sentence as its tooltip and description: an owner who opted out (focusable, so the reason is reachable by keyboard)', async () => {
    const fake = sceneFake();
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    const hank = within(card()).getAllByTestId('admin-featured-result').find((r) => r.getAttribute('data-slug') === 'quiet')!;
    const pinButton = within(hank).getByRole('button', { name: 'Pin hank/quiet' });
    expect(pinButton).toHaveAttribute('aria-disabled', 'true');
    expect(pinButton).not.toBeDisabled();
    expect(pinButton).toHaveAccessibleDescription(FEATURED_REFUSAL_TEXT.optedOut('hank'));
    await user.hover(pinButton);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(FEATURED_REFUSAL_TEXT.optedOut('hank'));
    await user.click(pinButton);
    expect(fake.api.adminPinSite).not.toHaveBeenCalled();
    const gina = within(card()).getByRole('button', { name: 'Pin gina/bloom' });
    expect(gina).toBeEnabled();
    expect(gina).not.toHaveAttribute('aria-disabled');
    expect(gina).not.toHaveAccessibleDescription(FEATURED_REFUSAL_TEXT.optedOut('hank'));
  });

  it('…at the limit ("N works are pinned — the most is M"), with featuring turned off, and while featured.json is damaged', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAdmin(sceneFake((s) => (s.featured!.max = 6)));
    await loaded();
    const gina = within(card()).getByRole('button', { name: 'Pin gina/bloom' });
    expect(gina).toHaveAttribute('aria-disabled', 'true');
    expect(gina).toHaveAccessibleDescription(FEATURED_REFUSAL_TEXT.tooMany(6, 6));
    await user.hover(gina);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(FEATURED_REFUSAL_TEXT.tooMany(6, 6));
    unmount();
    const second = renderAdmin(sceneFake((s) => (s.featured!.max = 0)));
    await loaded();
    expect(card()).toHaveTextContent('0 shown of 0');
    const off = within(card()).getByRole('button', { name: 'Pin gina/bloom' });
    expect(off).toHaveAttribute('aria-disabled', 'true');
    await user.hover(off);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(FEATURED_REFUSAL_TEXT.turnedOff);
    second.unmount();
    const fake = sceneFake((s) => {
      s.featured!.storage = 'damaged';
      s.featured!.pins = [];
    });
    renderAdmin(fake);
    await screen.findByTestId('admin-featured');
    const damaged = await within(card()).findByRole('button', { name: 'Pin gina/bloom' });
    expect(damaged).toHaveAttribute('aria-disabled', 'true');
    expect(damaged).toHaveAccessibleDescription(FEATURED_CARD_TEXT.pinDamaged);
    const toggle = within(screen.getByTestId('admin-sites')).getByRole('button', { name: 'Pin gina/bloom' });
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription(FEATURED_CARD_TEXT.pinDamaged);
    await user.click(damaged);
    await user.click(toggle);
    expect(fake.api.adminPinSite).not.toHaveBeenCalled();
  });

  it("a refusal from the gateway (another admin pinned meanwhile: 409 too-many-pins) is the gateway's sentence in a toast", async () => {
    const fake = sceneFake();
    fake.failNext('adminPinSite', new CloudApiError(409, FEATURED_REFUSAL_TEXT.tooMany(50, 50), undefined, 'too-many-pins'));
    const user = userEvent.setup();
    renderAdmin(fake);
    await loaded();
    await user.click(within(card()).getByRole('button', { name: 'Pin gina/bloom' }));
    expect(await screen.findByTestId('toast')).toHaveTextContent(FEATURED_REFUSAL_TEXT.tooMany(50, 50));
    expect(slugs()).not.toContain('bloom');
  });

  it('the apex not live: "Not shown — <d> redirects to <P>"', async () => {
    renderAdmin(sceneFake((s) => {
      for (const p of s.featured!.pins) p.state = 'changed';
    }));
    await loaded();
    expect(card()).toHaveTextContent(`Not shown — ${D} redirects to https://halugraph.com`);
    expect(card()).toHaveTextContent('0 shown of 50 · 6 waiting for approval');
  });

  it("can't tell (the site storage or the ACL): \"halugraph can't tell now — <d> answers 503\"", async () => {
    renderAdmin(sceneFake((s) => (s.featured!.storage = 'unknown')));
    await loaded();
    expect(card()).toHaveTextContent(`halugraph can't tell now — ${D} answers 503`);
  });

  it('a damaged featured.json says so and how to repair it; the pins it could read are none', async () => {
    renderAdmin(sceneFake((s) => {
      s.featured!.storage = 'damaged';
      s.featured!.pins = [];
    }));
    const c = await screen.findByTestId('admin-featured');
    await waitFor(() => expect(c).toHaveTextContent('featured.json is damaged (cloud-featured-damaged)'));
    expect(c).toHaveTextContent('Restore featured.json, or delete it (every pin is lost)');
    expect(c).toHaveTextContent(FEATURED_CARD_TEXT.nothing);
  });

  it('below 600 px, with the phone layout never, the buttons are icon buttons with names', async () => {
    localStorage.setItem(PHONE_LAYOUT_KEY, 'never');
    const wide = window.matchMedia;
    window.matchMedia = ((query: string) => ({ ...wide(query), matches: /max-width/.test(query) })) as typeof window.matchMedia;
    try {
      const fake = sceneFake();
      const user = userEvent.setup();
      renderAdmin(fake);
      await loaded();
      for (const label of [DASH_LABELS.moveUp, DASH_LABELS.moveDown, DASH_LABELS.moveTo, DASH_LABELS.makeHero, DASH_LABELS.unpin]) {
        const b = button('tiles', label, 'erin');
        expect(b, label).toHaveTextContent('');
        expect(b.querySelector('svg'), label).not.toBeNull();
      }
      expect(button('landing', DASH_LABELS.approve, 'dave')).toHaveTextContent('');
      await user.click(button('tiles', DASH_LABELS.moveUp, 'erin'));
      expect(fake.api.adminPinSite).toHaveBeenCalledWith(1005, row(fake, 'erin').projectId, { at: 4 });
    } finally {
      window.matchMedia = wide;
      localStorage.removeItem(PHONE_LAYOUT_KEY);
    }
  });

  it('a refresh keeps the card up to date (another admin moved a pin)', async () => {
    const fake = sceneFake();
    renderAdmin(fake);
    await loaded();
    const f = fake.state.adminSites!.featured!;
    f.pins.reverse();
    await act(async () => {
      // the page reloads the sites after any action; here a Pin of gina does it
      fireEvent.click(within(card()).getByRole('button', { name: 'Pin gina/bloom' }));
    });
    await waitFor(() => expect(slugs()).toEqual(['noise', 'tiles', 'landing', 'granular', 'drum-kit', 'neon-synth', 'bloom']));
  });
});

describe("the card's pure helpers", () => {
  const scene = () => makeFeaturedScene();
  const served = () => scene().sites.find((r) => r.login === 'gina')!;

  it("pinRefusal: a work not served first (in the pins' words), then the opt-out, then featuring off, then the limit", () => {
    const f = scene().featured!;
    expect(pinRefusal(served(), f)).toBeNull();
    expect(pinRefusal({ ...served(), state: 'quarantined', noFeature: true }, f)).toBe(FEATURED_REFUSAL_TEXT.notServed('not-published'));
    expect(pinRefusal({ ...served(), state: 'access' }, f)).toBe(`it can't be shown: ${FEATURED_STATE_TEXT.access}`);
    expect(pinRefusal({ ...served(), noFeature: true }, { ...f, max: 0 })).toBe(FEATURED_REFUSAL_TEXT.optedOut('gina'));
    expect(pinRefusal(served(), { ...f, max: 0 })).toBe(FEATURED_REFUSAL_TEXT.turnedOff);
    expect(pinRefusal(served(), { ...f, max: 6 })).toBe(FEATURED_REFUSAL_TEXT.tooMany(6, 6));
    expect(pinRefusal(served(), { ...f, max: 7 })).toBeNull();
    expect(rowFeaturedState('served')).toBeNull();
    expect(rowFeaturedState('blocked')).toBe('blocked');
  });

  it("featuredDomain and <P>: the apex's host; the page's host with the apex's scheme (http in development)", () => {
    expect(featuredDomain({ url: 'https://halugraph.cc/' })).toBe('halugraph.cc');
    expect(featuredDomain({ url: 'http://hlgpub.localhost:4321/' })).toBe('hlgpub.localhost');
    expect(featuredDomain({ url: 'not a url' })).toBe('');
    expect(publicOriginOf({ url: 'https://halugraph.cc/' }, 'halugraph.com')).toBe('https://halugraph.com');
    expect(publicOriginOf({ url: 'http://hlgpub.localhost:4321/' }, 'hlg.localhost:4321')).toBe('http://hlg.localhost:4321');
    expect(publicOriginOf({ url: '' }, 'halugraph.com')).toBe('https://halugraph.com');
  });
});
