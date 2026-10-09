/**
 * *(featured, spec §13.16 UI: the dashboard)* The **Artist profile** card: **Artist name** (its placeholder the name it
 * falls back to) and **Homepage** with **Save**, problems inline by the shared rules (`artistNameProblem`,
 * `homepageProblem`), only the changed keys sent (`null` clears); **Don't feature my works**, a switch that saves on its
 * own and asks first while works are featured or awaiting review.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import type { CloudPublishInfo, CloudSite } from '../shared/cloudApi';
import { ARTIST_NAME_PROBLEM_TEXT, FEATURED_TEXT, HOMEPAGE_PROBLEM_TEXT } from '../shared/featured';
import { CloudApiError } from './api';
import { ArtistCard } from './ArtistCard';
import { DashEnvProvider } from './env';
import { DASH_LABELS } from './labels';
import { ThemeModeProvider } from './themeMode';
import { ToastProvider } from './toast';
import { FEATURED_URL, PUBLISH_DOMAIN, makeArtist, makeFakeCloud, makeMe, makePublish, makeSite, makeTestEnv, type FakeCloud } from './test/fakeCloud';

const D = PUBLISH_DOMAIN;
/** Invisible characters are built at run time, never written into the source. */
const RLO = String.fromCodePoint(0x202e);

/** The card as the dashboard shows it: the gateway's answer replaces the publishing info. */
function Harness({ fake, githubName }: { fake: FakeCloud; githubName?: string }) {
  const [publish, setPublish] = useState<CloudPublishInfo>(fake.state.me.publish!);
  return <ArtistCard publish={publish} login="alice" githubName={githubName} onSaved={setPublish} />;
}

/** `githubName` null: an account without a GitHub name (password sign-in). */
function renderCard(fake: FakeCloud, githubName: string | null = 'Alice') {
  const env = makeTestEnv(fake);
  return render(
    <ThemeModeProvider initial="dark">
      <DashEnvProvider env={env}>
        <ToastProvider>
          <Harness fake={fake} githubName={githubName ?? undefined} />
        </ToastProvider>
      </DashEnvProvider>
    </ThemeModeProvider>,
  );
}

const withPublish = (publish: CloudPublishInfo) => makeFakeCloud({ me: makeMe({ publish }) });
const card = () => screen.getByTestId('artist');
const nameField = () => within(card()).getByRole('textbox', { name: DASH_LABELS.artistName });
const homeField = () => within(card()).getByRole('textbox', { name: DASH_LABELS.homepage });
const save = () => within(card()).getByRole('button', { name: 'Save' });
const optOut = () => within(card()).getByRole('switch', { name: DASH_LABELS.noFeature });
const featured = (slug: string, extra: Partial<NonNullable<CloudSite['featured']>> = {}) => makeSite(slug, { projectId: `id-${slug}`, featured: { url: FEATURED_URL, ...extra } });

describe('ArtistCard (spec §13.16 Artist profile)', () => {
  it('is titled Artist profile; the placeholder is the name it falls back to; the helpers name the publish domain and the login', () => {
    renderCard(withPublish(makePublish()));
    expect(card()).toHaveAccessibleName(DASH_LABELS.artistProfile);
    expect(nameField()).toHaveValue('');
    expect(nameField()).toHaveAttribute('placeholder', 'Alice');
    expect(card()).toHaveTextContent(FEATURED_TEXT.artistNameHelp(D));
    expect(homeField()).toHaveValue('');
    expect(homeField()).toHaveAttribute('placeholder', 'https://…');
    expect(card()).toHaveTextContent(FEATURED_TEXT.homepageHelp('alice', D));
    expect(optOut()).not.toBeChecked();
    expect(card()).toHaveTextContent(FEATURED_TEXT.noFeatureHelp(D));
    expect(save()).toBeDisabled();
  });

  it('with an artist name set, the placeholder is what clearing it would show: the GitHub name when it passes the rule, else the login', () => {
    const publish = makePublish([], { artist: makeArtist({ shownName: 'Ann Lee', artistName: 'Ann Lee', homepage: 'https://ann.example/' }) });
    const { unmount } = renderCard(withPublish(publish), 'Alice');
    expect(nameField()).toHaveValue('Ann Lee');
    expect(nameField()).toHaveAttribute('placeholder', 'Alice');
    expect(homeField()).toHaveValue('https://ann.example/');
    unmount();
    const second = renderCard(withPublish(publish), 'Security Team');
    expect(nameField()).toHaveAttribute('placeholder', 'alice');
    second.unmount();
    renderCard(withPublish(publish), null);
    expect(nameField()).toHaveAttribute('placeholder', 'alice');
  });

  it.each([
    ['a name of 61 characters', 'x'.repeat(61), ARTIST_NAME_PROBLEM_TEXT.length],
    ['a bidi control', `Ann${RLO}Lee`, ARTIST_NAME_PROBLEM_TEXT.invisible],
    ['a staff name', 'Security Team', ARTIST_NAME_PROBLEM_TEXT.reserved],
    ['a look-alike of halugraph', 'HaluGraph', ARTIST_NAME_PROBLEM_TEXT.reserved],
  ])('%s shows its problem inline (the shared rule) and Save is off', (_what, value, problem) => {
    renderCard(withPublish(makePublish()));
    fireEvent.change(nameField(), { target: { value } });
    expect(card()).toHaveTextContent(problem);
    expect(card()).not.toHaveTextContent(FEATURED_TEXT.artistNameHelp(D));
    expect(nameField()).toHaveAttribute('aria-invalid', 'true');
    expect(save()).toBeDisabled();
  });

  it.each([
    ['http://', 'http://ann.example/', HOMEPAGE_PROBLEM_TEXT.https],
    ['a user name and password', 'https://user:pw@ann.example/', HOMEPAGE_PROBLEM_TEXT.credentials],
    ['an IP address', 'https://203.0.113.7/', HOMEPAGE_PROBLEM_TEXT.ip],
    ['no address at all', 'ann.example', HOMEPAGE_PROBLEM_TEXT.url],
  ])('a homepage with %s shows its problem inline and Save is off', (_what, value, problem) => {
    renderCard(withPublish(makePublish()));
    fireEvent.change(homeField(), { target: { value } });
    expect(card()).toHaveTextContent(problem);
    expect(homeField()).toHaveAttribute('aria-invalid', 'true');
    expect(save()).toBeDisabled();
  });

  it('Save sends only the changed keys; the gateway’s normalised answer is shown; a field typed back unchanged sends nothing', async () => {
    const fake = withPublish(makePublish());
    const user = userEvent.setup();
    renderCard(fake);
    fireEvent.change(homeField(), { target: { value: 'https://Ann.Example/works' } });
    expect(save()).toBeEnabled();
    await user.click(save());
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenCalledTimes(1));
    expect(fake.api.setArtist).toHaveBeenLastCalledWith({ homepage: 'https://Ann.Example/works' });
    await waitFor(() => expect(homeField()).toHaveValue('https://ann.example/works'));
    expect(save()).toBeDisabled();
    expect(await screen.findByTestId('toast')).toHaveTextContent('Artist profile saved');
    // the name, typed and then typed back as it was: nothing to save
    fireEvent.change(nameField(), { target: { value: 'Ann' } });
    expect(save()).toBeEnabled();
    fireEvent.change(nameField(), { target: { value: '' } });
    expect(save()).toBeDisabled();
    fireEvent.change(nameField(), { target: { value: 'Ann Lee' } });
    await user.click(save());
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenLastCalledWith({ artistName: 'Ann Lee' }));
    await waitFor(() => expect(nameField()).toHaveAttribute('placeholder', 'Alice'));
    expect(nameField()).toHaveValue('Ann Lee');
  });

  it('a cleared field sends null; both changed fields go in one request', async () => {
    const fake = withPublish(makePublish([], { artist: makeArtist({ shownName: 'Ann Lee', artistName: 'Ann Lee', homepage: 'https://ann.example/' }) }));
    const user = userEvent.setup();
    renderCard(fake);
    fireEvent.change(nameField(), { target: { value: '' } });
    fireEvent.change(homeField(), { target: { value: '  ' } });
    expect(card()).not.toHaveTextContent(HOMEPAGE_PROBLEM_TEXT.url);
    await user.click(save());
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenCalledWith({ artistName: null, homepage: null }));
    await waitFor(() => expect(nameField()).toHaveAttribute('placeholder', 'Alice'));
    expect(nameField()).toHaveValue('');
    expect(homeField()).toHaveValue('');
    expect(fake.state.me.publish!.artist).toEqual({ shownName: 'Alice', noFeature: false });
  });

  it("a refusal shows the gateway's message and hint in the card; what was typed stays", async () => {
    const fake = withPublish(makePublish());
    fake.failNext('setArtist', new CloudApiError(400, 'that artist name cannot be used', 'this name is reserved: it looks like halugraph or its staff', 'bad-request'));
    const user = userEvent.setup();
    renderCard(fake);
    fireEvent.change(nameField(), { target: { value: 'Ann Lee' } });
    await user.click(save());
    const alert = await within(card()).findByRole('alert');
    expect(alert).toHaveTextContent('that artist name cannot be used');
    expect(alert).toHaveTextContent('this name is reserved: it looks like halugraph or its staff');
    expect(nameField()).toHaveValue('Ann Lee');
    expect(save()).toBeEnabled();
  });

  it('while it saves, Save is off, the fields are read-only and the switch ignores changes — all keep the focus (R4-5)', async () => {
    const fake = withPublish(makePublish());
    let release: () => void = () => {};
    fake.api.setArtist.mockImplementationOnce(
      (r) =>
        new Promise((resolve) => {
          release = () => resolve({ ...fake.state.me.publish!, artist: makeArtist({ shownName: 'Ann Lee', artistName: r.artistName ?? undefined }) });
        }),
    );
    const user = userEvent.setup();
    renderCard(fake);
    fireEvent.change(nameField(), { target: { value: 'Ann Lee' } });
    await user.click(save());
    await waitFor(() => expect(save()).toBeDisabled());
    for (const field of [nameField(), homeField()]) {
      expect(field).toHaveAttribute('readonly');
      expect(field).not.toBeDisabled();
    }
    expect(optOut()).toHaveAttribute('aria-disabled', 'true');
    expect(optOut()).not.toBeDisabled();
    // typing and the switch do nothing meanwhile
    await user.type(homeField(), 'x');
    expect(homeField()).toHaveValue('');
    await user.click(optOut());
    expect(optOut()).not.toBeChecked();
    expect(fake.api.setArtist).toHaveBeenCalledTimes(1);
    await act(async () => release());
    await waitFor(() => expect(optOut()).not.toHaveAttribute('aria-disabled'));
    expect(nameField()).not.toHaveAttribute('readonly');
    expect(nameField()).toHaveValue('Ann Lee');
  });

  it('keyboard: Enter in a field saves and the field keeps the focus; Space on the switch saves and the switch keeps it (R4-5)', async () => {
    const fake = withPublish(makePublish([makeSite('my-synth')]));
    let release: () => void = () => {};
    const real = fake.api.setArtist.getMockImplementation()!;
    fake.api.setArtist.mockImplementation((r) => new Promise((resolve) => (release = () => resolve(real(r)))));
    const user = userEvent.setup();
    renderCard(fake);
    await user.click(nameField());
    await user.keyboard('Ann Lee{Enter}');
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenCalledWith({ artistName: 'Ann Lee' }));
    expect(document.activeElement).toBe(nameField());
    await act(async () => release());
    await waitFor(() => expect(nameField()).not.toHaveAttribute('readonly'));
    expect(document.activeElement).toBe(nameField());
    optOut().focus();
    await user.keyboard(' ');
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenLastCalledWith({ noFeature: true }));
    expect(document.activeElement).toBe(optOut());
    await act(async () => release());
    await waitFor(() => expect(optOut()).toBeChecked());
    expect(document.activeElement).toBe(optOut());
  });

  it('the switch saves on its own (only noFeature), without asking while nothing is featured; turning it off never asks', async () => {
    const fake = withPublish(makePublish([makeSite('my-synth')]));
    const user = userEvent.setup();
    renderCard(fake);
    fireEvent.change(nameField(), { target: { value: 'Ann Lee' } });
    await user.click(optOut());
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenCalledWith({ noFeature: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(optOut()).toBeChecked());
    // the typed name was not sent and is still there to save
    expect(nameField()).toHaveValue('Ann Lee');
    await user.click(optOut());
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenLastCalledWith({ noFeature: false }));
    await waitFor(() => expect(optOut()).not.toBeChecked());
    expect(fake.api.setArtist).toHaveBeenCalledTimes(2);
  });

  it('turning it on while works are featured or awaiting review asks first, with the count; Cancel changes nothing', async () => {
    const fake = withPublish(makePublish([featured('my-synth', { hero: true }), featured('ideas', { waiting: true }), makeSite('old-demo')]));
    const user = userEvent.setup();
    renderCard(fake);
    await user.click(optOut());
    const confirm = await screen.findByRole('dialog');
    expect(confirm).toHaveTextContent(FEATURED_TEXT.optOutConfirm(2, D));
    expect(FEATURED_TEXT.optOutConfirm(2, D)).toBe("Take your 2 featured works off halugraph.cc? Administrators can't pin them again until you turn this off.");
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.api.setArtist).not.toHaveBeenCalled();
    expect(optOut()).not.toBeChecked();
    await user.click(optOut());
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(fake.api.setArtist).toHaveBeenCalledWith({ noFeature: true }));
    await waitFor(() => expect(optOut()).toBeChecked());
    expect(fake.state.me.publish!.sites.some((x) => x.featured)).toBe(false);
  });

  it('one featured work: the singular sentence', async () => {
    const fake = withPublish(makePublish([featured('my-synth')]));
    const user = userEvent.setup();
    renderCard(fake);
    await user.click(optOut());
    expect(await screen.findByRole('dialog')).toHaveTextContent("Take your featured work off halugraph.cc? Administrators can't pin it again until you turn this off.");
  });

  it('a refused switch shows its error and stays as it was', async () => {
    const fake = withPublish(makePublish());
    fake.failNext('setArtist', new CloudApiError(503, 'the artist profile could not be saved', 'Try again in a minute.', 'audit-failed'));
    const user = userEvent.setup();
    renderCard(fake);
    await user.click(optOut());
    const alert = await within(card()).findByRole('alert');
    expect(alert).toHaveTextContent('the artist profile could not be saved');
    expect(optOut()).not.toBeChecked();
  });
});
